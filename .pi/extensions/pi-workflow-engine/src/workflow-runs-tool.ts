import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  offersRetainedRunRecovery,
  readQuotableRunScript,
  recordScriptExcerpts,
  retainedRunRecoveryLines,
  retainedRunSummary,
  runScriptProvenance,
  type RecordScriptExcerpts,
  type RunScriptProvenance,
} from "./background-workflows.ts";
import { validateWorkflowRunId, WORKFLOW_RUNS_DIR } from "./journal.ts";
import type { WorkflowProgressSnapshot } from "./progress-types.ts";
import { AUTHORING_WARNING_LOG_PREFIX, RUN_ID_LOG_PREFIX } from "./run-diagnostics.ts";
import { agentRowParts, formatRunHealth, resumeReplay } from "./run-health.ts";
import { sessionWorkflowRunIds } from "./session-workflow-runs.ts";
import { truncateText } from "./text.ts";
import { agentIdleMs, countAgents, formatDuration, formatIdle, formatWaiting, workflowRunPhase } from "./ui/workflow-format.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import { formatWorkflowUsageLine } from "./usage.ts";
import { workflowResultSummary, type WorkflowRunReport } from "./workflow-execution.ts";
import type { ActiveWorkflowInspection, LiveWorkflowRuns } from "./workflow-inspections.ts";
import { formatResultForContext, formatWorkflowRunFileLines } from "./workflow-result-context.ts";
import { formatWorkflowRunDuration, isInlineWorkflowRun, supersedingRuns, workflowRunDisplayName } from "./workflow-run-history.ts";
import { readSealedWorkflowRunArgs } from "./workflow-run-args.ts";
import { workflowRunScriptFile, type WorkflowRunRecord, type WorkflowRunState } from "./workflow-run-record.ts";
import { isOwnWorkflowRun, UNSEALED_RUN_REASON } from "./workflow-run-resume.ts";
import { ProjectWorkflowRunStore, type WorkflowRunStore } from "./workflow-run-store.ts";

export const WORKFLOW_RUNS_WAIT_DEFAULT_MS = 60_000;
export const WORKFLOW_RUNS_WAIT_MAX_MS = 600_000;
/** Retained project runs `list` shows beside this session's active ones. */
const RECENT_RUN_LIMIT = 5;
const RUNNING_AGENT_LINE_LIMIT = 10;
const STATUS_LOG_LINE_LIMIT = 10;
const LOG_LINE_LENGTH = 200;
/** How often `until: "phase"` reads a run's current phase. */
const PHASE_POLL_MS = 250;

export type WorkflowRunsAction = "list" | "status" | "wait" | "stop";

export interface WorkflowRunsToolParams {
  readonly action: WorkflowRunsAction;
  readonly runId?: string;
  readonly waitMs?: number;
  readonly until?: "settled" | "phase";
}

export interface WorkflowRunsToolDetails {
  readonly action: WorkflowRunsAction;
  readonly runId?: string;
  /** The run's state when the call returned; a live run reads `running`. */
  readonly state?: WorkflowRunState;
  readonly error?: string;
}

export interface WorkflowRunsToolResult {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: WorkflowRunsToolDetails;
  readonly isError?: true;
}

export interface WorkflowRunsToolDependencies {
  readonly live: LiveWorkflowRuns;
  /**
   * Whether a run executes in this process, in any session. A queued or running resume that is not live was cut
   * off with its process, so it does not stand in for its source run (see {@link supersedingRuns}).
   */
  readonly isLive: (runId: string) => boolean;
  /** Stops a background run this session started, resolving with its stopped record; rejects for any other run. */
  readonly stop: (ctx: ExtensionContext, runId: string) => Promise<WorkflowRunRecord>;
  /**
   * The host just read this settled background run's outcome in a digest, so its pending delivery lands silently
   * instead of waking the agent to read it again.
   */
  readonly observe?: (ctx: ExtensionContext, runId: string) => void;
  readonly storeForCwd?: (cwd: string) => WorkflowRunStore;
  readonly now?: () => number;
  readonly phasePollMs?: number;
}

/**
 * The host's view of its workflow runs. A live run's digest comes from its in-memory progress and diagnostics,
 * so it carries agent error messages and log lines: transcript text, never written to a record. A run that is
 * not live in this session reads from its record, which keeps counts and codes only.
 */
export async function executeWorkflowRunsTool(
  params: WorkflowRunsToolParams,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  dependencies: WorkflowRunsToolDependencies,
): Promise<WorkflowRunsToolResult> {
  const runs = new WorkflowRunsView(ctx, dependencies);
  if (params.action === "list") return await runs.list();
  const runId = params.runId?.trim() ?? "";
  if (runId === "") {
    return runsError(params.action, `workflow_runs ${params.action} needs a runId; call it with action "list" to find one.`, "missing_run_id");
  }
  try {
    validateWorkflowRunId(runId);
  } catch (error) {
    return runsError(params.action, unknownErrorMessage(error), "invalid_run_id", runId);
  }
  switch (params.action) {
    case "status":
      return await runs.status(runId);
    case "wait":
      return await runs.wait(runId, params, signal);
    case "stop":
      return await runs.stop(runId);
  }
}

class WorkflowRunsView {
  private readonly store: WorkflowRunStore;
  private readonly now: () => number;
  private sessionRunIds: ReadonlySet<string> | undefined;

  constructor(
    private readonly ctx: ExtensionContext,
    private readonly dependencies: WorkflowRunsToolDependencies,
  ) {
    this.store = (dependencies.storeForCwd ?? ((cwd) => new ProjectWorkflowRunStore(cwd)))(ctx.cwd);
    this.now = dependencies.now ?? Date.now;
  }

  async list(): Promise<WorkflowRunsToolResult> {
    const now = this.now();
    const active = this.dependencies.live.activeRuns(this.ctx);
    const activeIds = new Set(active.map((run) => run.runId));
    const records = await this.store.list();
    const resumedAs = supersedingRuns(records, this.dependencies.isLive);
    const recent = records
      .filter((record) => !activeIds.has(record.runId))
      .sort((left, right) => right.createdAt - left.createdAt)
      .slice(0, RECENT_RUN_LIMIT);
    const resumable = await Promise.all(recent.map((record) => this.resumable(record, resumedAs.get(record.runId))));
    return runsResult("list", [
      active.length === 0 ? "Active in this session: none" : `Active in this session (${active.length}):`,
      ...active.map((run) => `- ${formatActiveRunLine(run, now)}`),
      recent.length === 0 ? "Recent runs in this project: none" : `Recent runs in this project (newest first, up to ${RECENT_RUN_LIMIT}):`,
      ...recent.map((record, index) => `- ${formatRetainedRunLine(record, resumable[index] ?? "no", now)}`),
    ]);
  }

  async status(runId: string): Promise<WorkflowRunsToolResult> {
    const live = this.dependencies.live.activeRun(this.ctx, runId);
    if (live) return runsResult("status", formatLiveRunStatus(live, this.now()), { runId, state: "running" });
    return await this.retained("status", runId, []);
  }

  async wait(runId: string, params: WorkflowRunsToolParams, signal: AbortSignal | undefined): Promise<WorkflowRunsToolResult> {
    const live = this.dependencies.live.activeRun(this.ctx, runId);
    if (!live) return await this.retained("wait", runId, [`Run ${runId} is not running in this session, so there is nothing to wait for.`, ""]);
    const waitMs = Math.min(WORKFLOW_RUNS_WAIT_MAX_MS, Math.max(0, Math.floor(params.waitMs ?? WORKFLOW_RUNS_WAIT_DEFAULT_MS)));
    const outcome = await waitForRun(live, params.until ?? "settled", waitMs, signal, this.dependencies.phasePollMs ?? PHASE_POLL_MS);
    if (outcome.kind === "settled") {
      // The settled promise resolves after the record's final write, so the record holds the outcome.
      const report = await live.settled;
      return await this.retained("wait", runId, [`Run ${runId} settled.`, ""], report);
    }
    const header = outcome.kind === "phase"
      ? `Run ${runId} moved from phase ${outcome.from} to ${outcome.to}.`
      : outcome.kind === "timeout"
        ? `Run ${runId} is still running after ${formatDuration(waitMs)}.`
        : `Waiting on run ${runId} was interrupted; the run itself goes on.`;
    return runsResult("wait", [header, "", ...formatLiveRunStatus(live, this.now())], { runId, state: "running" });
  }

  /** Only a background run this session started, the rule `/workflow:runs stop` applies to active runs. */
  async stop(runId: string): Promise<WorkflowRunsToolResult> {
    const live = this.dependencies.live.activeRun(this.ctx, runId);
    if (live && !live.background) {
      return runsError(
        "stop",
        `Workflow run ${runId} is running synchronously: the workflow call that started it returns when it ends, so it cannot be stopped from here. If it must end now, ask the user to interrupt the turn.`,
        "synchronous_run",
        runId,
      );
    }
    if (!live) {
      const record = await this.store.load(runId);
      if (!record) return notFound("stop", runId);
      const paused = record.state === "paused"
        ? ` The user can cancel its scheduled resume with /workflow:runs stop ${runId}.`
        : "";
      return runsError(
        "stop",
        `Workflow run ${runId} is not active in this session (it is ${record.state}); only a background run this session started can be stopped.${paused}`,
        "not_active",
        runId,
      );
    }
    let record: WorkflowRunRecord;
    try {
      record = await this.dependencies.stop(this.ctx, runId);
    } catch (error) {
      return runsError("stop", `Workflow run ${runId} did not stop: ${unknownErrorMessage(error)}`, "stop_failed", runId);
    }
    return runsResult(
      "stop",
      [`Stopped workflow run ${runId}.`, "", ...formatRetainedRunStatus(record, { now: this.now(), recovery: await this.recoveryLines(record) })],
      { runId, state: record.state },
    );
  }

  /** A run that is not live here, from its record; `report` is the transcript Health block of a run that just settled. */
  private async retained(
    action: WorkflowRunsAction,
    runId: string,
    header: readonly string[],
    report?: WorkflowRunReport,
  ): Promise<WorkflowRunsToolResult> {
    const records = await this.store.list();
    const record = records.find((candidate) => candidate.runId === runId);
    if (!record) return notFound(action, runId);
    const resumedAs = supersedingRuns(records, this.dependencies.isLive).get(runId);
    const result = this.sessionResult(record);
    // The host now holds the settled run's outcome, so its delivery, still to come after this turn, need not
    // wake it again. Only a run this session started has a delivery here.
    if (
      record.state !== "queued" && record.state !== "running"
      && record.background?.delivery.state === "pending"
      && this.sessionRuns().has(runId)
    ) {
      this.dependencies.observe?.(this.ctx, runId);
    }
    const recovery = resumedAs === undefined ? await this.recoveryLines(record) : [`Resumed as: ${resumedAs}; check that run instead.`];
    // The record keeps script line numbers only; a run that just settled here has the transcript's own quotes.
    const excerpts = report === undefined
      ? recordScriptExcerpts(record, await readQuotableRunScript(this.ctx.cwd, record))
      : { failure: report.excerpt ?? recordScriptExcerpts(record, undefined).failure };
    return runsResult(
      action,
      [...header, ...formatRetainedRunStatus(record, { now: this.now(), report, result, recovery, excerpts })],
      { runId, state: record.state },
    );
  }

  /**
   * A completed run's full result, bounded as a workflow result is, when the run's result or receipt reached this
   * session: a record the project ships is not this session's to read in full. Undefined when it adds nothing to
   * the outcome line.
   */
  private sessionResult(record: WorkflowRunRecord): string | undefined {
    if (record.state !== "completed" || record.result.kind !== "value" || !this.sessionRuns().has(record.runId)) return undefined;
    const text = formatResultForContext(record.result.value, record.runId);
    const summary = workflowResultSummary(record.result.value);
    if (text === summary) return undefined;
    // The outcome line already gives the summary.
    return summary !== undefined && text.startsWith(`${summary}\n\n`) ? text.slice(summary.length + 2) : text;
  }

  /**
   * The call that resumes a retained run, as this session can make it. A run this pi install did not record names
   * none: a repository can ship a record, script and journal of its own, and the workflow tool refuses to resume it
   * (see {@link isOwnWorkflowRun}). A chained run's resume passes the same `inputFromRun`, which takes only runs
   * whose results this session received, so elsewhere it names none either. The call reuses the run's args only
   * when they verify as the tool verifies them.
   */
  private async recoveryLines(record: WorkflowRunRecord): Promise<string[]> {
    if (!offersRetainedRunRecovery(record)) return [];
    if (!(await this.ownRun(record))) {
      const script = join(WORKFLOW_RUNS_DIR, workflowRunScriptFile(record.runId));
      return [
        isInlineWorkflowRun(record) && record.scriptFile !== undefined
          ? `Next: none: for run ${record.runId}, ${UNSEALED_RUN_REASON}, so the workflow tool does not resume it, and its script ${script} may not be this install's; read it, and ask the user, before running anything from it.`
          : `Next: none: for run ${record.runId}, ${UNSEALED_RUN_REASON}, so the workflow tool does not resume it.`,
      ];
    }
    const missing = (record.chainedFrom ?? []).filter((runId) => !this.sessionRuns().has(runId));
    if (missing.length > 0) {
      return [
        `Next: none from this session: a resume passes inputFromRun ${missing.join(", ")} again, which takes only runs whose results reached the session; resume it from the session that started it.`,
      ];
    }
    const lines = retainedRunRecoveryLines(record, await readSealedWorkflowRunArgs(this.ctx.cwd, record));
    const provenance = await this.scriptProvenance(record);
    if (provenance === "edited") {
      return ["Its persisted script does not match the run as this pi install sealed it, so the call below runs the file as it is now.", ...lines];
    }
    return provenance === "unsealed"
      ? ["This pi install holds no seal for its persisted script, or the file is gone, so the call below runs the file as it is now, if it exists.", ...lines]
      : lines;
  }

  /**
   * `yes`, `yes, with resumeTrust`, `no`, `no (nothing journaled)` when its recovery call runs the workflow again,
   * `no (no seal from this install)` for a run this install cannot vouch for (see {@link isOwnWorkflowRun}), or why
   * a chained run resumes only from the session that started it.
   */
  private async resumable(record: WorkflowRunRecord, resumedAs: string | undefined): Promise<string> {
    if (resumedAs !== undefined || !offersRetainedRunRecovery(record)) return "no";
    if (!(await this.ownRun(record))) return "no (no seal from this install)";
    const replay = resumeReplay(record.health?.counts);
    if (replay === "none") return "no (nothing journaled)";
    if (!(record.chainedFrom ?? []).every((runId) => this.sessionRuns().has(runId))) return "only from the session that started it";
    return replay === "trusted" ? "yes, with resumeTrust" : "yes";
  }

  /**
   * How this install stands to the persisted script an inline run's recovery call runs, for a run it can vouch
   * for: one whose result or receipt reached this session is its own even when its seal could not be written or
   * its script is gone, so `foreign` reads `unsealed` here.
   */
  private async scriptProvenance(record: WorkflowRunRecord): Promise<RunScriptProvenance | "unsealed" | undefined> {
    const provenance = await runScriptProvenance(this.ctx.cwd, record);
    return provenance === "foreign" ? "unsealed" : provenance;
  }

  /** Whether this install can vouch for the run, so the workflow tool resumes it (see {@link isOwnWorkflowRun}). */
  private async ownRun(record: WorkflowRunRecord): Promise<boolean> {
    return await isOwnWorkflowRun(record.runId, record, () => this.sessionRuns());
  }

  /** Runs this session received a result, receipt or delivery for; read once per call, and only when needed. */
  private sessionRuns(): ReadonlySet<string> {
    this.sessionRunIds ??= sessionWorkflowRunIds(this.ctx.sessionManager.getEntries());
    return this.sessionRunIds;
  }
}

type WaitOutcome =
  | { readonly kind: "settled" }
  | { readonly kind: "phase"; readonly from: string; readonly to: string }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" };

/** Block until the run settles, its phase changes (`until: "phase"`), `waitMs` passes, or the tool call aborts. */
async function waitForRun(
  run: ActiveWorkflowInspection,
  until: "settled" | "phase",
  waitMs: number,
  signal: AbortSignal | undefined,
  pollMs: number,
): Promise<WaitOutcome> {
  if (signal?.aborted) return { kind: "aborted" };
  const from = workflowRunPhase(run.snapshot());
  const done = Promise.withResolvers<WaitOutcome>();
  const timer = setTimeout(() => done.resolve({ kind: "timeout" }), waitMs);
  const poll = until === "phase"
    ? setInterval(() => {
      const to = workflowRunPhase(run.snapshot());
      if (to !== from) done.resolve({ kind: "phase", from, to });
    }, pollMs)
    : undefined;
  const onAbort = () => done.resolve({ kind: "aborted" });
  signal?.addEventListener("abort", onAbort, { once: true });
  void run.settled.then(() => done.resolve({ kind: "settled" }));
  try {
    return await done.promise;
  } finally {
    clearTimeout(timer);
    if (poll !== undefined) clearInterval(poll);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** `<runId> <name> · running in the background · phase Verify · 12/20 agents · 1 failed · 3m 2s`. */
export function formatActiveRunLine(run: ActiveWorkflowInspection, now = Date.now()): string {
  const snapshot = run.snapshot();
  return [
    `${run.runId} ${run.name}`,
    `running ${run.background ? "in the background" : "synchronously"}`,
    `phase ${workflowRunPhase(snapshot)}`,
    ...agentRowParts(snapshot),
    formatDuration(now - snapshot.startedAt),
  ].join(" · ");
}

/**
 * The session's other executing runs, closing a background start receipt or a woken delivery so the host sees
 * what is still in flight before it acts; none when nothing else runs.
 */
export function formatStillRunningLines(
  runs: readonly ActiveWorkflowInspection[],
  excludeRunIds: ReadonlySet<string>,
  now = Date.now(),
): string[] {
  const others = runs.filter((run) => !excludeRunIds.has(run.runId));
  if (others.length === 0) return [];
  return ["Still running in this session:", ...others.map((run) => `- ${formatActiveRunLine(run, now)}`)];
}

/** `<runId> <name> · completed · phase Synthesize · 30/30 agents · 0 failed · 5m 1s · resumable no`. */
function formatRetainedRunLine(record: WorkflowRunRecord, resumable: string, now: number): string {
  return [
    `${record.runId} ${workflowRunDisplayName(record)}`,
    record.state,
    `phase ${workflowRunPhase(record.progress)}`,
    ...agentRowParts(record.progress),
    formatWorkflowRunDuration(record, now),
    `resumable ${resumable}`,
  ].join(" · ");
}

/** A live run's digest: its Health block so far, phase, running agents with their elapsed time, and recent log. */
function formatLiveRunStatus(run: ActiveWorkflowInspection, now: number): string[] {
  const snapshot = run.snapshot();
  const phase = workflowRunPhase(snapshot);
  const reached = new Set(snapshot.phases.map((reachedPhase) => reachedPhase.title));
  const planned = (snapshot.plannedPhases ?? []).filter((title) => !reached.has(title) && title !== phase);
  const usage = formatWorkflowUsageLine(snapshot.usage, { models: true });
  return [
    `Run ${run.runId}: ${run.name}`,
    `State: running ${run.background ? "in the background" : "synchronously"} · ${formatDuration(now - snapshot.startedAt)} elapsed`,
    `Phase: ${phase}${planned.length > 0 ? ` · planned next: ${planned.join(", ")}` : ""}`,
    ...formatRunHealth(snapshot, run.diagnostics?.(), { audience: "transcript", live: true }),
    ...runningAgentLines(snapshot, now),
    ...recentLogLines(snapshot),
    ...(usage === undefined ? [] : [usage]),
  ];
}

/**
 * Longest-running first, so a stuck agent heads the list; agents whose sessions have done nothing for a while are
 * named first of all, since only the user can skip one (the inspector's `s`) and stopping the run ends them all.
 */
function runningAgentLines(snapshot: WorkflowProgressSnapshot, now: number): string[] {
  const running = snapshot.phases
    .flatMap((phase) => phase.agents.filter((row) => row.status === "running").map((row) => ({ row, phase: phase.title })))
    .sort((left, right) => (left.row.startedAt ?? now) - (right.row.startedAt ?? now));
  const queued = countAgents(snapshot.phases).queued;
  if (running.length === 0 && queued === 0) return [];
  const lines = [`Running agents: ${running.length}${queued > 0 ? ` (${queued} queued)` : ""}`];
  const idle = running.filter(({ row }) => agentIdleMs(row, now) !== undefined).map(({ row }) => row.label);
  if (idle.length > 0) {
    const named = idle.slice(0, RUNNING_AGENT_LINE_LIMIT).join(", ");
    const more = idle.length > RUNNING_AGENT_LINE_LIMIT ? `, … ${idle.length - RUNNING_AGENT_LINE_LIMIT} more` : "";
    lines.push(`Idle agents: ${idle.length} (${named}${more}); the user can skip one from the inspector, or stop the run`);
  }
  for (const { row, phase } of running.slice(0, RUNNING_AGENT_LINE_LIMIT)) {
    const elapsed = formatDuration(now - (row.startedAt ?? now));
    const idleMs = agentIdleMs(row, now);
    const state = formatWaiting(row) ?? (idleMs === undefined ? undefined : formatIdle(idleMs));
    const parts = [state, row.lastTool].filter((part): part is string => part !== undefined);
    lines.push(`- ${row.label} [${phase}] ${elapsed}${parts.map((part) => ` · ${part}`).join("")}`);
  }
  if (running.length > RUNNING_AGENT_LINE_LIMIT) lines.push(`- … ${running.length - RUNNING_AGENT_LINE_LIMIT} more running`);
  return lines;
}

/**
 * The run's recent log, leaving out the engine's lines the digest already shows: the run id in its header, and
 * authoring warnings and agent failures in its Health block. What remains is mostly the script's own log().
 */
function recentLogLines(snapshot: WorkflowProgressSnapshot): string[] {
  const failures = snapshot.phases.flatMap((phase) => phase.agents.filter((row) => row.status === "failed").map((row) => `${row.label} failed: `));
  const repeated = [RUN_ID_LOG_PREFIX, AUTHORING_WARNING_LOG_PREFIX, ...failures];
  const recent = snapshot.logs.filter((line) => !repeated.some((prefix) => line.startsWith(prefix))).slice(-STATUS_LOG_LINE_LIMIT);
  if (recent.length === 0) return [];
  return [`Recent log (last ${recent.length}):`, ...recent.map((line) => `  ${truncateText((line.split(/\r?\n/, 1)[0] ?? "").trim(), LOG_LINE_LENGTH)}`)];
}

interface RetainedRunStatus {
  readonly now: number;
  /** The transcript Health block of a run that just settled in this process. */
  readonly report?: WorkflowRunReport;
  /** The full result, for a completed run whose result this session may read. */
  readonly result?: string;
  /** The call that resumes the run, or where its resume went. */
  readonly recovery: readonly string[];
  /** Quotes for the record's script lines, from the run's sealed script, and a failed run's fatal line. */
  readonly excerpts?: RecordScriptExcerpts;
}

/**
 * A run's digest from its record: state, the Health block (the transcript one when the run just settled in this
 * process, else the record's counts and codes), outcome and result, files, and the call that resumes it.
 */
function formatRetainedRunStatus(record: WorkflowRunRecord, status: RetainedRunStatus): string[] {
  const inFlight = record.state === "queued" || record.state === "running";
  const resumedFrom = record.options.resumeFromRunId;
  const usage = formatWorkflowUsageLine(record.usage, { models: true });
  return [
    `Run ${record.runId}: ${workflowRunDisplayName(record)}${resumedFrom === undefined ? "" : ` (resumed from ${resumedFrom})`}`,
    `State: ${record.state} · phase ${workflowRunPhase(record.progress)} · ${formatWorkflowRunDuration(record, status.now)}`,
    ...(inFlight ? ["It is not running in this session: another pi session may own it, or the process that ran it ended."] : []),
    ...(status.report?.health ?? formatRunHealth(record.progress, record.health, { audience: "record", quote: status.excerpts?.quote })),
    ...(inFlight ? [] : [`Outcome: ${retainedRunSummary(record)}`]),
    ...(record.state === "failed" && status.excerpts?.failure !== undefined ? [status.excerpts.failure] : []),
    ...(status.result === undefined ? [] : ["", status.result]),
    "",
    ...formatWorkflowRunFileLines(record.runId, record.scriptFile !== undefined),
    ...status.recovery,
    ...(usage === undefined ? [] : [usage]),
  ];
}

function notFound(action: WorkflowRunsAction, runId: string): WorkflowRunsToolResult {
  return runsError(action, `Workflow run ${runId} was not found; call workflow_runs with action "list" for the runs this session and project know.`, "not_found", runId);
}

function runsResult(
  action: WorkflowRunsAction,
  lines: readonly string[],
  details: Omit<WorkflowRunsToolDetails, "action"> = {},
): WorkflowRunsToolResult {
  return { content: [{ type: "text", text: lines.join("\n") }], details: { action, ...details } };
}

function runsError(action: WorkflowRunsAction, text: string, error: string, runId?: string): WorkflowRunsToolResult {
  return {
    content: [{ type: "text", text }],
    details: { action, error, ...(runId === undefined ? {} : { runId }) },
    isError: true,
  };
}
