import { basename } from "node:path";
import { WorkflowAgentLimitError } from "./agent-limits.ts";
import { AUTHORING_WARNING_FIXES, AUTHORING_WARNING_KINDS, labelPattern, type AuthoringWarningKind } from "./authoring-warnings.ts";
import { WorkflowBudgetExceededError, type WorkflowBudget } from "./budget.ts";
import { safeInstanceOf } from "./cancellation.ts";
import type { FanOutCall, FanOutKind, FanOutReporter, SemaphoreStats } from "./concurrency.ts";
import { agentErrorCode, workflowErrorCode } from "./error-codes.ts";
import { percentile } from "./perf.ts";
import type { ProviderCooldown } from "./provider-cooldown.ts";
import { WorkflowUsageLimitReachedError, type ProviderUsageLimitDetails } from "./provider-usage-limit.ts";
import { RunawayWatch } from "./runaway-watch.ts";
import { RESUME_OUTCOME_KEYS, resumeOutcomeKey, type ResumeCallOutcome, type ResumeOutcomeKey } from "./resume-accounting.ts";
import type { ResumeTrustOutcome } from "./resume-trust.ts";
import { formatDuration } from "./ui/workflow-format.ts";
import { unknownErrorMessage } from "./unknown-error.ts";

/**
 * Engine warnings that otherwise live only in the 24-line log ring, on stderr, or in perf counters that
 * are off by default. A fixed vocabulary, so a persisted count never carries free text.
 */
export const RUN_WARNING_KINDS = [
  /** A schema agent ended its turn without `final_answer` and was re-prompted. */
  "schema_reprompt",
  /** A schema agent never called `final_answer` within its repair attempts. */
  "schema_exhausted",
  /** pi retried a failed provider turn inside a subagent session. */
  "turn_retry",
  /** The engine restarted a whole agent after a transient provider failure (`agentRetries`). */
  "provider_retry",
  /** A `classify()` call was asked again after a transient provider failure. */
  "classify_retry",
  /** A running agent was asked to finish now because the output budget or its `maxOutputTokens` ran out. */
  "output_wrap_up",
  /**
   * A running agent was asked to finish now because it neared its time limit, took its `maxTurns`, or called the
   * same tool with the same arguments three times in a row.
   */
  "agent_wrap_up",
  /** A schema agent never called `final_answer`, but its text held a schema-valid answer, which was used. */
  "structured_salvaged",
  /** A text agent's final message was empty even after it was asked again, so it returned "". */
  "empty_result",
  /**
   * An `agent()`, `classify()` or `workflow()` call was still running when its workflow's script returned (a missing
   * await, e.g. `forEach(async ...)`), so it was stopped; one per call.
   */
  "orphaned_call",
  /**
   * The script kept making calls that started no agent (refused, rejected as script errors, or fan-outs with nothing
   * to run), so the engine stopped the run as a runaway loop.
   */
  "runaway_loop",
  /** An agent waited for a process-wide agent slot, all of which agents of this or other runs held. */
  "global_slot_wait",
  /** pi auto-retry is disabled in the user's settings, so subagent turns are never retried. */
  "auto_retry_disabled",
  /**
   * `classify()` found no classifier model with working credentials. A setup gap, not lost coverage: a workflow
   * that probes for a classifier and falls back (the built-in duplicate merge) ran as designed.
   */
  "classifier_unavailable",
  /** A call asked for replay but could not be journaled (invalid inputs or unverifiable context). */
  "replay_disabled",
  /** A journaled result was found but rejected, so the call ran live. */
  "replay_invalidated",
  /** A read-only call's live result could not be recorded, so a resume will run it again. */
  "replay_unrecorded",
  "journal_write_failed",
  "worktree_cleanup_failed",
  "record_write_failed",
  "script_persist_failed",
  /** The run's args could not be kept beside its record, so neither a relaunch nor a resume can pass them again. */
  "args_persist_failed",
  "seal_failed",
] as const;

/** How many of a run's calls that failed before they were queued get a row and a log line, and how many distinct errors. */
export const MAX_LISTED_REJECTIONS = 100;

export type RunWarningKind = (typeof RUN_WARNING_KINDS)[number];

/**
 * What a run's diagnostics count, in order. The record persists exactly these keys, so a count added here reaches
 * the run record, `workflow_runs` status and `/workflow:runs` as well as the live Health block.
 */
export const RUN_DIAGNOSTIC_COUNT_KEYS = [
  /**
   * Errors thrown by the script's own code, which no engine boundary attributed: inside `parallel`/`pipeline`,
   * or escaping the run's script and failing the run.
   */
  "scriptErrors",
  /** Default-mode fan-out slots that a recoverable failure (of any origin) turned into `null`. */
  "nullSlots",
  /** Fan-out thunks or pipeline items that resolved to `undefined`, usually a missing `return`. */
  "undefinedSlots",
  /**
   * `agent()` and `classify()` calls the run's output budget refused, with or without a progress row: a call
   * refused after it was queued also has a failed row with code `WORKFLOW_BUDGET_EXCEEDED`.
   */
  "refusedBudget",
  /** Agents the run's live-agent limit refused; each also has a failed row with code `WORKFLOW_AGENT_LIMIT_EXCEEDED`. */
  "refusedLimit",
  /**
   * Agents of a synchronous run that a provider usage window stopped: those that hit it, and the later ones the run
   * no longer admitted. Those that were queued also have a failed row with code `WORKFLOW_PROVIDER_USAGE_LIMIT`.
   */
  "refusedUsageLimit",
  /**
   * Calls a sub-workflow's `budget` or `maxAgents` allotment refused, or whose running agent its budget allotment
   * stopped: the script's own cap, not the run's. Their rows carry the budget or agent-limit code. Absent on records
   * written before allotments were counted apart, which count them as `refusedBudget` or `refusedLimit`.
   */
  "refusedAllotment",
  /**
   * Agents that had started and were stopped for calling tools after the run's output budget ran out and they were
   * asked to finish; each also has a failed row with code `WORKFLOW_BUDGET_EXCEEDED`.
   */
  "stoppedAtBudget",
  /** `classify()` calls that failed for a reason other than the budget, an abort, or no classifier being configured. */
  "classifierFailures",
  /** `api.workflow()` calls that rejected for a reason other than an abort. */
  "subWorkflowFailures",
  /**
   * Calls that failed before they were queued, past the first {@link MAX_LISTED_REJECTIONS} and with an error already
   * listed: a script that repeats a call no agent can run would otherwise fill the run's rows with it.
   */
  "unlistedFailures",
  /** Completed agent calls whose result this run's journal holds, so a resume from it replays them. */
  "journaledCalls",
  /**
   * Completed agent calls a resume would run again by default: no resume policy (a shared agent that can observe
   * the workspace), `resume: "off"`, or a result that could not be recorded.
   */
  "unjournaledCalls",
  /**
   * Of `unjournaledCalls`, those journaled unverified: a resume with `resumeTrust` replays them while the
   * workspace is unchanged since this run ended. Only a run that kept its end-of-run workspace fingerprint counts
   * them here; see `untrustableCalls`.
   */
  "unverifiedCalls",
  /**
   * Of `unjournaledCalls`, those journaled unverified that no resume can trust: the workspace could not be
   * fingerprinted when the run ended (outside a Git work tree, or one with tracked symbolic links or submodules).
   */
  "untrustableCalls",
] as const;

export type RunDiagnosticCountKey = (typeof RUN_DIAGNOSTIC_COUNT_KEYS)[number];

/** One count per key of `RUN_DIAGNOSTIC_COUNT_KEYS`, which documents each. */
export type RunDiagnosticCounts = { readonly [Key in RunDiagnosticCountKey]: number };

/** How a completed agent call reached the journal: verified, unverified, or not at all. */
export type CompletedCallReplay = "journaled" | "unverified" | "unjournaled";

/** 1-based position of a script error in the workflow's original source. */
export interface ScriptErrorLocation {
  readonly line: number;
  /**
   * 1-based, from the first mapped stack frame only. Engines disagree on columns (for a throw, bun names the
   * call's `(` and node the `new`), so treat it as a hint; a syntax error has none.
   */
  readonly column?: number;
}

/** Maps an error thrown by a workflow's script code to its source position; undefined when no frame maps. */
export type ScriptErrorLocator = (error: unknown) => ScriptErrorLocation | undefined;

export interface DiagnosticsLog {
  log(message: string): void;
}

/**
 * Quotes a line of a workflow's own script as `at script line N: <text>`; undefined when it has no such line.
 * `script` names the script in the excerpt, `child script` for a sub-workflow's.
 */
export type ScriptLineQuoter = (location: ScriptErrorLocation, script?: string) => string | undefined;

/** Where a workflow scope reports its script's failures: its own (namespaced) log, its locator and its quoter. */
export interface ScriptErrorOutput extends DiagnosticsLog {
  readonly locate?: ScriptErrorLocator;
  readonly quote?: ScriptLineQuoter;
  /** The sub-workflow whose script this is, by name; absent for the run's own script. */
  readonly workflow?: string;
}

/**
 * Where script errors were thrown, without what they said: slot positions, a line number and a workflow name
 * hold no prompt text, so a run record keeps them.
 */
export interface ScriptErrorSite {
  readonly kind: FanOutKind;
  /** The first few 0-based slot (or pipeline item) indexes that threw it, as the script sees them; empty when the call itself was rejected for its arguments. */
  readonly indexes: readonly number[];
  /** How many slots threw it; more than `indexes` lists when it recurred. */
  readonly count: number;
  /** The 1-based pipeline stage that threw. */
  readonly stage?: number;
  /** The sub-workflow whose script threw it, by name; absent for the run's own script. */
  readonly workflow?: string;
  /** The line it was thrown on, in `workflow`'s script when that is set. */
  readonly line?: number;
}

/** A script error kept for transcript text. Its message may quote script or prompt text, so only its site is persisted. */
export interface ScriptErrorExample extends ScriptErrorSite {
  /** The thrown value's `name`, e.g. `TypeError`, when it has one. */
  readonly name?: string;
  readonly message: string;
  /** `at script line N: <text>` from the script the line belongs to, a nested child's included. */
  readonly excerpt?: string;
}

/**
 * Completed calls with no resume policy that could observe the workspace, which a resume replays only with
 * `resumeTrust`. Labels may quote a prompt, so this is transcript only.
 */
export interface UnpoliciedCalls {
  readonly calls: number;
  /** Up to five distinct label patterns (`find:#`), in the order they completed. */
  readonly labels: readonly string[];
  /** More distinct label patterns completed than `labels` lists. */
  readonly more: boolean;
}

export interface AgentTiming {
  readonly label: string;
  readonly durationMs: number;
}

export interface RunTimingSnapshot {
  readonly wallMs: number;
  /** Summed time agents held a concurrency slot. */
  readonly agentMs: number;
  readonly peakConcurrency: number;
  readonly concurrencyCap: number;
  /** 95th-percentile wait for a concurrency slot (agents and classifier calls); 0 before the first. */
  readonly queueWaitP95Ms: number;
  /** Summed wait for a concurrency slot; absent on records written before it was kept. */
  readonly queueWaitMs?: number;
  /** The slowest agents by slot time, slowest first. */
  readonly slowestAgents: readonly AgentTiming[];
}

export interface RunDiagnosticsSnapshot {
  readonly counts: RunDiagnosticCounts;
  /** Non-zero warning counts only. */
  readonly warnings: Readonly<Partial<Record<RunWarningKind, number>>>;
  /** Non-zero authoring warning counts only. */
  readonly authoring: Readonly<Partial<Record<AuthoringWarningKind, number>>>;
  /** Up to three examples per authoring kind (label patterns or script lines), for transcript text only. */
  readonly authoringExamples: Readonly<Partial<Record<AuthoringWarningKind, readonly string[]>>>;
  /** The first few distinct script errors; a record keeps only their sites. */
  readonly scriptErrors: readonly ScriptErrorExample[];
  /**
   * The run's own script line a failure escaped from: the throw, or the line that awaited the failing call.
   * A record keeps it, so a delivery can quote the line from the run's sealed script.
   */
  readonly failureLine?: number;
  /** What a run that asked for `resumeTrust` found at its start; absent when it did not ask. */
  readonly resumeTrust?: ResumeTrustOutcome;
  /** How a resumed run's agent calls used the journal it resumed, by outcome key; absent for a run that resumes none. */
  readonly resume?: Readonly<Partial<Record<ResumeOutcomeKey, number>>>;
  /** The first call and reason text behind each outcome key that has one, for transcript text only. */
  readonly resumeExamples?: Readonly<Partial<Record<ResumeOutcomeKey, string>>>;
  /** Transcript only; absent when every completed call had a resume policy or could observe nothing. */
  readonly unpolicied?: UnpoliciedCalls;
  /** Transcript only: why the end-of-run workspace fingerprint behind `untrustableCalls` could not be taken. */
  readonly untrustableReason?: string;
  /** The run's output budget when the script reserved part of it; absent otherwise. */
  readonly budget?: RunBudgetReservation;
  /** Providers whose throttles this run met, by provider id; absent when none was throttled. */
  readonly providerCooldowns?: readonly ProviderCooldownTally[];
  /** The usage window that stopped a synchronous run admitting agents; absent when none did. */
  readonly usageLimit?: RunUsageLimit;
  /** Failed isolated agents whose worktree changes were written beside the run's record; absent when none. */
  readonly salvagedPatches?: RunSalvagedPatches;
  readonly timing: RunTimingSnapshot;
}

/** Failed isolated agents' worktree changes, kept as patch files in the runs directory. */
export interface RunSalvagedPatches {
  readonly count: number;
  /** The first few patches' file names in the runs directory, never their contents. */
  readonly files: readonly string[];
}

/** One provider's throttles as a run met them: cooldowns its agents started, and how long its new agents waited. */
export interface ProviderCooldownTally {
  readonly provider: string;
  /** Cooldowns a throttle on one of this run's agents started. */
  readonly throttles: number;
  /** Summed time this run's new agents waited for a cooldown, this run's own or another's. */
  readonly waitMs: number;
}

/** The provider usage window a synchronous run reached, by provider id and reset time only. */
export interface RunUsageLimit {
  readonly provider?: string;
  readonly resetAt?: number;
}

/** What `budget.reserve()` carved out of a run's output budget for `reserve: true` agents. */
export interface RunBudgetReservation {
  readonly total: number;
  readonly reserved: number;
}

export interface RunDiagnosticsOptions {
  readonly semaphore: { stats(): SemaphoreStats };
  /** The run's budget, read as the snapshot is taken so the Health block can show what the script reserved. */
  readonly budget?: Pick<WorkflowBudget, "total" | "reserved">;
  /** Wall clock for run duration; defaults to `Date.now`. */
  readonly now?: () => number;
  /** The run resumes another run's journal, so it accounts how each agent call used it. */
  readonly resuming?: boolean;
}

/**
 * How two of the engine's own progress log lines begin, beside the script's log() lines: the run's id, and an
 * authoring warning's first sighting. A live digest that already shows both leaves these lines out.
 */
export const RUN_ID_LOG_PREFIX = "run id: ";
export const AUTHORING_WARNING_LOG_PREFIX = "authoring warning ";

const MAX_SCRIPT_ERROR_EXAMPLES = 3;
/** Slot indexes a script error example names; its count covers the rest. */
const MAX_SITE_INDEXES = 3;
const MAX_SLOWEST_AGENTS = 3;
const MAX_AUTHORING_EXAMPLES = 3;
const MAX_UNPOLICIED_LABELS = 5;
/** Providers a run's cooldown tally keeps; a run rarely routes to more. */
const MAX_COOLDOWN_PROVIDERS = 5;
/** Salvaged patch files a run names; the count covers the rest. */
export const MAX_SALVAGED_PATCH_FILES = 5;

type MutableCounts = { -readonly [Key in keyof RunDiagnosticCounts]: RunDiagnosticCounts[Key] };

interface AuthoringTally {
  count: number;
  /** Every distinct example, so each is logged once however often it recurs. */
  readonly seen: Set<string>;
  readonly examples: string[];
}

/** One fan-out's slots that threw the same error at the same stage. */
interface ScriptErrorGroup {
  readonly error: unknown;
  readonly stage?: number;
  readonly location?: ScriptErrorLocation;
  readonly thrown: string;
  readonly indexes: number[];
}

type KeptScriptError = Omit<ScriptErrorExample, "indexes" | "count"> & { readonly indexes: number[]; count: number };

/**
 * One run's failure attribution, counters and timing. It lives on the run context, so sub-workflows share
 * it with their parent and two runs never mix.
 *
 * Every engine boundary that turns a failure into a row, a refusal or a log line marks the thrown error
 * as reported. A `parallel`/`pipeline` slot that fails with an unmarked error therefore failed in the
 * script's own code: the fan-out reporter logs and counts it as a script error instead of letting it
 * vanish into a `null` slot.
 */
export class RunDiagnostics {
  private readonly reported = new WeakSet<object>();
  private readonly counts: MutableCounts = {
    scriptErrors: 0,
    nullSlots: 0,
    undefinedSlots: 0,
    refusedBudget: 0,
    refusedLimit: 0,
    refusedUsageLimit: 0,
    refusedAllotment: 0,
    stoppedAtBudget: 0,
    classifierFailures: 0,
    subWorkflowFailures: 0,
    unlistedFailures: 0,
    journaledCalls: 0,
    unjournaledCalls: 0,
    unverifiedCalls: 0,
    untrustableCalls: 0,
  };
  private readonly warnings = new Map<RunWarningKind, number>();
  private readonly authoring = new Map<AuthoringWarningKind, AuthoringTally>();
  private readonly scriptErrorExamples: KeptScriptError[] = [];
  private failureLine: number | undefined;
  private resumeTrust: ResumeTrustOutcome | undefined;
  private readonly resume = new Map<ResumeOutcomeKey, number>();
  private readonly resumeExamples = new Map<ResumeOutcomeKey, string>();
  private unpoliciedCalls = 0;
  private readonly unpoliciedLabels: string[] = [];
  private unpoliciedMore = false;
  private untrustableReason: string | undefined;
  private readonly cooldowns = new Map<string, { throttles: number; waitMs: number }>();
  private usageLimit: RunUsageLimit | undefined;
  /** The run's calls that started no agent, sub-workflows' included, so a script looping on them can be stopped. */
  readonly runaway = new RunawayWatch();
  private salvagedPatchCount = 0;
  private readonly salvagedPatchFiles: string[] = [];
  private readonly loggedOnce = new Set<string>();
  /** Writes the report of each fan-out still open. */
  private readonly openFanOuts = new Set<() => void>();
  private scriptClosed = false;
  /** Errors already counted because nothing awaited them, or as the one that failed the run, but not yet given a slot. */
  private readonly unawaited = new WeakSet<object>();
  private listedRejections = 0;
  private readonly listedRejectionMessages = new Set<string>();
  private slowestAgents: AgentTiming[] = [];
  private agentMs = 0;
  private readonly now: () => number;
  private readonly startedAt: number;

  constructor(private readonly options: RunDiagnosticsOptions) {
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  /** Mark an error an engine boundary already attributed. A thrown primitive cannot be marked and stays unreported. */
  markReported(error: unknown): void {
    if (isObjectLike(error)) this.reported.add(error);
  }

  isReported(error: unknown): boolean {
    return isObjectLike(error) && this.reported.has(error);
  }

  warn(kind: RunWarningKind, count = 1): void {
    this.warnings.set(kind, (this.warnings.get(kind) ?? 0) + count);
  }

  /** A failed isolated agent's worktree changes were written to `path`, relative to the workflow cwd. */
  recordSalvagedPatch(path: string, label: string, out: DiagnosticsLog): void {
    this.salvagedPatchCount++;
    if (this.salvagedPatchFiles.length < MAX_SALVAGED_PATCH_FILES) this.salvagedPatchFiles.push(basename(path));
    out.log(`${label}: its worktree changes were salvaged to ${path}`);
  }

  /**
   * The calls a workflow scope left running when its script returned were stopped: count them, and log it once per
   * scope return, after their own stopped lines.
   */
  recordOrphanedCalls(count: number, out: DiagnosticsLog): void {
    if (count <= 0) return;
    this.warn("orphaned_call", count);
    const calls = count === 1 ? "1 agent call was" : `${count} agent calls were`;
    out.log(`${calls} still running when the workflow returned (missing await, e.g. forEach(async ...)?)`);
  }

  /** An agent waited for a process-wide agent slot; the run's first wait is logged. */
  recordGlobalSlotWait(capacity: number, out: DiagnosticsLog): void {
    this.warn("global_slot_wait");
    this.logOnce(
      out,
      "global-slot-wait",
      `waiting for a process-wide agent slot: all ${capacity} are held across workflow runs (PI_WORKFLOW_GLOBAL_CONCURRENCY)`,
    );
  }

  /** A throttle on one of this run's agents started `provider`'s cooldown; logged as the transition it is. */
  recordProviderThrottle(provider: string, cooldown: ProviderCooldown, now: number, out: DiagnosticsLog): void {
    const tally = this.cooldownTally(provider);
    if (tally !== undefined) tally.throttles++;
    this.logOnce(out, cooldownLogKey(provider, cooldown), `${provider} throttled: cooldown ${formatDuration(cooldown.until - now)}`);
  }

  /** A new agent waits for `provider`'s cooldown; the run's first wait in each cooldown is logged, unless it started it. */
  recordProviderCooldownWait(provider: string, cooldown: ProviderCooldown, now: number, out: DiagnosticsLog): void {
    this.logOnce(
      out,
      cooldownLogKey(provider, cooldown),
      `${provider} is cooling down after a rate limit: new agents wait ${formatDuration(cooldown.until - now)} before starting`,
    );
  }

  /** How long a new agent waited for `provider`'s cooldowns before it started. */
  recordProviderCooldownWaited(provider: string, waitMs: number): void {
    if (!Number.isFinite(waitMs) || waitMs <= 0) return;
    const tally = this.cooldownTally(provider);
    if (tally !== undefined) tally.waitMs += waitMs;
  }

  /**
   * A live agent of a synchronous run reached a provider usage window, so the run admits no new agents; logged once.
   * The first window reached is the one the Health block names.
   */
  recordUsageLimit(details: ProviderUsageLimitDetails, out: DiagnosticsLog): void {
    this.usageLimit ??= {
      ...(details.provider === undefined ? {} : { provider: details.provider }),
      ...(details.resetAt === undefined ? {} : { resetAt: details.resetAt }),
    };
    const provider = details.provider === undefined ? "provider" : details.provider;
    const reset = details.resetAt === undefined ? "reset time unknown" : `resets ${new Date(details.resetAt).toISOString()}`;
    this.logOnce(out, "refused:usage-limit", `${provider} usage limit reached (${reset}); starting no new agents, running ones finish`);
  }

  /**
   * Count an authoring mistake at `example`, an agent's label pattern or a script line. Each distinct example
   * is logged once, and only the first three of a kind are kept and logged, so a fan-out of differently
   * labelled agents cannot flush the log ring; the count still covers every call. `distinct` counts an
   * example once however often it recurs: a script's lint warning, when the script runs again as a sub-workflow.
   */
  recordAuthoringWarning(
    kind: AuthoringWarningKind,
    example: string,
    out: DiagnosticsLog,
    options: { readonly distinct?: boolean } = {},
  ): void {
    let tally = this.authoring.get(kind);
    if (!tally) {
      tally = { count: 0, seen: new Set(), examples: [] };
      this.authoring.set(kind, tally);
    }
    const first = !tally.seen.has(example);
    if (!first && options.distinct === true) return;
    tally.count++;
    if (!first) return;
    tally.seen.add(example);
    if (tally.examples.length >= MAX_AUTHORING_EXAMPLES) return;
    tally.examples.push(example);
    out.log(`${AUTHORING_WARNING_LOG_PREFIX}${kind} (${example}): ${AUTHORING_WARNING_FIXES[kind]}`);
  }

  /**
   * Count a call the output budget or live-agent limit refused, or a running agent the budget stopped, and log the
   * refusal once per run: once the budget is spent it refuses every later call, so a line per call would flush the
   * log ring. A sub-workflow's allotment is counted apart, since only the script can raise it. False when the
   * error is not a refusal, an agent stopped at its own `maxOutputTokens` included.
   */
  recordRefusal(error: unknown, out: DiagnosticsLog): boolean {
    if (safeInstanceOf(error, WorkflowBudgetExceededError) && error.scope === "run") {
      if (error.stopped) this.counts.stoppedAtBudget++;
      else this.counts.refusedBudget++;
      const held = error.reserved > 0 ? `, ${error.reserved} reserved for reserve: true agents` : "";
      this.logOnce(out, "refused:budget", `budget exhausted (spent ${error.spent} of ${error.total}${held}); refusing further agents`);
      return true;
    }
    if (safeInstanceOf(error, WorkflowBudgetExceededError) && error.scope === "sub-workflow") {
      this.counts.refusedAllotment++;
      this.logOnce(out, "refused:budget-allotment", `sub-workflow budget allotment exhausted (spent ${error.spent} of ${error.total}); refusing its further agents`);
      return true;
    }
    if (safeInstanceOf(error, WorkflowUsageLimitReachedError)) {
      this.counts.refusedUsageLimit++;
      this.recordUsageLimit(error.details, out);
      return true;
    }
    if (safeInstanceOf(error, WorkflowAgentLimitError)) {
      if (error.allotment) {
        this.counts.refusedAllotment++;
        this.logOnce(out, "refused:allotment", `sub-workflow agent allotment of ${error.maxAgents} reached; refusing its further agents`);
      } else {
        this.counts.refusedLimit++;
        this.logOnce(out, "refused:limit", `agent limit of ${error.maxAgents} reached; refusing further agents`);
      }
      return true;
    }
    return false;
  }

  /**
   * Count a failed `classify()` call; the first failure of each code is logged. No configured classifier is a
   * warning instead: callers probe for one and fall back, so it is not lost coverage.
   */
  recordClassifierFailure(error: unknown, out: DiagnosticsLog): void {
    // No configured classifier is the host's setup, not lost work: workflows probe for one and fall back.
    if (workflowErrorCode(error) === "WORKFLOW_CLASSIFIER_UNAVAILABLE") this.warn("classifier_unavailable");
    else this.counts.classifierFailures++;
    this.logOnce(out, `classify:${agentErrorCode(error)}`, `classify failed: ${unknownErrorMessage(error)}`);
  }

  /**
   * Count a rejected `api.workflow()` call. `out` is the calling scope's log; `locate` maps the child's own
   * script, which `workflow` names.
   */
  recordSubWorkflowFailure(error: unknown, ref: string, out: ScriptErrorOutput): void {
    this.counts.subWorkflowFailures++;
    const line = `workflow ${ref} failed: ${describeThrown(error, locateSafely(out.locate, error), out.workflow)}`;
    this.logOnce(out, `workflow:${line}`, line);
  }

  /**
   * The run's own script let a non-fatal `error` escape, failing the run. An error no engine boundary
   * reported is the script's own bug, so it counts as a script error. `location` is the line it escaped from.
   */
  recordRunFailure(error: unknown, location: ScriptErrorLocation | undefined): void {
    if (location !== undefined) this.failureLine = location.line;
    if (!this.isReported(error) && !this.wasUnawaited(error)) this.counts.scriptErrors++;
    // Another promise built on the same failed one can still reject before the script is closed.
    if (isObjectLike(error)) this.unawaited.add(error);
  }

  /**
   * A `parallel()` or `pipeline()` call rejected for its arguments: a script error counted and logged here, since a
   * script that never awaited the call would otherwise finish as if that work had run.
   */
  recordFanOutMisuse(error: Error, kind: FanOutKind, out: ScriptErrorOutput): void {
    this.counts.scriptErrors++;
    this.markReported(error);
    const location = locateSafely(out.locate, error);
    const thrown = describeThrown(error, location, out.workflow);
    this.logOnce(out, `misuse:${kind}:${thrown}`, `${kind} call rejected: ${thrown}`);
    this.keepScriptErrorExample({ error, location, thrown, indexes: [] }, kind, out);
  }

  /**
   * A promise the script built itself rejected with nothing awaiting it: a script error, unless an engine boundary
   * already attributed it (a failed agent a helper passed on).
   */
  recordUnawaitedRejection(reason: unknown, out: ScriptErrorOutput): void {
    if (this.scriptClosed || this.isReported(reason) || this.wasUnawaited(reason)) return;
    if (isObjectLike(reason)) this.unawaited.add(reason);
    this.counts.scriptErrors++;
    out.log(`rejected with nothing awaiting it: ${describeThrown(reason, locateSafely(out.locate, reason), out.workflow)}`);
  }

  private wasUnawaited(error: unknown): boolean {
    return isObjectLike(error) && this.unawaited.has(error);
  }

  /**
   * The run's script is over. Report the fan-outs it never saw settle (one it did not await, or one cut off by a
   * stop) while the run's result and record can still name their errors, and nothing of the script's after that.
   */
  closeScript(): void {
    this.scriptClosed = true;
    for (const report of this.openFanOuts) report();
  }

  /** Open the reporter for one fan-out call of a workflow scope. */
  openFanOut(call: FanOutCall, out: ScriptErrorOutput): FanOutReporter {
    // Slots that threw the same error at the same stage share one log line, written when the fan-out settles.
    const scriptErrors = new Map<string, ScriptErrorGroup>();
    let undefinedSlots = 0;
    const report = (): void => {
      if (!this.openFanOuts.delete(report)) return;
      for (const group of scriptErrors.values()) {
        const site = { kind: call.kind, indexes: group.indexes, count: group.indexes.length, stage: group.stage };
        out.log(`${describeSlots(site)} threw ${group.thrown}`);
        this.keepScriptErrorExample(group, call.kind, out);
      }
      if (undefinedSlots > 0) {
        const unit = call.kind === "pipeline" ? "items" : "slots";
        out.log(`${call.kind}: ${undefinedSlots} of ${call.size} ${unit} resolved to undefined; check for a missing return`);
      }
    };
    this.openFanOuts.add(report);
    return {
      onRecoverableFailure: (error, slot) => {
        if (this.scriptClosed) return;
        if (!call.settled) this.counts.nullSlots++;
        if (this.isReported(error)) return;
        if (!this.wasUnawaited(error)) this.counts.scriptErrors++;
        // A rethrow into an enclosing fan-out is the same script error, not a second one.
        this.markReported(error);
        const location = locateSafely(out.locate, error);
        const thrown = describeThrown(error, location, out.workflow);
        const key = `${slot.stage ?? 0}\0${thrown}`;
        const group = scriptErrors.get(key);
        if (group) group.indexes.push(slot.index);
        else scriptErrors.set(key, { error, stage: slot.stage, location, thrown, indexes: [slot.index] });
      },
      onUndefinedResult: () => {
        if (this.scriptClosed) return;
        this.counts.undefinedSlots++;
        undefinedSlots++;
      },
      settled: report,
    };
  }

  /** Whether a call that failed before it was queued gets a row, or is only counted. */
  listsRejection(error: unknown, out: DiagnosticsLog): boolean {
    const message = unknownErrorMessage(error);
    const isNew = !this.listedRejectionMessages.has(message) && this.listedRejectionMessages.size < MAX_LISTED_REJECTIONS;
    if (isNew || this.listedRejections < MAX_LISTED_REJECTIONS) {
      this.listedRejections++;
      this.listedRejectionMessages.add(message);
      return true;
    }
    this.counts.unlistedFailures++;
    this.logOnce(out, "unlisted", `more than ${MAX_LISTED_REJECTIONS} calls failed before they were queued; listing only new errors from here`);
    return false;
  }

  /** Count a completed agent call by whether a resume from this run can replay it. */
  recordCompletedCall(replay: CompletedCallReplay): void {
    if (replay === "journaled") {
      this.counts.journaledCalls++;
      return;
    }
    this.counts.unjournaledCalls++;
    if (replay === "unverified") this.counts.unverifiedCalls++;
  }

  /** Whether the run journaled unverified calls, so its record keeps an end-of-run workspace fingerprint. */
  hasUnverifiedCalls(): boolean {
    return this.counts.unverifiedCalls > 0;
  }

  /**
   * The end-of-run workspace fingerprint could not be taken, so no resume can trust this run's unverified calls:
   * they move to `untrustableCalls`, and the transcript keeps the reason.
   */
  recordUntrustableCalls(reason: string): void {
    this.counts.untrustableCalls += this.counts.unverifiedCalls;
    this.counts.unverifiedCalls = 0;
    this.untrustableReason = reason;
  }

  /** What the run's `resumeTrust` found at its start. */
  recordResumeTrust(outcome: ResumeTrustOutcome): void {
    this.resumeTrust = outcome;
  }

  /**
   * Count how a resumed run's agent call used the journal it resumes, under its fixed outcome key; the first
   * call and reason text of each key is kept for the transcript. A run that resumes nothing counts none.
   */
  recordResumeOutcome(label: string, outcome: ResumeCallOutcome): void {
    if (this.options.resuming !== true) return;
    const key = resumeOutcomeKey(outcome);
    this.resume.set(key, (this.resume.get(key) ?? 0) + 1);
    const reason = "reason" in outcome ? outcome.reason : undefined;
    if (reason !== undefined && !this.resumeExamples.has(key)) this.resumeExamples.set(key, `${label}: ${reason}`);
  }

  /** Count a completed call that had no resume policy and could observe the workspace, keeping its label pattern. */
  recordUnpoliciedCall(label: string): void {
    this.unpoliciedCalls++;
    const pattern = labelPattern(label);
    if (this.unpoliciedLabels.includes(pattern)) return;
    if (this.unpoliciedLabels.length < MAX_UNPOLICIED_LABELS) this.unpoliciedLabels.push(pattern);
    else this.unpoliciedMore = true;
  }

  /** Time one agent held a concurrency slot. */
  recordAgentTime(label: string, durationMs: number): void {
    if (!Number.isFinite(durationMs)) return;
    this.agentMs += durationMs;
    this.slowestAgents = [...this.slowestAgents, { label, durationMs }]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, MAX_SLOWEST_AGENTS);
  }

  snapshot(): RunDiagnosticsSnapshot {
    const semaphore = this.options.semaphore.stats();
    const queueWaits = [...semaphore.queueWaitsMs].sort((a, b) => a - b);
    const warnings: Partial<Record<RunWarningKind, number>> = {};
    for (const [kind, count] of this.warnings) warnings[kind] = count;
    const authoring: Partial<Record<AuthoringWarningKind, number>> = {};
    const authoringExamples: Partial<Record<AuthoringWarningKind, readonly string[]>> = {};
    for (const kind of AUTHORING_WARNING_KINDS) {
      const tally = this.authoring.get(kind);
      if (!tally || tally.count === 0) continue;
      authoring[kind] = tally.count;
      authoringExamples[kind] = [...tally.examples];
    }
    const resume: Partial<Record<ResumeOutcomeKey, number>> = {};
    const resumeExamples: Partial<Record<ResumeOutcomeKey, string>> = {};
    for (const key of RESUME_OUTCOME_KEYS) {
      const count = this.resume.get(key);
      if (count !== undefined) resume[key] = count;
      const example = this.resumeExamples.get(key);
      if (example !== undefined) resumeExamples[key] = example;
    }
    const reservation = budgetReservation(this.options.budget);
    return {
      counts: { ...this.counts },
      warnings,
      authoring,
      authoringExamples,
      scriptErrors: this.scriptErrorExamples.map((example) => ({ ...example, indexes: [...example.indexes] })),
      ...(this.failureLine === undefined ? {} : { failureLine: this.failureLine }),
      ...(this.resumeTrust === undefined ? {} : { resumeTrust: this.resumeTrust }),
      ...(this.resume.size === 0 ? {} : { resume }),
      ...(this.resumeExamples.size === 0 ? {} : { resumeExamples }),
      ...(this.unpoliciedCalls === 0
        ? {}
        : { unpolicied: { calls: this.unpoliciedCalls, labels: [...this.unpoliciedLabels], more: this.unpoliciedMore } }),
      ...(this.untrustableReason === undefined ? {} : { untrustableReason: this.untrustableReason }),
      ...(reservation === undefined ? {} : { budget: reservation }),
      ...(this.cooldowns.size === 0
        ? {}
        : { providerCooldowns: [...this.cooldowns].map(([provider, tally]) => ({ provider, ...tally })) }),
      ...(this.usageLimit === undefined ? {} : { usageLimit: { ...this.usageLimit } }),
      ...(this.salvagedPatchCount === 0
        ? {}
        : { salvagedPatches: { count: this.salvagedPatchCount, files: [...this.salvagedPatchFiles] } }),
      timing: {
        wallMs: Math.max(0, this.now() - this.startedAt),
        agentMs: this.agentMs,
        peakConcurrency: semaphore.peakActive,
        concurrencyCap: semaphore.capacity,
        queueWaitP95Ms: queueWaits.length > 0 ? percentile(queueWaits, 0.95) : 0,
        queueWaitMs: queueWaits.reduce((sum, wait) => sum + wait, 0),
        slowestAgents: this.slowestAgents.map((agent) => ({ ...agent })),
      },
    };
  }

  /** Keep a fan-out's error group as an example, or add it to an earlier example of the same error and site. */
  private keepScriptErrorExample(group: ScriptErrorGroup, kind: FanOutKind, out: ScriptErrorOutput): void {
    const name = thrownName(group.error);
    const message = unknownErrorMessage(group.error);
    const line = group.location?.line;
    const earlier = this.scriptErrorExamples.find((example) =>
      example.kind === kind && example.stage === group.stage && example.workflow === out.workflow
      && example.name === name && example.message === message && example.line === line
    );
    if (earlier) {
      earlier.count += Math.max(1, group.indexes.length);
      earlier.indexes.push(...group.indexes.slice(0, MAX_SITE_INDEXES - earlier.indexes.length));
      return;
    }
    if (this.scriptErrorExamples.length >= MAX_SCRIPT_ERROR_EXAMPLES) return;
    const excerpt = group.location === undefined ? undefined : quoteSafely(out.quote, group.location, out.workflow);
    this.scriptErrorExamples.push({
      kind,
      indexes: group.indexes.slice(0, MAX_SITE_INDEXES),
      // A call rejected for its arguments ran no slot, and counts as one error.
      count: Math.max(1, group.indexes.length),
      ...(group.stage === undefined ? {} : { stage: group.stage }),
      ...(out.workflow === undefined ? {} : { workflow: out.workflow }),
      ...(line === undefined ? {} : { line }),
      ...(name === undefined ? {} : { name }),
      message,
      ...(excerpt === undefined ? {} : { excerpt }),
    });
  }

  private cooldownTally(provider: string): { throttles: number; waitMs: number } | undefined {
    let tally = this.cooldowns.get(provider);
    if (tally === undefined && this.cooldowns.size < MAX_COOLDOWN_PROVIDERS) {
      tally = { throttles: 0, waitMs: 0 };
      this.cooldowns.set(provider, tally);
    }
    return tally;
  }

  private logOnce(out: DiagnosticsLog, key: string, message: string): void {
    if (this.loggedOnce.has(key)) return;
    this.loggedOnce.add(key);
    out.log(message);
  }
}

/** One log line per cooldown and run, however many of its agents hit or wait on it. */
function cooldownLogKey(provider: string, cooldown: ProviderCooldown): string {
  return `cooldown:${provider}:${cooldown.since}`;
}

function budgetReservation(budget: Pick<WorkflowBudget, "total" | "reserved"> | undefined): RunBudgetReservation | undefined {
  if (budget === undefined || budget.total === null) return undefined;
  const reserved = budget.reserved();
  return reserved > 0 ? { total: budget.total, reserved } : undefined;
}

function isObjectLike(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * `parallel slot index 2`, `pipeline item indexes 0, 3 stage 2` or `parallel slot indexes 0, 1, 2 (+4 more)`: slot
 * and item numbers are 0-based (a thunk's position in the `parallel()` array, or the `index` a pipeline stage
 * receives), stages count from 1, and a sub-workflow's site is prefixed with its name.
 */
export function describeScriptErrorSite(site: Omit<ScriptErrorSite, "line">): string {
  return site.workflow === undefined ? describeSlots(site) : `${site.workflow}: ${describeSlots(site)}`;
}

function describeSlots(site: Omit<ScriptErrorSite, "line" | "workflow">): string {
  const many = site.count > 1;
  // Rejected for its arguments, so no slot threw.
  if (site.indexes.length === 0) return `${site.kind} ${many ? `calls (×${site.count})` : "call"}`;
  const unit = site.kind === "parallel" ? "slot" : "item";
  const label = many ? `${unit} indexes` : `${unit} index`;
  const shown = site.indexes.slice(0, MAX_SITE_INDEXES);
  const more = site.count - shown.length;
  const stage = site.stage === undefined ? "" : ` stage ${site.stage}`;
  return `${site.kind} ${label} ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}${stage}`;
}

/** The script an excerpt or location names: `script`, or `child script` for a sub-workflow's. */
export function scriptName(workflow: string | undefined): string {
  return workflow === undefined ? "script" : `${workflow} script`;
}

/** `TypeError: message at script line 41`, when the workflow's locator maps the error to a line. */
function describeThrown(error: unknown, location: ScriptErrorLocation | undefined, workflow?: string): string {
  const name = thrownName(error);
  const message = unknownErrorMessage(error);
  const text = name === undefined ? message : message === "" ? name : `${name}: ${message}`;
  return location === undefined ? text : `${text} at ${scriptName(workflow)} line ${location.line}`;
}

function thrownName(error: unknown): string | undefined {
  if (!isObjectLike(error)) return undefined;
  try {
    const name: unknown = Reflect.get(error, "name");
    return typeof name === "string" && name.length > 0 ? name : undefined;
  } catch {
    return undefined;
  }
}

function locateSafely(locate: ScriptErrorLocator | undefined, error: unknown): ScriptErrorLocation | undefined {
  if (!locate) return undefined;
  try {
    return locate(error);
  } catch {
    return undefined;
  }
}

function quoteSafely(
  quote: ScriptLineQuoter | undefined,
  location: ScriptErrorLocation,
  workflow: string | undefined,
): string | undefined {
  if (!quote) return undefined;
  try {
    return quote(location, scriptName(workflow));
  } catch {
    return undefined;
  }
}
