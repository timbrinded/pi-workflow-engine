import { join } from "node:path";
import { AUTHORING_WARNING_FIXES, AUTHORING_WARNING_KINDS, type AuthoringWarningKind } from "./authoring-warnings.ts";
import type { AgentErrorCode } from "./error-codes.ts";
import { WORKFLOW_RUNS_DIR } from "./journal.ts";
import { configuredConcurrency } from "./options.ts";
import type { AgentRowSnapshot, WorkflowProgressSnapshot } from "./progress-types.ts";
import {
  describeScriptErrorSite,
  RUN_WARNING_KINDS,
  scriptName,
  type RunDiagnosticCounts,
  type RunTimingSnapshot,
  type RunWarningKind,
  type ScriptErrorExample,
  type ScriptErrorSite,
  type ScriptLineQuoter,
} from "./run-diagnostics.ts";
import { truncateText } from "./text.ts";
import { formatDuration } from "./ui/workflow-format.ts";
import { workflowRunScriptFile } from "./workflow-run-record.ts";

/**
 * Who reads a Health block. The transcript (tool results and background deliveries) gets agent error
 * messages, script errors with their source lines, and recent log lines; the record gets counts, codes and
 * script error sites only, because a run record never holds text that may quote a prompt.
 */
export type RunHealthAudience = "transcript" | "record";

/** What a Health block reads beside the progress rows: a settled run's diagnostics, or what its record keeps. */
export interface RunHealthDiagnostics {
  readonly counts: Readonly<Partial<RunDiagnosticCounts>>;
  readonly warnings: Readonly<Partial<Record<RunWarningKind, number>>>;
  /** Absent on records written before authoring warnings were counted. */
  readonly authoring?: Readonly<Partial<Record<AuthoringWarningKind, number>>>;
  readonly timing?: RunTimingSnapshot;
  /** Examples with their messages in a settled run; a record keeps only their sites. */
  readonly scriptErrors?: readonly (ScriptErrorExample | ScriptErrorSite)[];
  /** Transcript only, like script error messages. */
  readonly authoringExamples?: Readonly<Partial<Record<AuthoringWarningKind, readonly string[]>>>;
  /** The run's own script line its failure escaped from. */
  readonly failureLine?: number;
}

export interface RunHealthOptions {
  readonly audience: RunHealthAudience;
  /** The run itself failed or paused, so the transcript shows its recent log lines even when no agent failed. */
  readonly runFailed?: boolean;
  /**
   * The run is still going: its queued and running agents read as in progress, not unfinished, and the block
   * leaves out the recent log, which a live digest lists in full beside its running agents.
   */
  readonly live?: boolean;
  /**
   * Quotes the run's own script, for a delivery built from a record: the record keeps a script error's line,
   * never its text, so the line is read back from the run's sealed script.
   */
  readonly quote?: ScriptLineQuoter;
}

const MAX_FAILURE_LINES = 5;
/** The share of agent time spent waiting for a slot above which a lowered concurrency cap held the run back. */
const THROTTLED_WAIT_SHARE = 0.25;
const MAX_LOG_LINES = 8;
const MAX_MESSAGE_LENGTH = 200;

interface FailedRow {
  readonly row: AgentRowSnapshot;
  readonly phase: string;
  readonly code: AgentErrorCode;
}

interface RowTally {
  readonly total: number;
  readonly done: number;
  readonly skipped: number;
  /** Cut off because the run stopped or paused: not a failure of their own. */
  readonly stopped: number;
  readonly unfinished: number;
  readonly failed: readonly FailedRow[];
  readonly refusedBudget: number;
  readonly refusedLimit: number;
}

/**
 * The Health block a host-facing result opens with: one `Health:` line naming every non-zero outcome, then
 * the failures behind it, engine and authoring warnings, and timing. A clean run reads `Health: 30/30 agents ok`.
 */
export function formatRunHealth(
  snapshot: WorkflowProgressSnapshot,
  diagnostics: RunHealthDiagnostics | undefined,
  options: RunHealthOptions,
): string[] {
  const tally = tallyRows(snapshot);
  const transcript = options.audience === "transcript";
  const lines = [`Health: ${healthParts(tally, diagnostics?.counts ?? {}, options.live === true).join(" · ")}`];
  lines.push(...failureLines(tally.failed, transcript));
  lines.push(...scriptErrorLines(diagnostics?.scriptErrors ?? [], transcript, options.quote));
  const warnings = warningLine(diagnostics?.warnings ?? {});
  if (warnings !== undefined) lines.push(warnings);
  lines.push(...authoringLines(diagnostics?.authoring ?? {}, transcript ? diagnostics?.authoringExamples ?? {} : {}));
  if (diagnostics?.timing !== undefined) lines.push(timingLine(diagnostics.timing));
  if (transcript && options.live !== true && (options.runFailed === true || isDegraded(tally, diagnostics?.counts ?? {}))) {
    lines.push(...logLines(snapshot.logs));
  }
  return lines;
}

/**
 * Whether a run lost coverage: an agent failed, was skipped, stopped, refused or left unfinished, or a script
 * error, dropped slot or failed classify or sub-workflow call occurred. Slots that resolved to `undefined` only
 * hint at a missing `return`: a thunk run for its side effects returns nothing and loses nothing.
 */
export function isRunHealthDegraded(snapshot: WorkflowProgressSnapshot, diagnostics: RunHealthDiagnostics | undefined): boolean {
  return isDegraded(tallyRows(snapshot), diagnostics?.counts ?? {});
}

function isDegraded(tally: RowTally, counts: Readonly<Partial<RunDiagnosticCounts>>): boolean {
  return tally.failed.length + tally.skipped + tally.stopped + tally.unfinished + tally.refusedBudget + tally.refusedLimit > 0
    || [
      counts.refusedBudget,
      counts.refusedLimit,
      counts.scriptErrors,
      counts.nullSlots,
      counts.classifierFailures,
      counts.subWorkflowFailures,
    ].some((count) => (count ?? 0) > 0);
}

/**
 * Refused rows are counted apart from failed ones: once the budget is spent or the agent limit is reached,
 * every later call is refused the same way, and one count says so better than a failure line per call.
 */
function tallyRows(snapshot: WorkflowProgressSnapshot): RowTally {
  let total = 0;
  let done = 0;
  let skipped = 0;
  let stopped = 0;
  let unfinished = 0;
  let refusedBudget = 0;
  let refusedLimit = 0;
  const failed: FailedRow[] = [];
  for (const phase of snapshot.phases) {
    for (const row of phase.agents) {
      total++;
      if (row.status === "done") done++;
      else if (row.status === "skipped") skipped++;
      else if (row.status === "queued" || row.status === "running") unfinished++;
      else if (row.errorCode === "stopped") stopped++;
      else if (row.errorCode === "WORKFLOW_BUDGET_EXCEEDED") refusedBudget++;
      else if (row.errorCode === "WORKFLOW_AGENT_LIMIT_EXCEEDED") refusedLimit++;
      // A row from a record written before rows kept codes still failed, for an unknown reason.
      else failed.push({ row, phase: phase.title, code: row.errorCode ?? "error" });
    }
  }
  return { total, done, skipped, stopped, unfinished, failed, refusedBudget, refusedLimit };
}

/**
 * The `Health:` line's parts, zero parts left out. Refusals before an agent was queued have no row, so the
 * diagnostics count wins over the rows that carry a refusal code.
 */
function healthParts(tally: RowTally, counts: Readonly<Partial<RunDiagnosticCounts>>, live: boolean): string[] {
  const parts = [tally.total === 0 ? (live ? "no agents yet" : "no agents ran") : `${tally.done}/${tally.total} agents ok`];
  if (tally.failed.length > 0) parts.push(`${tally.failed.length} failed (${formatCodeCounts(tally.failed)})`);
  if (tally.skipped > 0) parts.push(`${tally.skipped} skipped`);
  if (tally.stopped > 0) parts.push(`${tally.stopped} stopped`);
  if (tally.unfinished > 0) parts.push(`${tally.unfinished} ${live ? "in progress" : "unfinished"}`);
  const refused = formatRefusals(
    Math.max(tally.refusedBudget, counts.refusedBudget ?? 0),
    Math.max(tally.refusedLimit, counts.refusedLimit ?? 0),
  );
  if (refused !== undefined) parts.push(refused);
  parts.push(
    ...[
      plural(counts.scriptErrors, "script error"),
      plural(counts.nullSlots, "null slot"),
      plural(counts.undefinedSlots, "undefined slot"),
      plural(counts.classifierFailures, "classify failure"),
      plural(counts.subWorkflowFailures, "sub-workflow failure"),
    ].filter((part): part is string => part !== undefined),
  );
  return parts;
}

function formatCodeCounts(failed: readonly FailedRow[]): string {
  const counts = new Map<AgentErrorCode, number>();
  for (const { code } of failed) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [...counts]
    // Most frequent first; ties keep the order the rows failed in.
    .sort(([, left], [, right]) => right - left)
    .map(([code, count]) => `${code} ×${count}`)
    .join(", ");
}

function formatRefusals(budget: number, limit: number): string | undefined {
  if (budget > 0 && limit > 0) return `${budget + limit} refused (${budget} budget, ${limit} limit)`;
  if (budget > 0) return `${budget} refused (budget)`;
  if (limit > 0) return `${limit} refused (limit)`;
  return undefined;
}

/** `- verify:db [Verify] WORKFLOW_AGENT_TIMEOUT: message`; the record audience stops at the code. */
function failureLines(failed: readonly FailedRow[], withMessages: boolean): string[] {
  const lines = failed.slice(0, MAX_FAILURE_LINES).map(({ row, phase, code }) => {
    const message = withMessages && row.error !== undefined ? firstLine(row.error) : "";
    return `- ${row.label} [${phase}] ${code}${message === "" ? "" : `: ${message}`}`;
  });
  if (failed.length > MAX_FAILURE_LINES) {
    lines.push(`- … ${failed.length - MAX_FAILURE_LINES} more failed (the Record lists each agent with its error code)`);
  }
  return lines;
}

/**
 * One line per distinct script error, with the source line it threw on when the script was located. The record
 * audience names the site and line only, quoting the line when `quote` can read the run's own script.
 */
function scriptErrorLines(
  sites: readonly (ScriptErrorExample | ScriptErrorSite)[],
  transcript: boolean,
  quote: ScriptLineQuoter | undefined,
): string[] {
  return sites.flatMap((site) => {
    const example = transcript && isScriptErrorExample(site) ? site : undefined;
    const thrown = example === undefined ? "a script error" : describeExampleError(example);
    const line = `- ${describeScriptErrorSite(site)} threw ${thrown}`;
    const excerpt = example?.excerpt
      ?? (site.line !== undefined && site.workflow === undefined && quote !== undefined ? quoteLine(quote, site.line) : undefined);
    if (excerpt !== undefined) return [line, `  ${excerpt}`];
    return [site.line === undefined ? line : `${line} at ${scriptName(site.workflow)} line ${site.line}`];
  });
}

function isScriptErrorExample(site: ScriptErrorExample | ScriptErrorSite): site is ScriptErrorExample {
  return "message" in site && typeof site.message === "string";
}

function describeExampleError(example: ScriptErrorExample): string {
  const message = firstLine(example.message);
  return example.name === undefined ? message : message === "" ? example.name : `${example.name}: ${message}`;
}

/** `at script line N: <text>` from the run's own script; undefined when the line is missing or the quoter throws. */
export function quoteLine(quote: ScriptLineQuoter, line: number): string | undefined {
  try {
    return quote({ line });
  } catch {
    return undefined;
  }
}

function warningLine(warnings: Readonly<Partial<Record<RunWarningKind, number>>>): string | undefined {
  const parts = RUN_WARNING_KINDS.flatMap((kind) => {
    const count = warnings[kind] ?? 0;
    return count > 0 ? [`${kind} ×${count}`] : [];
  });
  return parts.length === 0 ? undefined : `Warnings: ${parts.join(", ")}`;
}

/**
 * `- default_tools ×12 (find:#, verify:#): <what it cost and the fix>`, one line per kind. Authoring warnings
 * never degrade a run: they say how the next script should differ, not what this run lost.
 */
function authoringLines(
  counts: Readonly<Partial<Record<AuthoringWarningKind, number>>>,
  examples: Readonly<Partial<Record<AuthoringWarningKind, readonly string[]>>>,
): string[] {
  const lines = AUTHORING_WARNING_KINDS.flatMap((kind) => {
    const count = counts[kind] ?? 0;
    if (count <= 0) return [];
    const named = examples[kind] ?? [];
    return [`- ${kind} ×${count}${named.length > 0 ? ` (${named.join(", ")})` : ""}: ${AUTHORING_WARNING_FIXES[kind]}`];
  });
  return lines.length === 0 ? [] : ["Authoring warnings:", ...lines];
}

/**
 * `Time: 4m 12s wall · 38m agent-time · peak 8/8 concurrent · queue wait p95 2m 10s · slowest: synth 3m 2s`, ending
 * `· concurrency 4 throttled this run (…)` when a cap below the default kept agents waiting for a slot. The default
 * is the user's PI_WORKFLOW_CONCURRENCY when set, so only a call's own lower `concurrency` reads as throttling.
 */
function timingLine(timing: RunTimingSnapshot): string {
  const parts = [`${formatDuration(timing.wallMs)} wall`];
  if (timing.agentMs > 0) parts.push(`${formatDuration(timing.agentMs)} agent-time`);
  if (timing.peakConcurrency > 0) parts.push(`peak ${timing.peakConcurrency}/${timing.concurrencyCap} concurrent`);
  if (timing.queueWaitP95Ms > 0) parts.push(`queue wait p95 ${formatDuration(timing.queueWaitP95Ms)}`);
  if (timing.slowestAgents.length > 0) {
    parts.push(`slowest: ${timing.slowestAgents.map((agent) => `${agent.label} ${formatDuration(agent.durationMs)}`).join(", ")}`);
  }
  const waitShare = slotWaitShare(timing);
  if (timing.concurrencyCap < configuredConcurrency() && waitShare > THROTTLED_WAIT_SHARE) {
    parts.push(`concurrency ${timing.concurrencyCap} throttled this run (${Math.round(waitShare * 100)}% of agent time waiting for a slot)`);
  }
  return `Time: ${parts.join(" · ")}`;
}

/** The share of agents' time from queued to done spent waiting for a concurrency slot; 0 when the wait was not kept. */
function slotWaitShare(timing: RunTimingSnapshot): number {
  const wait = timing.queueWaitMs ?? 0;
  return wait > 0 ? wait / (wait + timing.agentMs) : 0;
}

function logLines(logs: readonly string[]): string[] {
  const recent = logs.slice(-MAX_LOG_LINES);
  return recent.length === 0 ? [] : [`Recent log (last ${recent.length}):`, ...recent.map((line) => `  ${firstLine(line)}`)];
}

function plural(count: number | undefined, noun: string): string | undefined {
  if (count === undefined || count <= 0) return undefined;
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function firstLine(text: string): string {
  return truncateText((text.split(/\r?\n/, 1)[0] ?? "").trim(), MAX_MESSAGE_LENGTH);
}

/** What the exact next call needs to know about a run. */
export interface WorkflowRecoveryTarget {
  readonly runId: string;
  readonly name: string;
  /** A run of an inline script (`script` or `scriptPath`), resumed from its persisted copy; else a run by name. */
  readonly inline: boolean;
  readonly scriptPersisted: boolean;
  /** Whether the run had args; undefined when a record written before it was kept does not say. */
  readonly argumentsPresent?: boolean;
  /** Runs whose results the run read through `inputFromRun`, which the call passes again. */
  readonly chainedFrom?: readonly string[];
}

/**
 * The exact call that resumes a failed or degraded run, what it must get past first, and what it would
 * replay. Script errors need a fix before the call, refusals a larger budget or agent limit, and a usage-limit
 * pause the time it lifts. No run keeps its args, so the call names them as the ones to pass again.
 */
export function formatRecoveryHint(
  target: WorkflowRecoveryTarget,
  counts?: Readonly<Partial<RunDiagnosticCounts>>,
  pause?: { readonly nextEligibleAt: number },
): string[] {
  // The same inputFromRun gives the same values, so the calls built from them replay.
  const chainedFrom = target.chainedFrom ?? [];
  const inputs = chainedFrom.length === 0 ? "" : `, inputFromRun: ${JSON.stringify(chainedFrom.length === 1 ? chainedFrom[0] : chainedFrom)}`;
  const resume = `resumeFromRunId: ${JSON.stringify(target.runId)}${inputs}`;
  const refusedBudget = counts?.refusedBudget ?? 0;
  const refusedLimit = counts?.refusedLimit ?? 0;
  const maxAgents = refusedLimit > 0 ? ", maxAgents: <higher than this run's>" : "";
  const args = target.argumentsPresent === false ? "" : `, args: <the same args${target.argumentsPresent === undefined ? ", if any" : ""}>`;
  const scriptPath = join(WORKFLOW_RUNS_DIR, workflowRunScriptFile(target.runId));
  const fix = (counts?.scriptErrors ?? 0) > 0;
  const when = pause === undefined ? "" : `after ${new Date(pause.nextEligibleAt).toISOString()}, when the provider usage limit lifts, `;
  const next = !target.inline
    ? `Next: ${when}call workflow { name: ${JSON.stringify(target.name)}, ${resume}${maxAgents}${args} } to resume this run.`
    : target.scriptPersisted
      ? `Next: ${when}${fix ? `fix the script errors in ${scriptPath} (or the sub-workflow script they name), then ` : ""}call workflow { scriptPath: ${JSON.stringify(scriptPath)}, ${resume}${maxAgents}${args} } to resume this run.`
      : fix
        ? `Next: ${when}the script was not persisted, so fix its script errors, then call workflow { script: <the fixed script>, ${resume}, resumeEditedWorkflow: true${maxAgents}${args} } to resume this run.`
        : `Next: ${when}the script was not persisted, so call workflow { script: <the same script>, ${resume}${maxAgents}${args} } to resume this run, with resumeEditedWorkflow: true if you edit it.`;
  const lines: string[] = [];
  if (refusedBudget > 0) {
    lines.push(`Before resuming: the output budget refused ${plural(refusedBudget, "call")}, and a resume spends it again on every call that does not replay; ask the user to raise it (a larger +N token in their message).`);
  }
  if (refusedLimit > 0) {
    lines.push(`Before resuming: the agent limit refused ${plural(refusedLimit, "call")}; pass a higher maxAgents (replayed calls do not count against it).`);
  }
  lines.push(next);
  if (target.argumentsPresent !== false) {
    lines.push("Pass the same args again: no run keeps them, and a call whose prompt changes misses the journal.");
  }
  const replay = formatReplayCounts(counts);
  if (replay !== undefined) lines.push(replay);
  return lines;
}

function formatReplayCounts(counts: Readonly<Partial<RunDiagnosticCounts>> | undefined): string | undefined {
  const journaled = counts?.journaledCalls;
  const unjournaled = counts?.unjournaledCalls;
  if (journaled === undefined || unjournaled === undefined) return undefined;
  if (journaled + unjournaled === 0) return "Replay: no agent call completed, so a resume runs every call.";
  return `Replay: ${journaled} completed call${journaled === 1 ? " is" : "s are"} journaled and will replay; ${unjournaled} ${unjournaled === 1 ? "is" : "are"} not journaled and will run again.`;
}
