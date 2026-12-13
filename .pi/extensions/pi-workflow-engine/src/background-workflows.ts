import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowAbortError, WorkflowPauseError } from "./cancellation.ts";
import { isRecord } from "./guards.ts";
import { inlineScriptFingerprint } from "./inline-workflow.ts";
import type { ScriptLineQuoter } from "./run-diagnostics.ts";
import { formatRecoveryHint, formatRunHealth, isRunHealthDegraded, quoteLine } from "./run-health.ts";
import { formatScriptLineExcerpt } from "./script-error-location.ts";
import type { WorkflowBackgroundOrigin } from "./types.ts";
import {
  stopWorkflowRunRecord,
  transitionWorkflowRun,
  type WorkflowRunRecord,
  type WorkflowRunState,
} from "./workflow-run-record.ts";
import { updateWorkflowRunDelivery, type WorkflowRunDelivery } from "./workflow-run-background.ts";
import { isInlineWorkflowRun } from "./workflow-run-history.ts";
import { verifyWorkflowRunScriptSeal } from "./workflow-run-seal.ts";
import { ProjectWorkflowRunStore, readWorkflowRunScript, type WorkflowRunStore } from "./workflow-run-store.ts";
import { truncateText } from "./text.ts";
import { formatWorkflowUsageLine } from "./usage.ts";
import { workflowResultSummary } from "./workflow-execution.ts";
import { formatResultForContext, formatWorkflowRunFileLines } from "./workflow-result-context.ts";
import { unknownErrorMessage } from "./unknown-error.ts";

const BACKGROUND_DELIVERY_CUSTOM_TYPE = "workflow-result";
const SHUTDOWN_WAIT_MS = 5_000;
const SUMMARY_LIMIT = 500;

export interface BackgroundWorkflowStartInput {
  readonly ctx: ExtensionContext;
  readonly runId: string;
  readonly name: string;
  readonly run: (signal: AbortSignal, onStarted: () => void) => Promise<void>;
}

export interface BackgroundWorkflowResultDetails {
  readonly name: string;
  /** The retained result of a completed run, so the delivery renders like a foreground result; else `{ summary }`. */
  readonly result: unknown;
  readonly summary: string;
  readonly startedAt?: number;
  readonly completedAt: number;
  readonly usage: WorkflowRunRecord["usage"];
  readonly runId: string;
  readonly resumedFromRunId?: string;
  readonly background: true;
  readonly status: WorkflowRunState;
}

/**
 * What a run settled in this process leaves for its delivery: transcript text its record never holds. A
 * delivery after a restart has only the record's counts and codes.
 */
export interface BackgroundRunTranscript {
  readonly health?: readonly string[];
  /** A failed run's `at script line N: <text>`. */
  readonly excerpt?: string;
}

type SessionAvailability = "available" | "missing" | "unknown";

interface BackgroundWorkflowDependencies {
  readonly storeForCwd?: (cwd: string) => WorkflowRunStore;
  /** Reads the run's own script to quote its script error lines when the delivery has only the record. */
  readonly readRunScript?: (cwd: string, record: WorkflowRunRecord) => Promise<string | undefined>;
  readonly sessionAvailability?: (cwd: string, sessionId: string) => Promise<SessionAvailability>;
  readonly log?: (message: string) => void;
  readonly shutdownWaitMs?: number;
}

interface ActiveBackgroundRun {
  readonly controller: AbortController;
  readonly name: string;
  readonly sessionId: string;
  readonly settled: Promise<void>;
  readonly isSettled: () => boolean;
}

type BackgroundWorkflowSettledListener = (ctx: ExtensionContext, runId: string) => void | Promise<void>;

/** Owns background runs for one extension instance and routes their durable completion delivery. */
export class BackgroundWorkflowCoordinator {
  private readonly active = new Map<string, ActiveBackgroundRun>();
  private settledListener: BackgroundWorkflowSettledListener | undefined;
  private readonly pendingDelivery = new Map<string, Set<string>>();
  private readonly transcripts = new Map<string, BackgroundRunTranscript>();
  private readonly shuttingDown = new Set<string>();
  private readonly storeForCwd: (cwd: string) => WorkflowRunStore;
  private readonly readRunScript: (cwd: string, record: WorkflowRunRecord) => Promise<string | undefined>;
  private readonly sessionAvailability: (cwd: string, sessionId: string) => Promise<SessionAvailability>;
  private readonly log: (message: string) => void;
  private readonly shutdownWaitMs: number;

  constructor(
    private readonly pi: Pick<ExtensionAPI, "sendMessage">,
    dependencies: BackgroundWorkflowDependencies = {},
  ) {
    this.storeForCwd = dependencies.storeForCwd ?? ((cwd) => new ProjectWorkflowRunStore(cwd));
    this.readRunScript = dependencies.readRunScript ?? readSealedRunScript;
    this.sessionAvailability = dependencies.sessionAvailability ?? defaultSessionAvailability;
    this.log = dependencies.log ?? ((message) => process.stderr.write(`${message}\n`));
    this.shutdownWaitMs = dependencies.shutdownWaitMs ?? SHUTDOWN_WAIT_MS;
  }

  async start(input: BackgroundWorkflowStartInput): Promise<void> {
    if (this.active.has(input.runId)) throw new Error(`Background workflow ${input.runId} is already active.`);

    const sessionId = input.ctx.sessionManager.getSessionId();
    const controller = new AbortController();
    let accepted = false;
    let deliveryScheduled = false;
    let settled = false;
    // Settles once: a rejection after the run published its metadata is ignored.
    const started = Promise.withResolvers<void>();

    const scheduleDelivery = (): void => {
      if (deliveryScheduled || !accepted || !settled || this.shuttingDown.has(sessionId)) return;
      deliveryScheduled = true;
      void this.queueOrDeliver(input.ctx, input.runId).catch((error: unknown) => {
        this.log(`[workflow:${input.runId}] background delivery failed: ${unknownErrorMessage(error)}`);
      });
    };

    const settledPromise = (async () => {
      try {
        await input.run(controller.signal, () => started.resolve());
        started.reject(new Error("Background workflow ended before publishing run metadata."));
      } catch (error) {
        started.reject(error);
      } finally {
        settled = true;
        this.active.delete(input.runId);
        await this.notifyRunSettled(input.ctx, input.runId);
        scheduleDelivery();
      }
    })();
    this.active.set(input.runId, {
      controller,
      name: input.name,
      sessionId,
      settled: settledPromise,
      isSettled: () => settled,
    });

    await started.promise;
    const record = await this.storeForCwd(input.ctx.cwd).load(input.runId);
    if (record?.state !== "running" || !record.background || record.background.origin.sessionId !== sessionId) {
      controller.abort(new WorkflowAbortError("Background workflow could not persist its origin metadata."));
      throw new Error(`Background workflow ${input.runId} did not create a durable run record.`);
    }

    accepted = true;
    scheduleDelivery();
  }

  activeRunIds(ctx: Pick<ExtensionContext, "sessionManager">): ReadonlySet<string> {
    const sessionId = ctx.sessionManager.getSessionId();
    return new Set(
      [...this.active.entries()]
        .filter(([, run]) => run.sessionId === sessionId)
        .map(([runId]) => runId),
    );
  }

  /** Keep a settled run's transcript text until its delivery is sent. */
  rememberTranscript(runId: string, transcript: BackgroundRunTranscript): void {
    this.transcripts.set(runId, transcript);
  }

  onRunSettled(listener: BackgroundWorkflowSettledListener): void {
    this.settledListener = listener;
  }

  async stop(ctx: ExtensionContext, runId: string): Promise<WorkflowRunRecord> {
    const active = this.active.get(runId);
    if (!active || active.sessionId !== ctx.sessionManager.getSessionId()) {
      throw new Error(`Workflow run ${runId} is not active in this session.`);
    }
    active.controller.abort(new WorkflowAbortError("Workflow stopped by user."));
    await waitForRuns([active.settled], this.shutdownWaitMs);
    const store = this.storeForCwd(ctx.cwd);
    if (!active.isSettled()) {
      await forceStoppedRecord(store, runId);
      this.log(`[workflow:${runId}] background workflow did not settle after stop; retained state was forced to stopped.`);
    }
    const record = await store.load(runId);
    if (!record) throw new Error(`Workflow run ${runId} was not found after stopping.`);
    if (record.state !== "stopped") throw new Error(`Workflow run ${runId} settled as ${record.state} instead of stopped.`);
    return record;
  }

  async agentSettled(ctx: ExtensionContext): Promise<void> {
    await this.flushPending(ctx);
  }

  async durableRunSettled(ctx: ExtensionContext, runId: string): Promise<void> {
    await this.queueOrDeliver(ctx, runId);
  }

  async sessionStarted(ctx: ExtensionContext): Promise<void> {
    const store = this.storeForCwd(ctx.cwd);
    let records: WorkflowRunRecord[];
    try {
      records = await store.list();
    } catch (error) {
      this.log(`[workflow] background recovery could not load run history: ${unknownErrorMessage(error)}`);
      return;
    }
    const sessionId = ctx.sessionManager.getSessionId();
    const availability = new Map<string, SessionAvailability>();

    for (const loadedRecord of records) {
      let record = loadedRecord;
      try {
        record = await reconcileInterruptedRun(
          store,
          record,
          sessionId,
          this.active.has(record.runId),
        );
        if (!isPendingBackgroundOutcome(record)) continue;
        const originSessionId = record.background.origin.sessionId;
        if (originSessionId === sessionId) {
          await this.queueOrDeliver(ctx, record.runId);
          continue;
        }

        let status = availability.get(originSessionId);
        if (!status) {
          status = await this.sessionAvailability(ctx.cwd, originSessionId);
          availability.set(originSessionId, status);
        }
        if (status !== "missing") continue;

        const message = `Originating pi session ${originSessionId} is unavailable; result remains in workflow run history.`;
        await markDelivery(store, record.runId, {
          state: "unavailable",
          attemptedAt: Date.now(),
          message,
        });
        this.log(`[workflow:${record.runId}] ${message}`);
      } catch (error) {
        this.log(`[workflow:${record.runId}] background recovery failed: ${unknownErrorMessage(error)}`);
      }
    }
  }

  async sessionShutdown(ctx: ExtensionContext): Promise<void> {
    const sessionId = ctx.sessionManager.getSessionId();
    this.shuttingDown.add(sessionId);
    // A later session delivers these from their records.
    for (const runId of this.pendingDelivery.get(sessionId) ?? []) this.transcripts.delete(runId);
    this.pendingDelivery.delete(sessionId);
    const runs = [...this.active.entries()].filter(([, run]) => run.sessionId === sessionId);
    for (const [, run] of runs) {
      run.controller.abort(new WorkflowPauseError());
    }
    await waitForRuns(runs.map(([, run]) => run.settled), this.shutdownWaitMs);
    const store = this.storeForCwd(ctx.cwd);
    for (const [runId, run] of runs) {
      if (run.isSettled()) continue;
      try {
        await forcePausedRecord(store, runId);
        this.log(`[workflow:${runId}] background workflow did not settle during shutdown; retained state was forced to paused.`);
      } catch (error) {
        this.log(`[workflow:${runId}] failed to force paused state during shutdown: ${unknownErrorMessage(error)}`);
      }
    }
  }

  private async queueOrDeliver(ctx: ExtensionContext, runId: string): Promise<void> {
    const sessionId = ctx.sessionManager.getSessionId();
    if (this.shuttingDown.has(sessionId)) return;
    if (ctx.isIdle()) {
      try {
        if (await this.deliver(ctx, runId)) return;
      } catch (error) {
        this.addPending(sessionId, runId);
        throw error;
      }
    }
    this.addPending(sessionId, runId);
    if (ctx.isIdle()) await this.flushPending(ctx);
  }

  private async notifyRunSettled(ctx: ExtensionContext, runId: string): Promise<void> {
    try {
      await this.settledListener?.(ctx, runId);
    } catch (error) {
      this.log(`[workflow:${runId}] background settlement listener failed: ${unknownErrorMessage(error)}`);
    }
  }

  private async flushPending(ctx: ExtensionContext): Promise<void> {
    const sessionId = ctx.sessionManager.getSessionId();
    if (this.shuttingDown.has(sessionId)) return;
    const pending = this.pendingDelivery.get(sessionId);
    if (!pending) return;
    for (const runId of [...pending]) {
      try {
        if (await this.deliver(ctx, runId)) pending.delete(runId);
      } catch (error) {
        this.log(`[workflow:${runId}] background delivery retry failed: ${unknownErrorMessage(error)}`);
      }
    }
    if (pending.size === 0) this.pendingDelivery.delete(sessionId);
  }

  private addPending(sessionId: string, runId: string): void {
    const pending = this.pendingDelivery.get(sessionId) ?? new Set<string>();
    pending.add(runId);
    this.pendingDelivery.set(sessionId, pending);
  }

  private async deliver(ctx: ExtensionContext, runId: string): Promise<boolean> {
    const store = this.storeForCwd(ctx.cwd);
    const record = await store.load(runId);
    if (!record?.background || record.background.delivery.state !== "pending") {
      this.transcripts.delete(runId);
      return true;
    }
    if (record.background.origin.sessionId !== ctx.sessionManager.getSessionId()) return false;
    if (!isDeliverableState(record.state)) return false;

    if (!sessionHasBackgroundDelivery(ctx, runId)) {
      const details = backgroundResultDetails(record);
      const transcript = this.transcripts.get(runId);
      // After a restart only the record remains, and it keeps script error lines, never their text.
      const script = transcript === undefined && quotesOwnScript(record) ? await this.readRunScript(ctx.cwd, record) : undefined;
      this.pi.sendMessage(
        {
          customType: BACKGROUND_DELIVERY_CUSTOM_TYPE,
          content: formatBackgroundDelivery(record, details, transcript, script),
          display: true,
          details,
        },
        // Delivery waits for an idle session, and pi steers a message sent while a run starts into that run.
        { triggerTurn: wakesAgent(record) },
      );
    }
    await markDelivery(store, runId, { state: "delivered", deliveredAt: Date.now() });
    this.transcripts.delete(runId);
    return true;
  }
}

export function backgroundOrigin(
  ctx: Pick<ExtensionContext, "sessionManager">,
  requestedAt = Date.now(),
  wakeOnComplete = false,
): WorkflowBackgroundOrigin {
  const origin = { sessionId: ctx.sessionManager.getSessionId(), requestedAt };
  return wakeOnComplete ? { ...origin, wakeOnComplete } : origin;
}

export function backgroundResultDetails(record: WorkflowRunRecord): BackgroundWorkflowResultDetails {
  if (!isDeliverableState(record.state)) throw new Error(`Workflow run ${record.runId} has not finished or paused.`);
  const summary = backgroundSummary(record);
  return {
    name: record.workflow.name,
    result: record.state === "completed" && record.result.kind === "value" ? record.result.value : { summary },
    summary,
    startedAt: record.startedAt,
    completedAt: record.endedAt ?? record.updatedAt,
    usage: record.usage,
    runId: record.runId,
    resumedFromRunId: record.options.resumeFromRunId,
    background: true,
    status: record.state,
  };
}

function backgroundSummary(record: WorkflowRunRecord): string {
  if (record.state !== "completed") return truncateText(`Workflow ${record.state}: ${record.message}`, SUMMARY_LIMIT);
  if (record.result.kind === "unavailable") {
    return truncateText(`Workflow completed; retained result is unavailable: ${record.result.reason}`, SUMMARY_LIMIT);
  }
  const summary = workflowResultSummary(record.result.value);
  return summary === undefined ? "Workflow completed. Open run history for the retained result." : truncateText(summary, SUMMARY_LIMIT);
}

/**
 * The host model only sees this text, never `details`. A woken agent acts on it at once, so it gets the
 * result as the synchronous tool path renders it; a silent delivery keeps the summary. Both open with the
 * run's Health block and name the run's files so a later turn can read the retained result.
 */
export function formatBackgroundDelivery(
  record: WorkflowRunRecord,
  details: BackgroundWorkflowResultDetails,
  transcript?: BackgroundRunTranscript,
  script?: string,
): string {
  const woken = record.background?.origin.wakeOnComplete === true;
  const usage = woken && record.state === "completed" ? formatWorkflowUsageLine(record.usage) : undefined;
  // After a restart, the record's script error lines are quoted from the run's sealed script.
  const quote: ScriptLineQuoter | undefined = script === undefined
    ? undefined
    : (location, name) => formatScriptLineExcerpt(script, location, name);
  // In process, the run's own Health block; after a restart, what its record kept.
  const health = transcript?.health ?? formatRunHealth(record.progress, record.health, { audience: "record", quote });
  const failureLine = record.health?.failureLine;
  const excerpt = record.state !== "failed"
    ? undefined
    : transcript?.excerpt ?? (quote === undefined || failureLine === undefined ? undefined : quoteLine(quote, failureLine));
  return [
    `## Background workflow: ${details.name}`,
    "",
    // A resume, including an automatic one, has a new run id; name the run the agent started.
    details.resumedFromRunId ? `Run ID: ${details.runId} (resumed from ${details.resumedFromRunId})` : `Run ID: ${details.runId}`,
    `State: ${details.status}`,
    "",
    ...health,
    "",
    woken ? wokenDeliveryBody(record, details.summary) : details.summary,
    ...(excerpt === undefined ? [] : [excerpt]),
    "",
    ...backgroundRunFileLines(record),
    ...backgroundRecoveryLines(record),
    ...(usage === undefined ? [] : [usage]),
  ].join("\n");
}

/**
 * The exact call that resumes a run that failed, paused or lost coverage. A run the user stopped gets none,
 * nor one whose automatic resume is already scheduled.
 */
function backgroundRecoveryLines(record: WorkflowRunRecord): string[] {
  if (record.state === "stopped" || record.state === "queued" || record.state === "running") return [];
  if (record.state === "paused" && record.pause?.autoResume === true) return [];
  if (record.state === "completed" && !isRunHealthDegraded(record.progress, record.health)) return [];
  // A workflow whose source is unverifiable replays nothing, and an internal one no name resolves to.
  if (record.workflow.sourceKind === "unverifiable") return [];
  return formatRecoveryHint(
    {
      runId: record.runId,
      name: record.workflow.name,
      inline: isInlineWorkflowRun(record),
      scriptPersisted: record.scriptFile !== undefined,
      argumentsPresent: record.options.argumentsPresent,
    },
    record.health?.counts,
    record.state === "paused" ? record.pause : undefined,
  );
}

/** Whether a record names a line of the run's own script that a delivery could quote. */
function quotesOwnScript(record: WorkflowRunRecord): boolean {
  if (!isInlineWorkflowRun(record) || record.health === undefined) return false;
  return record.health.failureLine !== undefined
    || (record.health.scriptErrors ?? []).some((site) => site.line !== undefined && site.workflow === undefined);
}

/**
 * An inline run's persisted script, read the way a relaunch reads it: only when this install sealed the
 * run's fingerprint and the file still matches it. A repository can ship a record and script of its own,
 * and an edited script's lines no longer match the record's, so neither is quoted. Undefined otherwise.
 */
export async function readSealedRunScript(cwd: string, record: WorkflowRunRecord): Promise<string | undefined> {
  const fingerprint = record.workflow.sourceFingerprint;
  if (!isInlineWorkflowRun(record) || fingerprint === undefined || record.scriptSeal === undefined) return undefined;
  try {
    if (!(await verifyWorkflowRunScriptSeal(record.runId, fingerprint, record.scriptSeal))) return undefined;
    const source = await readWorkflowRunScript(cwd, record.runId);
    return inlineScriptFingerprint(source) === fingerprint ? source : undefined;
  } catch {
    return undefined;
  }
}

function wokenDeliveryBody(record: WorkflowRunRecord, summary: string): string {
  if (record.state !== "completed") return `Workflow ${record.state}: ${record.message}`;
  return record.result.kind === "value" ? formatResultForContext(record.result.value) : summary;
}

/** The retained record, script and journal, relative to the workflow cwd like the synchronous result's lines. */
function backgroundRunFileLines(record: WorkflowRunRecord): string[] {
  return formatWorkflowRunFileLines(record.runId, record.scriptFile !== undefined);
}

function sessionHasBackgroundDelivery(ctx: ExtensionContext, runId: string): boolean {
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "message" || entry.message.role !== "custom") continue;
    if (entry.message.customType !== BACKGROUND_DELIVERY_CUSTOM_TYPE) continue;
    const details = entry.message.details;
    if (isRecord(details) && details.background === true && details.runId === runId) return true;
  }
  return false;
}

function isPendingBackgroundOutcome(record: WorkflowRunRecord): record is WorkflowRunRecord & { readonly background: NonNullable<WorkflowRunRecord["background"]> } {
  return record.background?.delivery.state === "pending" && isDeliverableState(record.state);
}

/**
 * A run started under Dynamax wakes the agent to act on its result; others arrive silently. So does a run
 * the user stopped, or one paused with a resume already scheduled, whose successor wakes it instead.
 */
function wakesAgent(record: WorkflowRunRecord): boolean {
  if (record.background?.origin.wakeOnComplete !== true || record.state === "stopped") return false;
  return !(record.state === "paused" && record.pause?.autoResume === true);
}

function isDeliverableState(state: WorkflowRunState): state is "completed" | "failed" | "stopped" | "paused" {
  return state === "completed" || state === "failed" || state === "stopped" || state === "paused";
}

async function markDelivery(
  store: WorkflowRunStore,
  runId: string,
  delivery: WorkflowRunDelivery,
): Promise<void> {
  const latest = await store.load(runId);
  if (!latest?.background || latest.background.delivery.state !== "pending") return;
  await store.save(updateWorkflowRunDelivery(latest, delivery));
}

async function forcePausedRecord(store: WorkflowRunStore, runId: string): Promise<void> {
  const record = await store.load(runId);
  if (!record || (record.state !== "queued" && record.state !== "running")) return;
  await store.save(transitionWorkflowRun(record, {
    state: "paused",
    progress: record.progress,
    message: "Workflow paused because its host session shut down",
  }));
}

async function forceStoppedRecord(store: WorkflowRunStore, runId: string): Promise<void> {
  const record = await store.load(runId);
  if (!record || (record.state !== "queued" && record.state !== "running")) return;
  await store.save(stopWorkflowRunRecord(record));
}

async function reconcileInterruptedRun(
  store: WorkflowRunStore,
  record: WorkflowRunRecord,
  sessionId: string,
  active: boolean,
): Promise<WorkflowRunRecord> {
  if (
    active
    || record.background?.delivery.state !== "pending"
    || record.background.origin.sessionId !== sessionId
    || (record.state !== "queued" && record.state !== "running")
  ) {
    return record;
  }
  const paused = transitionWorkflowRun(record, {
    state: "paused",
    progress: record.progress,
    message: "Workflow paused because its host process ended before completion",
  });
  await store.save(paused);
  return paused;
}

async function defaultSessionAvailability(cwd: string, sessionId: string): Promise<SessionAvailability> {
  try {
    const sessions = await SessionManager.list(cwd);
    return sessions.some((session) => session.id === sessionId) ? "available" : "missing";
  } catch {
    return "unknown";
  }
}

async function waitForRuns(runs: readonly Promise<void>[], timeoutMs: number): Promise<void> {
  if (runs.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(runs),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
