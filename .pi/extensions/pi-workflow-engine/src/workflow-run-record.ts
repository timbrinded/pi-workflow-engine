import { validateWorkflowRunId } from "./journal.ts";
import { AUTHORING_WARNING_KINDS, type AuthoringWarningKind } from "./authoring-warnings.ts";
import { isSharedBudgetPoolId } from "./budget.ts";
import { isAgentErrorCode, isWorkflowErrorCode } from "./error-codes.ts";
import { isFiniteNumber, isRecord } from "./guards.ts";
import {
  type ResolvedWorkflowRunOptions,
  WORKFLOW_USAGE_LIMIT_ATTEMPTS_MAX,
  WORKFLOW_USAGE_LIMIT_ATTEMPTS_MIN,
  WORKFLOW_USAGE_LIMIT_DELAY_MAX_MS,
  WORKFLOW_USAGE_LIMIT_DELAY_MIN_MS,
} from "./options.ts";
import type { WorkflowProgressSnapshot } from "./progress-types.ts";
import {
  RUN_DIAGNOSTIC_COUNT_KEYS,
  RUN_WARNING_KINDS,
  type AgentTiming,
  type ProviderCooldownTally,
  type RunBudgetReservation,
  type RunDiagnosticCountKey,
  type RunDiagnosticCounts,
  type RunSalvagedPatches,
  type RunTimingSnapshot,
  type RunUsageLimit,
  type RunWarningKind,
  type ScriptErrorSite,
} from "./run-diagnostics.ts";
import type { RunHealthDiagnostics } from "./run-health.ts";
import { isResumeOutcomeKey, RESUME_OUTCOME_KEYS, type ResumeOutcomeKey } from "./resume-accounting.ts";
import { isResumeTrustOutcome, type ResumeTrustOutcome } from "./resume-trust.ts";
import { scriptErrorLocation, scrubScriptSourceQuotes } from "./script-error-location.ts";
import type { LoadedWorkflow, WorkflowSourceIdentity } from "./types.ts";
import { truncateText } from "./text.ts";
import { emptyWorkflowUsageTotals, isWorkflowUsageSnapshot, type WorkflowUsageSnapshot } from "./usage.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import {
  createPersistedWorkflowBackground,
  isPersistedWorkflowBackground,
  type PersistedWorkflowBackground,
} from "./workflow-run-background.ts";
import { isWorkflowRunScriptSeal } from "./workflow-run-seal.ts";

export const WORKFLOW_RUN_RECORD_VERSION = 1;
export const WORKFLOW_RUN_SCRIPT_SUFFIX = ".script.js";
export const WORKFLOW_RUN_ARGS_SUFFIX = ".args.json";
export const WORKFLOW_RUN_PATCH_SUFFIX = ".patch";
/** A salvaged patch's file name: `<runId>.<label>.patch`, the label reduced to letters, digits, `_` and `-`. */
const SALVAGED_PATCH_FILE = /^[A-Za-z0-9_.-]+\.patch$/;

const MAX_RESULT_BYTES = 1 << 20;
const MAX_RESULT_DEPTH = 64;
const MAX_RESULT_NODES = 16_384;
const MAX_PERSISTED_AGENTS = 1_000;
const MAX_PERSISTED_COUNTERS = 200;
const MAX_PERSISTED_LANES = 50;
const MAX_PERSISTED_LANE_ITEMS = 200;
const MAX_PERSISTED_PHASES = 200;
const MAX_PERSISTED_SUMMARY_ENTRIES = 200;
const MAX_PERSISTED_TEXT = 2_048;
const MAX_PERSISTED_USAGE_AGENTS = 1_000;
const MAX_PERSISTED_SLOWEST_AGENTS = 3;
const MAX_PERSISTED_SCRIPT_ERRORS = 3;
const MAX_PERSISTED_COOLDOWN_PROVIDERS = 5;
const MAX_PERSISTED_PATCH_FILES = 5;
/** A provider id is configuration, not prompt text; bounded all the same. */
const MAX_PERSISTED_PROVIDER_LENGTH = 128;
const MAX_PERSISTED_SITE_INDEXES = 3;
const REDACTED = "[redacted]";

export type WorkflowRunState = "queued" | "running" | "completed" | "failed" | "stopped" | "paused";

export type WorkflowRunStoredValue =
  | null
  | boolean
  | number
  | string
  | readonly WorkflowRunStoredValue[]
  | { readonly [key: string]: WorkflowRunStoredValue };

export type WorkflowRunStoredResult =
  | { readonly kind: "value"; readonly value: WorkflowRunStoredValue }
  | { readonly kind: "unavailable"; readonly reason: string };

export interface PersistedWorkflowRunOptions {
  readonly inspect: boolean;
  readonly perf: boolean;
  readonly concurrency: number;
  readonly parallelSubmissionLimit: number | null;
  readonly maxAgents: number;
  readonly agentTimeoutMs: number;
  readonly agentRetries: number;
  /** Explicit scheduler opt-in. Omitted on records created before provider-limit scheduling. */
  readonly autoResumeOnUsageLimit?: boolean;
  readonly usageLimitMaxAttempts?: number;
  readonly usageLimitMaxDelayMs?: number;
  readonly usageLimitAttempt?: number;
  /** Explicit edited-source replay opt-in. Omitted on older records. */
  readonly resumeEditedWorkflow?: boolean;
  readonly budget: number | null;
  /** Whether replay would require redacted invocation arguments. Omitted on legacy records. */
  readonly argumentsPresent?: boolean;
  readonly resultViewer?: "open" | "skip";
  readonly resumeFromRunId?: string;
}

export interface PersistedWorkflowIdentity {
  readonly name: string;
  readonly sourceKind: WorkflowSourceIdentity["kind"];
  readonly sourceFingerprint?: string;
}

export interface WorkflowProviderUsageLimitPause {
  readonly kind: "provider_usage_limit";
  readonly reason: "provider_usage_limit";
  readonly providerMessage: string;
  readonly provider?: string;
  readonly model?: string;
  readonly api?: string;
  readonly resetHint?: string;
  /** Total run attempt number, including the initial run. */
  readonly attempt: number;
  readonly nextEligibleAt: number;
  readonly autoResume: boolean;
  readonly maxAttempts: number;
}

export type WorkflowRunPause = WorkflowProviderUsageLimitPause;

/**
 * A settled run's diagnostics as its record keeps them: fixed-vocabulary counts and warnings, timing with
 * agent labels, and where script errors were thrown. Never what a script error said, log lines or messages,
 * which may quote a prompt. A record from a version with fewer counters lacks those keys.
 */
export interface WorkflowRunHealthRecord {
  readonly counts: Readonly<Partial<RunDiagnosticCounts>>;
  readonly warnings: Readonly<Partial<Record<RunWarningKind, number>>>;
  /** Authoring warning counts by kind, without the label or line examples the transcript names. */
  readonly authoring?: Readonly<Partial<Record<AuthoringWarningKind, number>>>;
  readonly timing?: RunTimingSnapshot;
  /** Slot positions and script lines only, so a delivery can quote each line from the run's sealed script. */
  readonly scriptErrors?: readonly ScriptErrorSite[];
  /** The run's own script line its failure escaped from. */
  readonly failureLine?: number;
  /** What a run that asked for `resumeTrust` found at its start. */
  readonly resumeTrust?: ResumeTrustOutcome;
  /** How a resumed run's agent calls used the journal it resumed, by fixed outcome key, never the reason text. */
  readonly resume?: Readonly<Partial<Record<ResumeOutcomeKey, number>>>;
  /** What the script reserved of the run's output budget for `reserve: true` agents. */
  readonly budget?: RunBudgetReservation;
  /** Providers whose throttles the run met, by provider id and counts. */
  readonly providerCooldowns?: readonly ProviderCooldownTally[];
  /** The usage window that stopped a synchronous run admitting agents, by provider id and reset time. */
  readonly usageLimit?: RunUsageLimit;
  /** Failed isolated agents' worktree changes kept beside the record, by file name only. */
  readonly salvagedPatches?: RunSalvagedPatches;
}

/**
 * The user's `+N` turn pool a run drew on: its opaque id and total, never its prompt. Every run of one pool keeps
 * the same id, so a later process rebuilds what the pool has left from all of their records' own spend.
 */
export interface PersistedTurnPool {
  readonly id: string;
  readonly total: number;
}

interface WorkflowRunRecordBase {
  readonly version: typeof WORKFLOW_RUN_RECORD_VERSION;
  readonly runId: string;
  readonly workflow: PersistedWorkflowIdentity;
  readonly journalFile: string;
  /** An inline run's script, persisted beside the record; prompts in it never enter the record itself. */
  readonly scriptFile?: string;
  /**
   * This install's HMAC over the run id and source fingerprint, and `argsDigest` when present, proving the
   * engine recorded the run, its script and its args rather than a repository shipping them. A run of an inline or
   * saved script, or one with args, relaunches from `/workflow:runs` only with one, and the `workflow` tool resumes
   * a run only with one, or when the run's result reached the session.
   */
  readonly scriptSeal?: string;
  /**
   * The SHA-256 of the run's args file, `<runId>.args.json` beside the record, which holds the args the record
   * never does; the seal covers it. Absent when the run had no args or they were not kept.
   */
  readonly argsDigest?: string;
  readonly options: PersistedWorkflowRunOptions;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly progress: WorkflowProgressSnapshot;
  readonly usage?: WorkflowUsageSnapshot;
  readonly background?: PersistedWorkflowBackground;
  /** Set once the run settles; absent on records written before it existed. */
  readonly health?: WorkflowRunHealthRecord;
  /** Runs whose results this run read as `api.fromRuns` (`inputFromRun`), by run id only; absent when none. */
  readonly chainedFrom?: readonly string[];
  /**
   * A hash of the Git-visible workspace when the run settled, kept when it journaled unverified calls in a Git
   * work tree. A resume with `resumeTrust` replays those calls only while the workspace still hashes the same.
   */
  readonly workspaceFingerprintAtEnd?: string;
  /** See {@link PersistedTurnPool}; absent when the run drew on none. */
  readonly turnPool?: PersistedTurnPool;
}

export type WorkflowRunRecord = WorkflowRunRecordBase & (
  | { readonly state: "queued"; readonly startedAt?: number; readonly endedAt?: never; readonly result?: never; readonly message?: never }
  | { readonly state: "running"; readonly startedAt: number; readonly endedAt?: never; readonly result?: never; readonly message?: never }
  | { readonly state: "paused"; readonly startedAt: number; readonly endedAt?: never; readonly result?: never; readonly message: string; readonly pause?: WorkflowRunPause }
  | { readonly state: "completed"; readonly startedAt: number; readonly endedAt: number; readonly usage: WorkflowUsageSnapshot; readonly result: WorkflowRunStoredResult; readonly message?: never }
  | { readonly state: "failed" | "stopped"; readonly startedAt: number; readonly endedAt: number; readonly usage: WorkflowUsageSnapshot; readonly result?: never; readonly message: string }
);

/** `health` is compacted to its record form: whatever transcript-only detail it carries is dropped. */
export type WorkflowRunTransition =
  | { readonly state: "running"; readonly progress: WorkflowProgressSnapshot; readonly at?: number }
  | { readonly state: "paused"; readonly progress: WorkflowProgressSnapshot; readonly message: string; readonly pause?: WorkflowRunPause; readonly health?: RunHealthDiagnostics; readonly workspaceFingerprintAtEnd?: string; readonly at?: number }
  | { readonly state: "completed"; readonly progress: WorkflowProgressSnapshot; readonly usage: WorkflowUsageSnapshot; readonly result: unknown; readonly health?: RunHealthDiagnostics; readonly workspaceFingerprintAtEnd?: string; readonly at?: number }
  | { readonly state: "failed" | "stopped"; readonly progress: WorkflowProgressSnapshot; readonly usage: WorkflowUsageSnapshot; readonly error: unknown; readonly health?: RunHealthDiagnostics; readonly workspaceFingerprintAtEnd?: string; readonly at?: number };

export function createWorkflowRunRecord(input: {
  readonly runId: string;
  readonly workflow: LoadedWorkflow;
  readonly options: ResolvedWorkflowRunOptions;
  readonly progress: WorkflowProgressSnapshot;
  readonly argumentsPresent?: boolean;
  /** Whether the run's inline script was persisted beside the record. */
  readonly scriptPersisted?: boolean;
  /** The run's script seal; see {@link WorkflowRunRecordBase.scriptSeal}. */
  readonly scriptSeal?: string;
  /** See {@link WorkflowRunRecordBase.argsDigest}. */
  readonly argsDigest?: string;
  /** See {@link WorkflowRunRecordBase.chainedFrom}. */
  readonly chainedFrom?: readonly string[];
}): WorkflowRunRecord {
  const runId = validateWorkflowRunId(input.runId);
  assertMatchingRun(runId, input.progress.runId);
  return {
    version: WORKFLOW_RUN_RECORD_VERSION,
    runId,
    state: "queued",
    workflow: persistedWorkflowIdentity(input.workflow),
    journalFile: `${runId}.jsonl`,
    scriptFile: input.scriptPersisted ? workflowRunScriptFile(runId) : undefined,
    scriptSeal: input.scriptSeal,
    ...(input.argsDigest === undefined ? {} : { argsDigest: input.argsDigest }),
    options: persistedWorkflowRunOptions(input.options, input.argumentsPresent ?? false),
    createdAt: input.progress.startedAt,
    updatedAt: input.progress.startedAt,
    progress: compactWorkflowProgress(input.progress),
    background: createPersistedWorkflowBackground(input.options.background),
    ...(input.chainedFrom === undefined || input.chainedFrom.length === 0
      ? {}
      : { chainedFrom: input.chainedFrom.map(validateWorkflowRunId) }),
    ...(input.options.turnPool === undefined ? {} : { turnPool: { id: input.options.turnPool.id, total: input.options.turnPool.total } }),
  };
}

/** The persisted script's file name in the runs directory. */
export function workflowRunScriptFile(runId: string): string {
  return `${runId}${WORKFLOW_RUN_SCRIPT_SUFFIX}`;
}

/** The persisted args' file name in the runs directory. */
export function workflowRunArgsFile(runId: string): string {
  return `${runId}${WORKFLOW_RUN_ARGS_SUFFIX}`;
}

/** A failed isolated agent's salvaged patch file name in the runs directory; `label` is already file-safe. */
export function workflowRunPatchFile(runId: string, label: string): string {
  return `${validateWorkflowRunId(runId)}.${label}${WORKFLOW_RUN_PATCH_SUFFIX}`;
}

/**
 * Whether `file` is one of `runId`'s salvaged patches: `<runId>.<label>.patch` with a dot-free label, so a run
 * whose id extends another's (`a` and `a.b`) never claims the other's patches.
 */
export function isWorkflowRunPatchFile(runId: string, file: string): boolean {
  const prefix = `${runId}.`;
  if (!file.startsWith(prefix) || !file.endsWith(WORKFLOW_RUN_PATCH_SUFFIX)) return false;
  return /^[A-Za-z0-9_-]+$/.test(file.slice(prefix.length, -WORKFLOW_RUN_PATCH_SUFFIX.length));
}

export function updateWorkflowRunProgress(
  record: WorkflowRunRecord,
  progress: WorkflowProgressSnapshot,
  at = Date.now(),
): WorkflowRunRecord {
  assertMatchingRun(record.runId, progress.runId);
  const compact = compactWorkflowProgress(progress);
  const updated = {
    ...record,
    updatedAt: at,
    progress: compact,
  };
  return compact.usage === undefined ? updated : { ...updated, usage: compact.usage };
}

export function transitionWorkflowRun(record: WorkflowRunRecord, transition: WorkflowRunTransition): WorkflowRunRecord {
  if (!isAllowedTransition(record.state, transition.state)) {
    throw new Error(`Invalid workflow run transition: ${record.state} -> ${transition.state}.`);
  }
  assertMatchingRun(record.runId, transition.progress.runId);
  const at = transition.at ?? Date.now();
  const progress = compactWorkflowProgress(transition.progress);
  const base: WorkflowRunRecordBase = {
    version: record.version,
    runId: record.runId,
    workflow: record.workflow,
    journalFile: record.journalFile,
    scriptFile: record.scriptFile,
    scriptSeal: record.scriptSeal,
    argsDigest: record.argsDigest,
    options: record.options,
    createdAt: record.createdAt,
    updatedAt: at,
    progress,
    usage: progress.usage ?? record.usage,
    background: record.background,
    health: "health" in transition && transition.health !== undefined ? compactRunHealth(transition.health) : record.health,
    chainedFrom: record.chainedFrom,
    workspaceFingerprintAtEnd: "workspaceFingerprintAtEnd" in transition && transition.workspaceFingerprintAtEnd !== undefined
      ? transition.workspaceFingerprintAtEnd
      : record.workspaceFingerprintAtEnd,
    turnPool: record.turnPool,
  };

  switch (transition.state) {
    case "running":
      return { ...base, state: "running", startedAt: record.startedAt ?? at };
    case "paused":
      return {
        ...base,
        state: "paused",
        startedAt: record.startedAt ?? record.createdAt,
        message: persistedErrorMessage(transition.message),
        pause: transition.pause === undefined ? undefined : compactWorkflowRunPause(transition.pause),
      };
    case "completed":
      return {
        ...base,
        state: "completed",
        startedAt: record.startedAt ?? record.createdAt,
        endedAt: at,
        usage: compactWorkflowUsage(transition.usage),
        result: captureWorkflowRunResult(transition.result),
      };
    case "failed":
    case "stopped":
      return {
        ...base,
        state: transition.state,
        startedAt: record.startedAt ?? record.createdAt,
        endedAt: at,
        usage: compactWorkflowUsage(transition.usage),
        message: persistedErrorMessage(transition.error),
      };
  }
}

/** Records a user stop from the retained state, for runs whose engine cannot record it itself. */
export function stopWorkflowRunRecord(record: WorkflowRunRecord): WorkflowRunRecord {
  return transitionWorkflowRun(record, {
    state: "stopped",
    progress: record.progress,
    usage: record.usage ?? record.progress.usage ?? { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 },
    error: "Workflow stopped by user.",
  });
}

export function captureWorkflowRunResult(value: unknown): WorkflowRunStoredResult {
  try {
    const state = { nodes: 0, bytes: 0, active: new WeakSet<object>() };
    const captured = captureStoredValue(value, state, 0, false);
    const normalized = captured === undefined ? null : captured;
    if (Buffer.byteLength(JSON.stringify(normalized)) > MAX_RESULT_BYTES) {
      throw new WorkflowRunValueError(`result exceeded ${MAX_RESULT_BYTES} bytes`);
    }
    return { kind: "value", value: normalized };
  } catch (error) {
    return {
      kind: "unavailable",
      reason: error instanceof WorkflowRunValueError ? error.message : "result inspection failed",
    };
  }
}

function persistedWorkflowIdentity(workflow: LoadedWorkflow): PersistedWorkflowIdentity {
  const sourceFingerprint = workflow.source.kind === "unverifiable" ? undefined : workflow.source.fingerprint;
  return {
    name: boundedText(workflow.meta.name),
    sourceKind: workflow.source.kind,
    sourceFingerprint,
  };
}

function persistedWorkflowRunOptions(
  options: ResolvedWorkflowRunOptions,
  argumentsPresent: boolean,
): PersistedWorkflowRunOptions {
  return {
    inspect: options.inspect ?? false,
    perf: options.perf,
    concurrency: options.concurrency,
    parallelSubmissionLimit: options.parallelSubmissionLimit,
    maxAgents: options.maxAgents,
    agentTimeoutMs: options.agentTimeoutMs,
    agentRetries: options.agentRetries,
    autoResumeOnUsageLimit: options.autoResumeOnUsageLimit,
    usageLimitMaxAttempts: options.usageLimitMaxAttempts,
    usageLimitMaxDelayMs: options.usageLimitMaxDelayMs,
    usageLimitAttempt: options.usageLimitAttempt,
    resumeEditedWorkflow: options.resumeEditedWorkflow,
    budget: options.budget,
    argumentsPresent,
    resultViewer: options.resultViewer,
    resumeFromRunId: options.resumeFromRunId,
  };
}

function compactWorkflowProgress(snapshot: WorkflowProgressSnapshot): WorkflowProgressSnapshot {
  let remainingAgents = MAX_PERSISTED_AGENTS;
  return {
    runId: snapshot.runId,
    title: boundedText(snapshot.title),
    startedAt: snapshot.startedAt,
    doneAt: snapshot.doneAt,
    currentPhase: boundedText(snapshot.currentPhase),
    phases: snapshot.phases.slice(-MAX_PERSISTED_PHASES).map((phase) => {
      const agents = phase.agents.slice(0, remainingAgents).map((agent) => ({
        id: agent.id,
        label: boundedText(agent.label),
        status: agent.status,
        startedAt: agent.startedAt,
        doneAt: agent.doneAt,
        toolUses: agent.toolUses,
        lastTool: agent.lastTool === undefined ? undefined : boundedText(agent.lastTool),
        // The code, never the message: a fixed vocabulary that cannot quote a prompt.
        errorCode: isAgentErrorCode(agent.errorCode) ? agent.errorCode : undefined,
      }));
      remainingAgents -= agents.length;
      return { title: boundedText(phase.title), agents };
    }),
    counters: snapshot.counters
      .slice(-MAX_PERSISTED_COUNTERS)
      .map((counter) => ({ ...counter, key: boundedText(counter.key), label: boundedText(counter.label) })),
    summary: snapshot.summary
      .slice(-MAX_PERSISTED_SUMMARY_ENTRIES)
      .map(([key, value]) => [boundedText(key), typeof value === "string" ? boundedText(value) : value]),
    lanes: snapshot.lanes.slice(0, MAX_PERSISTED_LANES).map(([lane, items]) => [
      boundedText(lane),
      items.slice(-MAX_PERSISTED_LANE_ITEMS).map((item) => ({
        lane: boundedText(item.lane),
        title: boundedText(item.title),
        subtitle: item.subtitle === undefined ? undefined : boundedText(item.subtitle),
        status: item.status,
        createdAt: item.createdAt,
      })),
    ]),
    laneOverflow: snapshot.laneOverflow.slice(0, MAX_PERSISTED_LANES).map(([lane, count]) => [boundedText(lane), count]),
    logs: [],
    usage: snapshot.usage === undefined ? undefined : compactWorkflowUsage(snapshot.usage),
  };
}

function compactWorkflowUsage(snapshot: WorkflowUsageSnapshot): WorkflowUsageSnapshot {
  return {
    agents: snapshot.agents.slice(-MAX_PERSISTED_USAGE_AGENTS).map((agent) => ({
      label: boundedText(agent.label),
      phase: agent.phase === undefined ? undefined : boundedText(agent.phase),
      provider: agent.provider === undefined ? undefined : boundedText(agent.provider),
      model: agent.model === undefined ? undefined : boundedText(agent.model),
      ...(agent.hostFallback === true ? { hostFallback: true } : {}),
      assistantMessages: agent.assistantMessages,
      usage: {
        ...agent.usage,
        coverage: { ...agent.usage.coverage },
        cost: { ...agent.usage.cost },
      },
    })),
    totals: {
      ...snapshot.totals,
      coverage: { ...snapshot.totals.coverage },
      cost: { ...snapshot.totals.cost },
    },
    assistantMessages: snapshot.assistantMessages,
  };
}

/** The record form of a run's diagnostics: known counts, warnings and authoring warnings, and timing with bounded labels. */
function compactRunHealth(health: RunHealthDiagnostics): WorkflowRunHealthRecord {
  const counts: Partial<Record<RunDiagnosticCountKey, number>> = {};
  for (const key of RUN_DIAGNOSTIC_COUNT_KEYS) {
    const count = health.counts[key];
    if (isFiniteNumber(count)) counts[key] = count;
  }
  const warnings: Partial<Record<RunWarningKind, number>> = {};
  for (const kind of RUN_WARNING_KINDS) {
    const count = health.warnings[kind];
    if (isFiniteNumber(count) && count > 0) warnings[kind] = count;
  }
  const authoring: Partial<Record<AuthoringWarningKind, number>> = {};
  for (const kind of AUTHORING_WARNING_KINDS) {
    const count = health.authoring?.[kind];
    if (isFiniteNumber(count) && count > 0) authoring[kind] = count;
  }
  const resume: Partial<Record<ResumeOutcomeKey, number>> = {};
  for (const key of RESUME_OUTCOME_KEYS) {
    const count = health.resume?.[key];
    if (isFiniteNumber(count) && count > 0) resume[key] = count;
  }
  const { timing } = health;
  const scriptErrors = (health.scriptErrors ?? []).slice(0, MAX_PERSISTED_SCRIPT_ERRORS).map(compactScriptErrorSite);
  const providerCooldowns = (health.providerCooldowns ?? [])
    .filter(isProviderCooldownTally)
    .slice(0, MAX_PERSISTED_COOLDOWN_PROVIDERS)
    .map((tally) => ({ provider: truncateText(tally.provider, MAX_PERSISTED_PROVIDER_LENGTH), throttles: tally.throttles, waitMs: tally.waitMs }));
  return {
    counts,
    warnings,
    ...(Object.keys(authoring).length > 0 ? { authoring } : {}),
    ...(scriptErrors.length > 0 ? { scriptErrors } : {}),
    ...(isFiniteNumber(health.failureLine) ? { failureLine: health.failureLine } : {}),
    ...(isResumeTrustOutcome(health.resumeTrust) ? { resumeTrust: health.resumeTrust } : {}),
    ...(Object.keys(resume).length > 0 ? { resume } : {}),
    ...(isRunBudgetReservation(health.budget) ? { budget: { total: health.budget.total, reserved: health.budget.reserved } } : {}),
    ...(providerCooldowns.length > 0 ? { providerCooldowns } : {}),
    ...(isRunUsageLimit(health.usageLimit) ? { usageLimit: compactRunUsageLimit(health.usageLimit) } : {}),
    ...(isRunSalvagedPatches(health.salvagedPatches)
      ? { salvagedPatches: { count: health.salvagedPatches.count, files: health.salvagedPatches.files.slice(0, MAX_PERSISTED_PATCH_FILES) } }
      : {}),
    timing: timing === undefined ? undefined : {
      wallMs: timing.wallMs,
      agentMs: timing.agentMs,
      peakConcurrency: timing.peakConcurrency,
      concurrencyCap: timing.concurrencyCap,
      queueWaitP95Ms: timing.queueWaitP95Ms,
      ...(isFiniteNumber(timing.queueWaitMs) ? { queueWaitMs: timing.queueWaitMs } : {}),
      slowestAgents: timing.slowestAgents.slice(0, MAX_PERSISTED_SLOWEST_AGENTS).map((agent) => ({
        label: boundedText(agent.label),
        durationMs: agent.durationMs,
      })),
    },
  };
}

/** A script error's site without what it said: an example's name, message and excerpt are dropped. */
function compactScriptErrorSite(site: ScriptErrorSite): ScriptErrorSite {
  return {
    kind: site.kind,
    indexes: site.indexes.slice(0, MAX_PERSISTED_SITE_INDEXES),
    count: site.count,
    ...(site.stage === undefined ? {} : { stage: site.stage }),
    ...(site.workflow === undefined ? {} : { workflow: boundedText(site.workflow) }),
    ...(site.line === undefined ? {} : { line: site.line }),
  };
}

function isAllowedTransition(from: WorkflowRunState, to: WorkflowRunState): boolean {
  switch (from) {
    case "queued":
      return to === "running" || to === "failed" || to === "stopped" || to === "paused";
    case "running":
      return to === "completed" || to === "failed" || to === "stopped" || to === "paused";
    case "paused":
      return to === "running" || to === "failed" || to === "stopped";
    case "completed":
    case "failed":
    case "stopped":
      return false;
  }
}

function assertMatchingRun(expected: string, actual: string): void {
  if (expected !== actual) throw new Error(`Workflow progress run id ${actual} does not match ${expected}.`);
}

interface CaptureState {
  nodes: number;
  bytes: number;
  active: WeakSet<object>;
}

function captureStoredValue(
  value: unknown,
  state: CaptureState,
  depth: number,
  arrayItem: boolean,
  errorDetails = false,
): WorkflowRunStoredValue | undefined {
  state.nodes += 1;
  if (state.nodes > MAX_RESULT_NODES) throw new WorkflowRunValueError(`result exceeded ${MAX_RESULT_NODES} values`);
  if (depth > MAX_RESULT_DEPTH) throw new WorkflowRunValueError(`result exceeded ${MAX_RESULT_DEPTH} levels`);

  if (value === null) return null;
  switch (typeof value) {
    case "undefined":
      return arrayItem ? null : undefined;
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) throw new WorkflowRunValueError("result contains a non-finite number");
      return value;
    case "string":
      countResultBytes(state, value);
      return value;
    case "bigint":
    case "function":
    case "symbol":
      throw new WorkflowRunValueError(`result contains unsupported ${typeof value} data`);
    case "object":
      break;
  }

  if (state.active.has(value)) throw new WorkflowRunValueError("result contains a cycle");
  state.active.add(value);
  try {
    const prototype = Object.getPrototypeOf(value);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype) throw new WorkflowRunValueError("result contains an array with a custom prototype");
      if (value.length > MAX_RESULT_NODES - state.nodes) {
        throw new WorkflowRunValueError(`result exceeded ${MAX_RESULT_NODES} values`);
      }
      const output: WorkflowRunStoredValue[] = [];
      for (let index = 0; index < value.length; index++) {
        const descriptor = descriptors[String(index)];
        if (!descriptor) {
          output.push(null);
          continue;
        }
        if (!("value" in descriptor)) {
          output.push(REDACTED);
          continue;
        }
        output.push(captureStoredValue(descriptor.value, state, depth + 1, true) ?? null);
      }
      return output;
    }
    if (prototype !== Object.prototype && prototype !== null) {
      throw new WorkflowRunValueError("result contains an object with a custom prototype");
    }
    const output: Record<string, WorkflowRunStoredValue> = {};
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key]!;
      if (!descriptor.enumerable) continue;
      countResultBytes(state, key);
      // Settled fan-outs can return an engine error verbatim. Its assistant text is transcript-only.
      const diagnosticText = errorDetails && (key === "excerpt" || key === "partialText");
      if (diagnosticText || isSensitivePersistenceKey(key) || !("value" in descriptor)) {
        output[key] = REDACTED;
        continue;
      }
      const details = key === "details" && isWorkflowErrorCode(descriptors.code?.value);
      const captured = captureStoredValue(descriptor.value, state, depth + 1, false, details);
      if (captured !== undefined) output[key] = captured;
    }
    return output;
  } finally {
    state.active.delete(value);
  }
}

function countResultBytes(state: CaptureState, value: string): void {
  state.bytes += Buffer.byteLength(value);
  if (state.bytes > MAX_RESULT_BYTES) throw new WorkflowRunValueError(`result exceeded ${MAX_RESULT_BYTES} bytes`);
}

function isSensitivePersistenceKey(key: string): boolean {
  return /^(?:api[-_]?key|authorization|cookie|credentials?|env|environment|messages?|password|private[-_]?key|prompts?|secret|tool[-_]?outputs?|tool[-_]?results?|transcripts?)$/i.test(key);
}

function persistedErrorMessage(error: unknown): string {
  const message = unknownErrorMessage(error);
  return boundedText(
    // An error from script code may quote it, prompt text included; compile errors arrive already scrubbed.
    (scriptErrorLocation(error) === undefined ? message : scrubScriptSourceQuotes(message))
      .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
      .replace(/\b(?:api[-_ ]?key|authorization|cookie|credentials?|password|private[-_ ]?key|secret|token)\s*[:=]\s*[^\s,;]+/gi, "credential=[redacted]")
      .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{8,}\b/g, REDACTED),
  );
}

function compactWorkflowRunPause(pause: WorkflowRunPause): WorkflowRunPause {
  return {
    ...pause,
    providerMessage: persistedErrorMessage(pause.providerMessage),
    provider: pause.provider === undefined ? undefined : boundedText(pause.provider),
    model: pause.model === undefined ? undefined : boundedText(pause.model),
    api: pause.api === undefined ? undefined : boundedText(pause.api),
    resetHint: pause.resetHint === undefined ? undefined : persistedErrorMessage(pause.resetHint),
  };
}

function boundedText(value: string): string {
  return truncateText(value, MAX_PERSISTED_TEXT);
}

export function isWorkflowRunRecord(value: unknown): value is WorkflowRunRecord {
  if (!isRecord(value) || value.version !== WORKFLOW_RUN_RECORD_VERSION) return false;
  if (!isValidRunId(value.runId) || !isWorkflowRunState(value.state)) return false;
  if (!isPersistedWorkflowIdentity(value.workflow) || !isPersistedWorkflowRunOptions(value.options)) return false;
  if (value.journalFile !== `${value.runId}.jsonl`) return false;
  if (value.scriptFile !== undefined && value.scriptFile !== workflowRunScriptFile(value.runId)) return false;
  // A seal covers an inline run's persisted script, a registered or saved workflow, which resolves again by name, or kept args.
  if (
    value.scriptSeal !== undefined
    && (!isWorkflowRunScriptSeal(value.scriptSeal) || (value.scriptFile === undefined && value.workflow.sourceKind !== "file" && value.argsDigest === undefined))
  ) return false;
  if (value.argsDigest !== undefined && (!isSha256Hex(value.argsDigest) || value.options.argumentsPresent !== true)) return false;
  if (!isFiniteNumber(value.createdAt) || !isFiniteNumber(value.updatedAt)) return false;
  if (value.startedAt !== undefined && !isFiniteNumber(value.startedAt)) return false;
  if (value.endedAt !== undefined && !isFiniteNumber(value.endedAt)) return false;
  if (!isWorkflowProgressSnapshot(value.progress) || value.progress.runId !== value.runId) return false;
  if (value.usage !== undefined && !isWorkflowUsageSnapshot(value.usage)) return false;
  if (value.result !== undefined && !isWorkflowRunStoredResult(value.result)) return false;
  if (value.message !== undefined && typeof value.message !== "string") return false;
  if (value.pause !== undefined && !isWorkflowRunPause(value.pause)) return false;
  if (value.background !== undefined && !isPersistedWorkflowBackground(value.background)) return false;
  if (value.health !== undefined && !isWorkflowRunHealthRecord(value.health)) return false;
  if (value.chainedFrom !== undefined && !(Array.isArray(value.chainedFrom) && value.chainedFrom.every(isValidRunId))) return false;
  if (value.workspaceFingerprintAtEnd !== undefined && !isSha256Hex(value.workspaceFingerprintAtEnd)) return false;
  if (value.turnPool !== undefined && !isPersistedTurnPool(value.turnPool)) return false;
  switch (value.state) {
    case "queued":
      return value.endedAt === undefined && value.result === undefined && value.message === undefined && value.pause === undefined;
    case "running":
      return value.startedAt !== undefined && value.endedAt === undefined && value.result === undefined && value.message === undefined && value.pause === undefined;
    case "paused":
      return value.startedAt !== undefined && value.endedAt === undefined && value.result === undefined && value.message !== undefined;
    case "completed":
      return value.startedAt !== undefined && value.endedAt !== undefined && value.usage !== undefined && value.result !== undefined && value.message === undefined && value.pause === undefined;
    case "failed":
    case "stopped":
      return value.startedAt !== undefined && value.endedAt !== undefined && value.usage !== undefined && value.result === undefined && value.message !== undefined && value.pause === undefined;
  }
}

function isPersistedTurnPool(value: unknown): value is PersistedTurnPool {
  return isRecord(value) && isSharedBudgetPoolId(value.id) && isFiniteNumber(value.total) && value.total > 0;
}

function isPersistedWorkflowIdentity(value: unknown): value is PersistedWorkflowIdentity {
  if (!isRecord(value) || typeof value.name !== "string") return false;
  if (value.sourceKind !== "file" && value.sourceKind !== "fingerprint" && value.sourceKind !== "unverifiable") return false;
  return value.sourceKind === "unverifiable"
    ? value.sourceFingerprint === undefined
    : typeof value.sourceFingerprint === "string";
}

function isPersistedWorkflowRunOptions(value: unknown): value is PersistedWorkflowRunOptions {
  if (!isRecord(value)) return false;
  if (typeof value.inspect !== "boolean" || typeof value.perf !== "boolean") return false;
  if (!isFiniteNumber(value.concurrency) || !isFiniteNumber(value.maxAgents)) return false;
  if (!isFiniteNumber(value.agentTimeoutMs) || !isFiniteNumber(value.agentRetries)) return false;
  if (value.autoResumeOnUsageLimit !== undefined && typeof value.autoResumeOnUsageLimit !== "boolean") return false;
  if (
    value.usageLimitMaxAttempts !== undefined
    && !isIntegerInRange(value.usageLimitMaxAttempts, WORKFLOW_USAGE_LIMIT_ATTEMPTS_MIN, WORKFLOW_USAGE_LIMIT_ATTEMPTS_MAX)
  ) return false;
  if (
    value.usageLimitMaxDelayMs !== undefined
    && !isIntegerInRange(value.usageLimitMaxDelayMs, WORKFLOW_USAGE_LIMIT_DELAY_MIN_MS, WORKFLOW_USAGE_LIMIT_DELAY_MAX_MS)
  ) return false;
  if (
    value.usageLimitAttempt !== undefined
    && !isIntegerInRange(value.usageLimitAttempt, 0, WORKFLOW_USAGE_LIMIT_ATTEMPTS_MAX)
  ) return false;
  if (value.resumeEditedWorkflow !== undefined && typeof value.resumeEditedWorkflow !== "boolean") return false;
  if (value.parallelSubmissionLimit !== null && !isFiniteNumber(value.parallelSubmissionLimit)) return false;
  if (value.budget !== null && !isFiniteNumber(value.budget)) return false;
  if (value.argumentsPresent !== undefined && typeof value.argumentsPresent !== "boolean") return false;
  if (value.resultViewer !== undefined && value.resultViewer !== "open" && value.resultViewer !== "skip") return false;
  return value.resumeFromRunId === undefined || typeof value.resumeFromRunId === "string";
}

function isWorkflowRunPause(value: unknown): value is WorkflowRunPause {
  if (!isRecord(value) || value.kind !== "provider_usage_limit" || value.reason !== "provider_usage_limit") return false;
  if (typeof value.providerMessage !== "string") return false;
  if (value.provider !== undefined && typeof value.provider !== "string") return false;
  if (value.model !== undefined && typeof value.model !== "string") return false;
  if (value.api !== undefined && typeof value.api !== "string") return false;
  if (value.resetHint !== undefined && typeof value.resetHint !== "string") return false;
  return (
    isIntegerInRange(value.attempt, 1, Number.MAX_SAFE_INTEGER) &&
    isFiniteNumber(value.nextEligibleAt) && value.nextEligibleAt >= 0 &&
    typeof value.autoResume === "boolean" &&
    isIntegerInRange(value.maxAttempts, WORKFLOW_USAGE_LIMIT_ATTEMPTS_MIN, WORKFLOW_USAGE_LIMIT_ATTEMPTS_MAX) &&
    (!value.autoResume || value.attempt < value.maxAttempts)
  );
}

function isWorkflowProgressSnapshot(value: unknown): value is WorkflowProgressSnapshot {
  if (!isRecord(value) || typeof value.runId !== "string" || typeof value.title !== "string") return false;
  if (!isFiniteNumber(value.startedAt) || typeof value.currentPhase !== "string") return false;
  if (value.doneAt !== undefined && !isFiniteNumber(value.doneAt)) return false;
  if (!Array.isArray(value.phases) || !value.phases.every(isPhaseSnapshot)) return false;
  if (!Array.isArray(value.counters) || !value.counters.every(isCounterSnapshot)) return false;
  if (!Array.isArray(value.summary) || !value.summary.every(isSummaryEntry)) return false;
  if (!Array.isArray(value.lanes) || !value.lanes.every(isLaneSnapshot)) return false;
  if (!Array.isArray(value.laneOverflow) || !value.laneOverflow.every(isLaneOverflowEntry)) return false;
  if (!Array.isArray(value.logs) || !value.logs.every((log) => typeof log === "string")) return false;
  return value.usage === undefined || isWorkflowUsageSnapshot(value.usage);
}

function isPhaseSnapshot(value: unknown): boolean {
  return isRecord(value) && typeof value.title === "string" && Array.isArray(value.agents) && value.agents.every(isAgentSnapshot);
}

function isAgentSnapshot(value: unknown): boolean {
  if (!isRecord(value) || !isFiniteNumber(value.id) || typeof value.label !== "string") return false;
  if (value.status !== "queued" && value.status !== "running" && value.status !== "done" && value.status !== "failed" && value.status !== "skipped") return false;
  if (!isFiniteNumber(value.toolUses)) return false;
  if (value.startedAt !== undefined && !isFiniteNumber(value.startedAt)) return false;
  if (value.doneAt !== undefined && !isFiniteNumber(value.doneAt)) return false;
  if (value.lastTool !== undefined && typeof value.lastTool !== "string") return false;
  if (value.errorCode !== undefined && !isAgentErrorCode(value.errorCode)) return false;
  return value.error === undefined || typeof value.error === "string";
}

/** Counts and warnings are plain numbers; keys a later version added are kept but never read. */
function isWorkflowRunHealthRecord(value: unknown): value is WorkflowRunHealthRecord {
  if (!isRecord(value) || !isNumberRecord(value.counts) || !isNumberRecord(value.warnings)) return false;
  if (value.authoring !== undefined && !isNumberRecord(value.authoring)) return false;
  if (value.scriptErrors !== undefined && !(Array.isArray(value.scriptErrors) && value.scriptErrors.every(isScriptErrorSite))) return false;
  if (value.failureLine !== undefined && !isFiniteNumber(value.failureLine)) return false;
  if (value.resumeTrust !== undefined && !isResumeTrustOutcome(value.resumeTrust)) return false;
  if (value.resume !== undefined && !isNumberRecord(value.resume)) return false;
  if (value.budget !== undefined && !isRunBudgetReservation(value.budget)) return false;
  if (value.providerCooldowns !== undefined && !(Array.isArray(value.providerCooldowns) && value.providerCooldowns.every(isProviderCooldownTally))) return false;
  if (value.usageLimit !== undefined && !isRunUsageLimit(value.usageLimit)) return false;
  if (value.salvagedPatches !== undefined && !isRunSalvagedPatches(value.salvagedPatches)) return false;
  return value.timing === undefined || isRunTimingSnapshot(value.timing);
}

/** A count and file names that can only name a patch in the runs directory, never a path elsewhere. */
function isRunSalvagedPatches(value: unknown): value is RunSalvagedPatches {
  return isRecord(value) && isFiniteNumber(value.count) && Array.isArray(value.files) &&
    value.files.every((file) => typeof file === "string" && SALVAGED_PATCH_FILE.test(file));
}

function isProviderCooldownTally(value: unknown): value is ProviderCooldownTally {
  return isRecord(value) && typeof value.provider === "string" && isFiniteNumber(value.throttles) && isFiniteNumber(value.waitMs);
}

function isRunUsageLimit(value: unknown): value is RunUsageLimit {
  if (!isRecord(value)) return false;
  if (value.provider !== undefined && typeof value.provider !== "string") return false;
  return value.resetAt === undefined || isFiniteNumber(value.resetAt);
}

function compactRunUsageLimit(limit: RunUsageLimit): RunUsageLimit {
  return {
    ...(limit.provider === undefined ? {} : { provider: truncateText(limit.provider, MAX_PERSISTED_PROVIDER_LENGTH) }),
    ...(limit.resetAt === undefined ? {} : { resetAt: limit.resetAt }),
  };
}

function isRunBudgetReservation(value: unknown): value is RunBudgetReservation {
  return isRecord(value) && isFiniteNumber(value.total) && isFiniteNumber(value.reserved);
}

/** A SHA-256 hex digest, the form an end-of-run workspace fingerprint and an args digest take. */
function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isScriptErrorSite(value: unknown): value is ScriptErrorSite {
  if (!isRecord(value) || (value.kind !== "parallel" && value.kind !== "pipeline")) return false;
  if (!Array.isArray(value.indexes) || !value.indexes.every(isFiniteNumber) || !isFiniteNumber(value.count)) return false;
  if (value.workflow !== undefined && typeof value.workflow !== "string") return false;
  return [value.stage, value.line].every((field) => field === undefined || isFiniteNumber(field));
}

/**
 * Drop what a later version may add to a record's open vocabularies, so its record still loads here: a row
 * error code this version does not know (the row reads as failed, cause unknown), a script error site it
 * cannot read, a resume trust outcome it does not know, and a resume outcome key outside its vocabulary.
 * Mutates a value freshly parsed from a record file, before it is validated.
 */
export function dropUnknownRunRecordVocabulary(value: unknown): void {
  if (!isRecord(value)) return;
  if (isRecord(value.progress) && Array.isArray(value.progress.phases)) {
    for (const phase of value.progress.phases) {
      if (!isRecord(phase) || !Array.isArray(phase.agents)) continue;
      for (const agent of phase.agents) {
        if (isRecord(agent) && agent.errorCode !== undefined && !isAgentErrorCode(agent.errorCode)) delete agent.errorCode;
      }
    }
  }
  if (isRecord(value.health) && Array.isArray(value.health.scriptErrors)) {
    value.health.scriptErrors = value.health.scriptErrors.filter(isScriptErrorSite);
  }
  if (isRecord(value.health) && value.health.resumeTrust !== undefined && !isResumeTrustOutcome(value.health.resumeTrust)) {
    delete value.health.resumeTrust;
  }
  if (isRecord(value.health) && isRecord(value.health.resume)) {
    for (const key of Object.keys(value.health.resume)) {
      if (!isResumeOutcomeKey(key)) delete value.health.resume[key];
    }
  }
}

function isRunTimingSnapshot(value: unknown): value is RunTimingSnapshot {
  if (!isRecord(value)) return false;
  if (![value.wallMs, value.agentMs, value.peakConcurrency, value.concurrencyCap, value.queueWaitP95Ms].every(isFiniteNumber)) return false;
  if (value.queueWaitMs !== undefined && !isFiniteNumber(value.queueWaitMs)) return false;
  return Array.isArray(value.slowestAgents) && value.slowestAgents.every(isAgentTiming);
}

function isAgentTiming(value: unknown): value is AgentTiming {
  return isRecord(value) && typeof value.label === "string" && isFiniteNumber(value.durationMs);
}

function isNumberRecord(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(isFiniteNumber);
}

function isCounterSnapshot(value: unknown): boolean {
  return isRecord(value) && typeof value.key === "string" && typeof value.label === "string" && isFiniteNumber(value.value);
}

function isSummaryEntry(value: unknown): boolean {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && (typeof value[1] === "string" || isFiniteNumber(value[1]));
}

function isLaneSnapshot(value: unknown): boolean {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Array.isArray(value[1]) && value[1].every(isLaneItemSnapshot);
}

function isLaneItemSnapshot(value: unknown): boolean {
  if (!isRecord(value) || typeof value.lane !== "string" || typeof value.title !== "string") return false;
  if (value.subtitle !== undefined && typeof value.subtitle !== "string") return false;
  if (value.status !== "pending" && value.status !== "running" && value.status !== "success" && value.status !== "warning" && value.status !== "error") return false;
  if (!isFiniteNumber(value.createdAt)) return false;
  return value.details === undefined || typeof value.details === "string";
}

function isLaneOverflowEntry(value: unknown): boolean {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && isFiniteNumber(value[1]);
}

function isWorkflowRunStoredResult(value: unknown): value is WorkflowRunStoredResult {
  if (!isRecord(value)) return false;
  if (value.kind === "unavailable") return typeof value.reason === "string";
  return value.kind === "value" && isWorkflowRunStoredValue(value.value);
}

function isWorkflowRunStoredValue(value: unknown): value is WorkflowRunStoredValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isWorkflowRunStoredValue);
  return isRecord(value) && Object.values(value).every(isWorkflowRunStoredValue);
}

function isWorkflowRunState(value: unknown): value is WorkflowRunState {
  return value === "queued" || value === "running" || value === "completed" || value === "failed" || value === "stopped" || value === "paused";
}

function isValidRunId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return validateWorkflowRunId(value) === value;
  } catch {
    return false;
  }
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

class WorkflowRunValueError extends Error {}
