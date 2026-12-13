import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { isFiniteNumber, isRecord } from "./guards.ts";
import { formatCount } from "./text.ts";

export interface WorkflowUsageCost {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly total: number;
}

export type WorkflowUsageCoverage = "none" | "partial" | "complete";

export interface WorkflowUsageComponentCoverage {
  readonly input: WorkflowUsageCoverage;
  readonly output: WorkflowUsageCoverage;
  readonly cacheRead: WorkflowUsageCoverage;
  readonly cacheWrite: WorkflowUsageCoverage;
}

export interface WorkflowUsageTotals {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly totalTokens: number;
  readonly coverage: WorkflowUsageComponentCoverage;
  readonly cost: WorkflowUsageCost;
}

export interface WorkflowAgentUsage {
  readonly label: string;
  readonly phase?: string;
  readonly provider?: string;
  readonly model?: string;
  /** No `model`, `profile` or phase profile routed the agent, so it ran on the host model. */
  readonly hostFallback?: boolean;
  readonly assistantMessages: number;
  readonly usage: WorkflowUsageTotals;
}

export interface WorkflowUsageSnapshot {
  readonly agents: readonly WorkflowAgentUsage[];
  readonly totals: WorkflowUsageTotals;
  readonly assistantMessages: number;
}

export interface WorkflowAgentSessionUsage {
  readonly label: string;
  readonly phase?: string;
  readonly messages: readonly unknown[];
  /** The agent had no `model`, `profile` or phase profile, so it ran on the host model. */
  readonly hostFallback?: boolean;
  /** The running agent's live entry, which this record replaces rather than adds to. */
  readonly live?: LiveAgentUsage;
}

/** A running agent's output as its messages end, counted until its session record replaces it. */
export interface LiveAgentUsage {
  /** Count one message as it ends: an assistant message's usage, or a tool result's own model usage. */
  record(message: unknown): void;
  /** Output tokens this agent's ended messages hold so far. */
  output(): number;
}

export interface WorkflowUsageSink {
  recordAgentSession(input: WorkflowAgentSessionUsage): void;
  snapshot(): WorkflowUsageSnapshot;
  /** Open a running agent's live entry; its session record closes it. */
  openAgent(): LiveAgentUsage;
  /**
   * Output tokens spent so far: recorded sessions plus the messages running agents have ended, so a budget sees
   * what agents still running already spent. `snapshot()` holds recorded sessions only.
   */
  liveOutput(): number;
}

const ZERO_COST: WorkflowUsageCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const ZERO_COVERAGE: WorkflowUsageComponentCoverage = {
  input: "none",
  output: "none",
  cacheRead: "none",
  cacheWrite: "none",
};
const ZERO_TOTALS: WorkflowUsageTotals = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  coverage: ZERO_COVERAGE,
  cost: ZERO_COST,
};

interface AssistantUsageMessage {
  readonly provider?: string;
  readonly model?: string;
  readonly usage: WorkflowUsageTotals;
}

export class WorkflowUsageRecorder implements WorkflowUsageSink {
  private readonly agents: WorkflowAgentUsage[] = [];
  private readonly live = new Set<LiveAgentUsage>();

  constructor(private readonly onSnapshot?: (snapshot: WorkflowUsageSnapshot) => void) {}

  openAgent(): LiveAgentUsage {
    let output = 0;
    const entry: LiveAgentUsage = {
      record(message) {
        output += messageOutput(message);
      },
      output: () => output,
    };
    this.live.add(entry);
    return entry;
  }

  liveOutput(): number {
    let output = 0;
    for (const agent of this.agents) output += agent.usage.output;
    for (const entry of this.live) output += entry.output();
    return output;
  }

  recordAgentSession(input: WorkflowAgentSessionUsage): void {
    // The record holds the messages the live entry counted, so it replaces the entry rather than adding to it.
    if (input.live) this.live.delete(input.live);
    const assistantMessages = input.messages.flatMap((message) => {
      const parsed = parseAssistantUsageMessage(message);
      return parsed ? [parsed] : [];
    });
    // Tools that call models themselves, such as codemode running a classifier, report it on their result.
    const toolUsage = input.messages.flatMap((message) => {
      const parsed = parseToolResultUsage(message);
      return parsed ? [parsed] : [];
    });
    const liveOutput = input.live?.output() ?? 0;
    if (assistantMessages.length === 0 && toolUsage.length === 0 && liveOutput <= 0) return;

    const usage = atLeastOutput(sumTotals([...assistantMessages.map((message) => message.usage), ...toolUsage]), liveOutput);
    const latestMetadata = assistantMessages.findLast((message) => message.provider !== undefined || message.model !== undefined);
    this.agents.push({
      label: input.label,
      phase: input.phase,
      provider: latestMetadata?.provider,
      model: latestMetadata?.model,
      ...(input.hostFallback === true ? { hostFallback: true } : {}),
      assistantMessages: assistantMessages.length,
      usage,
    });
    this.onSnapshot?.(this.snapshot());
  }

  snapshot(): WorkflowUsageSnapshot {
    // Recorded entries are never mutated; copying the array keeps each snapshot point-in-time.
    const agents = [...this.agents];
    return {
      agents,
      totals: sumTotals(agents.map((agent) => agent.usage)),
      assistantMessages: agents.reduce((sum, agent) => sum + agent.assistantMessages, 0),
    };
  }
}

export function createWorkflowUsageRecorder(onSnapshot?: (snapshot: WorkflowUsageSnapshot) => void): WorkflowUsageSink {
  return new WorkflowUsageRecorder(onSnapshot);
}

/**
 * A sub-workflow's view of the run's usage: everything it records lands in `parent`, so the run's totals stay
 * whole, while its own `liveOutput()` counts only what its agents spent, never a sibling's.
 */
export function createChildUsageSink(parent: WorkflowUsageSink): WorkflowUsageSink {
  const live = new Set<LiveAgentUsage>();
  let recorded = 0;
  return {
    openAgent() {
      const entry = parent.openAgent();
      live.add(entry);
      return entry;
    },
    liveOutput() {
      let output = recorded;
      for (const entry of live) output += entry.output();
      return output;
    },
    recordAgentSession(input) {
      if (input.live) live.delete(input.live);
      let output = 0;
      for (const message of input.messages) output += messageOutput(message);
      recorded += Math.max(output, input.live?.output() ?? 0);
      parent.recordAgentSession(input);
    },
    snapshot: () => parent.snapshot(),
  };
}

/**
 * A session record's totals, with output no lower than its live entry counted: pi compacts a long session's earlier
 * messages out of `session.messages`, so its record can hold fewer than ended, and spend must never go back down.
 */
function atLeastOutput(totals: WorkflowUsageTotals, liveOutput: number): WorkflowUsageTotals {
  const missing = liveOutput - totals.output;
  if (missing <= 0) return totals;
  return {
    ...totals,
    output: liveOutput,
    totalTokens: totals.totalTokens + missing,
    coverage: { ...totals.coverage, output: totals.coverage.output === "none" ? "partial" : totals.coverage.output },
  };
}

/** The output tokens one ended message holds: an assistant message's, or a tool result's own model usage. */
function messageOutput(message: unknown): number {
  return (parseAssistantUsageMessage(message)?.usage ?? parseToolResultUsage(message))?.output ?? 0;
}

export function emptyWorkflowUsageTotals(): WorkflowUsageTotals {
  return cloneTotals(ZERO_TOTALS);
}

export function isWorkflowUsageSnapshot(value: unknown): value is WorkflowUsageSnapshot {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.agents) || !value.agents.every(isWorkflowAgentUsage)) return false;
  if (!isWorkflowUsageTotals(value.totals)) return false;
  return isFiniteNumber(value.assistantMessages);
}

export function hasWorkflowUsage(snapshot: unknown): snapshot is WorkflowUsageSnapshot {
  if (!isWorkflowUsageSnapshot(snapshot)) return false;
  return snapshot.totals.totalTokens > 0 || snapshot.totals.cost.total > 0;
}

/** The run's subagent totals as pi's `Usage`, so a tool result adds them to the session's cost. */
export function workflowUsageForPi(snapshot: unknown): Usage | undefined {
  if (!hasWorkflowUsage(snapshot)) return undefined;
  return piUsage(snapshot.totals);
}

/** Pi 1.8+ counts usage outside tool results. Group the run by model so a large fan-out adds few entries. */
export function appendWorkflowUsage(pi: Partial<Pick<ExtensionAPI, "appendUsage">>, snapshot: WorkflowUsageSnapshot): void {
  if (!pi.appendUsage) return;
  const groups = Map.groupBy(snapshot.agents, (agent) => JSON.stringify([agent.provider, agent.model]));
  for (const agents of groups.values()) {
    const { provider, model } = agents[0]!;
    const totals = sumTotals(agents.map((agent) => agent.usage));
    if (totals.totalTokens === 0 && totals.cost.total === 0) continue;
    pi.appendUsage({
      kind: "subagent",
      provider: provider ?? "unknown",
      model: model ?? "unknown",
      usage: piUsage(totals),
    });
  }
}

function piUsage(totals: WorkflowUsageTotals): Usage {
  const { input, output, cacheRead, cacheWrite, totalTokens, cost } = totals;
  return { input, output, cacheRead, cacheWrite, totalTokens, cost: { ...cost } };
}

export interface WorkflowUsageLineOptions {
  /** Add the model mix the host model reads: each model's agent count, and the agents that fell back to the host model. */
  readonly models?: boolean;
}

export function formatWorkflowUsageLine(snapshot: unknown, options: WorkflowUsageLineOptions = {}): string | undefined {
  if (!hasWorkflowUsage(snapshot)) return undefined;
  const parts = formatWorkflowUsageComponents(snapshot.totals);
  parts.push(`cost $${snapshot.totals.cost.total.toFixed(3)}`);
  parts.push(`agents ${snapshot.agents.length}`);
  if (options.models === true) parts.push(...formatModelMix(snapshot.agents));
  return `Usage: ${parts.join(" · ")}`;
}

/**
 * `models anthropic/claude-sonnet-4-5 ×5, openai/gpt-5-mini ×2`, most-used first, then how many agents fell back
 * to the host model because nothing routed them: the cost a missing `profile` hides.
 */
function formatModelMix(agents: readonly WorkflowAgentUsage[]): string[] {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    const model = agent.provider !== undefined && agent.model !== undefined ? `${agent.provider}/${agent.model}` : (agent.model ?? agent.provider);
    if (model !== undefined) counts.set(model, (counts.get(model) ?? 0) + 1);
  }
  const parts: string[] = [];
  // A stable sort keeps first-seen order between models with the same count.
  const mix = [...counts].sort(([, left], [, right]) => right - left);
  if (mix.length > 0) parts.push(`models ${mix.map(([model, count]) => `${model} ×${count}`).join(", ")}`);
  const fallbacks = agents.filter((agent) => agent.hostFallback === true).length;
  if (fallbacks > 0) parts.push(`${fallbacks} fell back to the host model (no model or profile)`);
  return parts;
}

function formatWorkflowUsageComponents(totals: WorkflowUsageTotals): string[] {
  const parts: string[] = [];
  const completeCacheBreakdown =
    totals.coverage.cacheRead === "complete" && totals.coverage.cacheWrite === "complete";
  appendUsageComponent(parts, completeCacheBreakdown ? "fresh" : "input", totals.input, totals.coverage.input);
  appendUsageComponent(parts, "cache read", totals.cacheRead, totals.coverage.cacheRead);
  appendUsageComponent(parts, "cache write", totals.cacheWrite, totals.coverage.cacheWrite);
  appendUsageComponent(parts, "output", totals.output, totals.coverage.output);

  const knownComponents = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
  if (parts.length === 0 && totals.totalTokens > 0) parts.push(`tokens ${formatCount(totals.totalTokens)}`);
  else if (!hasCompleteCoverage(totals.coverage) && totals.totalTokens !== knownComponents) {
    parts.push(`total ${formatCount(totals.totalTokens)}`);
  }
  return parts;
}

function appendUsageComponent(
  parts: string[],
  label: string,
  value: number,
  coverage: WorkflowUsageCoverage,
): void {
  if (value <= 0 || coverage === "none") return;
  const count = formatCount(value);
  parts.push(`${label} ${coverage === "partial" ? `≥${count}` : count}`);
}

function isWorkflowAgentUsage(value: unknown): value is WorkflowAgentUsage {
  if (!isRecord(value)) return false;
  if (typeof value.label !== "string") return false;
  if (value.phase !== undefined && typeof value.phase !== "string") return false;
  if (value.provider !== undefined && typeof value.provider !== "string") return false;
  if (value.model !== undefined && typeof value.model !== "string") return false;
  if (value.hostFallback !== undefined && typeof value.hostFallback !== "boolean") return false;
  if (!isFiniteNumber(value.assistantMessages)) return false;
  return isWorkflowUsageTotals(value.usage);
}

function isWorkflowUsageTotals(value: unknown): value is WorkflowUsageTotals {
  if (!isRecord(value)) return false;
  if (!isFiniteNumber(value.input)) return false;
  if (!isFiniteNumber(value.output)) return false;
  if (!isFiniteNumber(value.cacheRead)) return false;
  if (!isFiniteNumber(value.cacheWrite)) return false;
  if (!isFiniteNumber(value.totalTokens)) return false;
  if (!isWorkflowUsageCoverage(value.coverage)) return false;
  return isWorkflowUsageCost(value.cost);
}

function isWorkflowUsageCoverage(value: unknown): value is WorkflowUsageComponentCoverage {
  if (!isRecord(value)) return false;
  return (
    isCoverageValue(value.input) &&
    isCoverageValue(value.output) &&
    isCoverageValue(value.cacheRead) &&
    isCoverageValue(value.cacheWrite)
  );
}

function isWorkflowUsageCost(value: unknown): value is WorkflowUsageCost {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.input) &&
    isFiniteNumber(value.output) &&
    isFiniteNumber(value.cacheRead) &&
    isFiniteNumber(value.cacheWrite) &&
    isFiniteNumber(value.total)
  );
}

function parseAssistantUsageMessage(message: unknown): AssistantUsageMessage | undefined {
  if (!isRecord(message)) return undefined;
  if (message.role !== "assistant") return undefined;
  const usage = parseUsageTotals(message.usage);
  if (!usage) return undefined;
  return {
    provider: typeof message.provider === "string" ? message.provider : undefined,
    model: typeof message.model === "string" ? message.model : undefined,
    usage,
  };
}

function parseToolResultUsage(message: unknown): WorkflowUsageTotals | undefined {
  if (!isRecord(message) || message.role !== "toolResult") return undefined;
  return parseUsageTotals(message.usage);
}

function parseUsageTotals(value: unknown): WorkflowUsageTotals | undefined {
  if (!isRecord(value)) return undefined;
  const input = finiteNumber(value.input);
  const output = finiteNumber(value.output);
  const cacheRead = finiteNumber(value.cacheRead);
  const cacheWrite = finiteNumber(value.cacheWrite);
  const reportedTotal = finiteNumber(value.totalTokens);
  const cost = parseUsageCost(value.cost);
  if (!cost) return undefined;
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined && reportedTotal === undefined) {
    return undefined;
  }
  const coverage: WorkflowUsageComponentCoverage = {
    input: input === undefined ? "none" : "complete",
    output: output === undefined ? "none" : "complete",
    cacheRead: cacheRead === undefined ? "none" : "complete",
    cacheWrite: cacheWrite === undefined ? "none" : "complete",
  };
  const componentTotal = (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
    totalTokens: hasCompleteCoverage(coverage) ? componentTotal : (reportedTotal ?? componentTotal),
    coverage,
    cost,
  };
}

function parseUsageCost(value: unknown): WorkflowUsageCost | undefined {
  if (!isRecord(value)) return undefined;
  const input = finiteNumber(value.input);
  const output = finiteNumber(value.output);
  const cacheRead = finiteNumber(value.cacheRead);
  const cacheWrite = finiteNumber(value.cacheWrite);
  const total = finiteNumber(value.total);
  if (total === undefined) return undefined;
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
    total,
  };
}

function sumTotals(values: readonly WorkflowUsageTotals[]): WorkflowUsageTotals {
  const [first, ...rest] = values;
  if (!first) return emptyWorkflowUsageTotals();
  return rest.reduce(addTotals, cloneTotals(first));
}

function addTotals(left: WorkflowUsageTotals, right: WorkflowUsageTotals): WorkflowUsageTotals {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    totalTokens: left.totalTokens + right.totalTokens,
    coverage: {
      input: combineCoverage(left.coverage.input, right.coverage.input),
      output: combineCoverage(left.coverage.output, right.coverage.output),
      cacheRead: combineCoverage(left.coverage.cacheRead, right.coverage.cacheRead),
      cacheWrite: combineCoverage(left.coverage.cacheWrite, right.coverage.cacheWrite),
    },
    cost: {
      input: left.cost.input + right.cost.input,
      output: left.cost.output + right.cost.output,
      cacheRead: left.cost.cacheRead + right.cost.cacheRead,
      cacheWrite: left.cost.cacheWrite + right.cost.cacheWrite,
      total: left.cost.total + right.cost.total,
    },
  };
}

function cloneTotals(value: WorkflowUsageTotals): WorkflowUsageTotals {
  return {
    input: value.input,
    output: value.output,
    cacheRead: value.cacheRead,
    cacheWrite: value.cacheWrite,
    totalTokens: value.totalTokens,
    coverage: { ...value.coverage },
    cost: { ...value.cost },
  };
}

function combineCoverage(left: WorkflowUsageCoverage, right: WorkflowUsageCoverage): WorkflowUsageCoverage {
  return left === right ? left : "partial";
}

function hasCompleteCoverage(coverage: WorkflowUsageComponentCoverage): boolean {
  return (
    coverage.input === "complete" &&
    coverage.output === "complete" &&
    coverage.cacheRead === "complete" &&
    coverage.cacheWrite === "complete"
  );
}

function isCoverageValue(value: unknown): value is WorkflowUsageCoverage {
  return value === "none" || value === "partial" || value === "complete";
}

function finiteNumber(value: unknown): number | undefined {
  return isFiniteNumber(value) ? value : undefined;
}
