import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowAbortError, WorkflowPauseError } from "./cancellation.ts";
import type { DynamaxTurnBudget } from "./dynamax.ts";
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
import {
  availableWorkflowRunActions,
  isInlineWorkflowRun,
  retainsSealedArgs,
  type WorkflowRunLifecycleAction,
} from "./workflow-run-history.ts";
import { verifyWorkflowRunScriptSeal } from "./workflow-run-seal.ts";
import { WORKFLOW_RESULT_CUSTOM_TYPE, workflowResultMessageDetails } from "./session-workflow-runs.ts";
import { ProjectWorkflowRunStore, readWorkflowRunScript, type WorkflowRunStore } from "./workflow-run-store.ts";
import { truncateText } from "./text.ts";
import { formatWorkflowUsageLine } from "./usage.ts";
import { workflowResultSummary } from "./workflow-execution.ts";
import { formatResultForContext, formatWorkflowRunFileLines } from "./workflow-result-context.ts";
import { unknownErrorMessage } from "./unknown-error.ts";

const SHUTDOWN_WAIT_MS = 5_000;
const SUMMARY_LIMIT = 500;

export interface BackgroundWorkflowStartInput {
  readonly ctx: ExtensionContext;
  readonly runId: string;
  readonly name: string;
  readonly run: (signal: AbortSignal, onStarted: () => void) => Promise<void>;
  /** The Dynamax turn pool the run holds its budget from; its waking delivery continues on this pool. */
  readonly turnPool?: DynamaxTurnBudget;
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
  /** The `/workflow:runs` relaunches the run offered when delivered, which the result's footer names. */
  readonly relaunchActions: readonly WorkflowRunLifecycleAction[];
  /** On a wake group's final delivery: the group and every member run it carries. */
  readonly wakeGroup?: { readonly name: string; readonly runIds: readonly string[] };
}

/** The Dynamax request a waking delivery continues, with what is left of its turn's output-token pool. */
export interface DynamaxContinuation {
  /** Absent when the request's turn set no pool. */
  readonly budgetRemaining?: number;
  /** The request's pool itself, when this process started the run: exact, so the woken turn draws on it. */
  readonly pool?: DynamaxTurnBudget;
  /** When the request was made: the newest continuing run's `origin.requestedAt`. */
  readonly requestedAt: number;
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
  /**
   * `Still running in this session:` lines for the session's other executing runs, synchronous ones included,
   * leaving out `excludeRunIds`; none when nothing else runs.
   */
  readonly stillRunning?: (ctx: ExtensionContext, excludeRunIds: ReadonlySet<string>) => readonly string[];
}

interface ActiveBackgroundRun {
  readonly controller: AbortController;
  readonly name: string;
  readonly sessionId: string;
  readonly settled: Promise<void>;
  readonly isSettled: () => boolean;
}

type BackgroundWorkflowSettledListener = (ctx: ExtensionContext, runId: string) => void | Promise<void>;
type DynamaxContinuationListener = (ctx: ExtensionContext, continuation: DynamaxContinuation) => void;

/** Owns background runs for one extension instance and routes their durable completion delivery. */
export class BackgroundWorkflowCoordinator {
  private readonly active = new Map<string, ActiveBackgroundRun>();
  /** The turn pool each run started in this process held its budget from, by run, until its session shuts down. */
  private readonly turnPools = new Map<string, { readonly sessionId: string; readonly pool: DynamaxTurnBudget }>();
  private settledListener: BackgroundWorkflowSettledListener | undefined;
  private continuationListener: DynamaxContinuationListener | undefined;
  private readonly pendingDelivery = new Map<string, Set<string>>();
  private readonly transcripts = new Map<string, BackgroundRunTranscript>();
  /** Per session, wake group members delivered silently whose transcripts wait for the group's final delivery. */
  private readonly heldTranscripts = new Map<string, Set<string>>();
  /** Per session, runs a wake group's final delivery carried, so their own delivery sends nothing more. */
  private readonly carriedRuns = new Map<string, Set<string>>();
  /** Per session, settled runs whose result the host already read from a `workflow_runs` result, so their delivery wakes no one. */
  private readonly observedRuns = new Map<string, Set<string>>();
  /** Deliveries run one at a time, so of a wake group's members settling together exactly one sends the final delivery. */
  private deliveries: Promise<void> = Promise.resolve();
  private readonly shuttingDown = new Set<string>();
  private readonly storeForCwd: (cwd: string) => WorkflowRunStore;
  private readonly readRunScript: (cwd: string, record: WorkflowRunRecord) => Promise<string | undefined>;
  private readonly sessionAvailability: (cwd: string, sessionId: string) => Promise<SessionAvailability>;
  private readonly log: (message: string) => void;
  private readonly shutdownWaitMs: number;
  private readonly stillRunning: BackgroundWorkflowDependencies["stillRunning"];

  constructor(
    private readonly pi: Pick<ExtensionAPI, "sendMessage">,
    dependencies: BackgroundWorkflowDependencies = {},
  ) {
    this.storeForCwd = dependencies.storeForCwd ?? ((cwd) => new ProjectWorkflowRunStore(cwd));
    this.readRunScript = dependencies.readRunScript ?? readSealedRunScript;
    this.sessionAvailability = dependencies.sessionAvailability ?? defaultSessionAvailability;
    this.log = dependencies.log ?? ((message) => process.stderr.write(`${message}\n`));
    this.shutdownWaitMs = dependencies.shutdownWaitMs ?? SHUTDOWN_WAIT_MS;
    this.stillRunning = dependencies.stillRunning;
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
    if (input.turnPool) this.turnPools.set(input.runId, { sessionId, pool: input.turnPool });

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

  /** The turn pool a run this process started held its budget from, so a resume of it draws on the same pool. */
  turnPool(runId: string): DynamaxTurnBudget | undefined {
    return this.turnPools.get(runId)?.pool;
  }

  onRunSettled(listener: BackgroundWorkflowSettledListener): void {
    this.settledListener = listener;
  }

  /** Called just before a waking delivery of a run started under Dynamax, so the turn it starts continues that request. */
  onDynamaxContinuation(listener: DynamaxContinuationListener): void {
    this.continuationListener = listener;
  }

  /**
   * The host read this settled run's result in a `workflow_runs` result during its own turn, so the run's delivery
   * still lands in the session, but silently and with its summary: waking the agent again would only repeat it.
   */
  resultObserved(ctx: Pick<ExtensionContext, "sessionManager">, runId: string): void {
    const sessionId = ctx.sessionManager.getSessionId();
    const observed = this.observedRuns.get(sessionId) ?? new Set<string>();
    observed.add(runId);
    this.observedRuns.set(sessionId, observed);
  }

  /** The session's other executing runs as `Still running in this session:` lines; none when nothing else runs. */
  stillRunningLines(ctx: ExtensionContext, excludeRunIds: ReadonlySet<string>): readonly string[] {
    return this.stillRunning?.(ctx, excludeRunIds) ?? [];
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

  /**
   * A run's record settled again outside its own run: the user stopped it while paused, or its automatic resume
   * could not start. A wake group waited on such a member, whose own delivery already went out silently, so that
   * delivery is made again: with no other member in flight it is the group's final one.
   */
  async durableRunSettled(ctx: ExtensionContext, runId: string): Promise<void> {
    const store = this.storeForCwd(ctx.cwd);
    const record = await store.load(runId);
    if (
      record?.background?.origin.wakeGroup !== undefined
      && record.background.origin.sessionId === ctx.sessionManager.getSessionId()
      && record.background.delivery.state === "delivered"
    ) {
      await store.save(updateWorkflowRunDelivery(record, { state: "pending" }));
    }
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
    for (const runId of [...(this.pendingDelivery.get(sessionId) ?? []), ...(this.heldTranscripts.get(sessionId) ?? [])]) {
      this.transcripts.delete(runId);
    }
    this.pendingDelivery.delete(sessionId);
    this.heldTranscripts.delete(sessionId);
    this.carriedRuns.delete(sessionId);
    this.observedRuns.delete(sessionId);
    for (const [runId, held] of this.turnPools) if (held.sessionId === sessionId) this.turnPools.delete(runId);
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

  private deliver(ctx: ExtensionContext, runId: string): Promise<boolean> {
    const delivery = this.deliveries.then(() => this.deliverNow(ctx, runId));
    this.deliveries = delivery.then(() => undefined, () => undefined);
    return delivery;
  }

  private async deliverNow(ctx: ExtensionContext, runId: string): Promise<boolean> {
    const store = this.storeForCwd(ctx.cwd);
    const record = await store.load(runId);
    const sessionId = ctx.sessionManager.getSessionId();
    // A wake group member delivered silently keeps its transcript for the group's final delivery.
    const releaseTranscript = () => {
      if (!this.heldTranscripts.get(sessionId)?.has(runId)) this.transcripts.delete(runId);
    };
    if (!record?.background || record.background.delivery.state !== "pending") {
      releaseTranscript();
      return true;
    }
    if (record.background.origin.sessionId !== sessionId) return false;
    if (!isDeliverableState(record.state)) return false;

    // The session already shows this run's own delivery when its record missed the mark, or when it went out
    // silently while its wake group waited on it; a wake group member then still owes the group's final one.
    const delivered = sessionHasBackgroundDelivery(ctx, runId);
    const group = record.background.origin.wakeGroup;
    if (group !== undefined) await this.sendGroupMember(ctx, store, record, group, delivered);
    else if (!delivered) await this.sendRun(ctx, record);
    await markDelivery(store, runId, { state: "delivered", deliveredAt: Date.now() });
    releaseTranscript();
    return true;
  }

  private async sendRun(ctx: ExtensionContext, record: WorkflowRunRecord): Promise<void> {
    const observed = this.observed(ctx, record.runId);
    const wake = wakesAgent(record) && !observed;
    const content = await this.deliveryText(ctx, record, {
      // The host already read an observed run's result, so its delivery keeps the summary.
      ...(observed ? { woken: false } : {}),
      stillRunning: wake ? this.stillRunningLines(ctx, new Set([record.runId])) : [],
    });
    this.send(ctx, content, backgroundResultDetails(record), wake, wake ? this.continuation([record]) : undefined);
    this.observedRuns.get(ctx.sessionManager.getSessionId())?.delete(record.runId);
  }

  /** The Dynamax request these runs' waking delivery continues, on the request's own pool when this process holds it. */
  private continuation(records: readonly WorkflowRunRecord[]): DynamaxContinuation | undefined {
    const continuation = dynamaxContinuation(records);
    if (continuation === undefined) return undefined;
    const newestFirst = [...records].sort((left, right) => right.createdAt - left.createdAt);
    const pool = newestFirst.map((record) => this.turnPools.get(record.runId)?.pool).find((held) => held !== undefined);
    return pool === undefined ? continuation : { ...continuation, pool };
  }

  private observed(ctx: ExtensionContext, runId: string): boolean {
    return this.observedRuns.get(ctx.sessionManager.getSessionId())?.has(runId) === true;
  }

  /**
   * A wake group member delivers silently while another member is still in flight, keeping its transcript for
   * the group's final delivery. The first member to find none in flight sends that final delivery: it carries
   * every settled member's result, its own delivery made or not, and wakes the agent once. A member it carried
   * then delivers nothing more, and a member relaunched later starts a new round. A member whose own delivery
   * the session already shows (`delivered`) sends only that final delivery, never its silent one again.
   */
  private async sendGroupMember(
    ctx: ExtensionContext,
    store: WorkflowRunStore,
    record: WorkflowRunRecord,
    group: string,
    delivered: boolean,
  ): Promise<void> {
    const sessionId = ctx.sessionManager.getSessionId();
    const carried = this.carriedGroupRunIds(ctx, group);
    if (carried.has(record.runId)) return;
    const records = await store.list();
    const members = [
      record,
      ...records.filter((candidate) =>
        candidate.runId !== record.runId
        && candidate.background?.origin.sessionId === sessionId
        && candidate.background.origin.wakeGroup === group
        && !carried.has(candidate.runId)
      ),
    ];
    const others = members.filter((member) => member !== record && this.awaitsMember(member, records)).length;
    // This member paused with an automatic resume still to start, whose run settles in its place.
    const resuming = this.awaitsMember(record, records);
    if (others > 0 || resuming) {
      if (delivered) return;
      const content = await this.deliveryText(ctx, record, { woken: false, note: wakeGroupWaitingNote(group, others, resuming) });
      const held = this.heldTranscripts.get(sessionId) ?? new Set<string>();
      held.add(record.runId);
      this.heldTranscripts.set(sessionId, held);
      this.send(ctx, content, backgroundResultDetails(record), false, undefined);
      return;
    }

    const ordered = [...members].sort((left, right) => left.createdAt - right.createdAt);
    const runIds = ordered.map((member) => member.runId);
    // Members whose results the host already read wake no one; any other member that wakes still does.
    const wake = ordered.some((member) => wakesAgent(member) && !this.observed(ctx, member.runId));
    const parts: string[] = [];
    for (const member of ordered) parts.push(await this.deliveryText(ctx, member, { woken: true }));
    const stillRunning = wake ? this.stillRunningLines(ctx, new Set(runIds)) : [];
    this.send(
      ctx,
      formatWakeGroupDelivery(group, parts, stillRunning),
      { ...backgroundResultDetails(record), wakeGroup: { name: group, runIds } },
      wake,
      wake ? this.continuation(ordered) : undefined,
    );
    const sessionCarried = this.carriedRuns.get(sessionId) ?? new Set<string>();
    const held = this.heldTranscripts.get(sessionId);
    for (const runId of runIds) {
      sessionCarried.add(runId);
      held?.delete(runId);
      this.observedRuns.get(sessionId)?.delete(runId);
      if (runId !== record.runId) this.transcripts.delete(runId);
    }
    this.carriedRuns.set(sessionId, sessionCarried);
    if (held?.size === 0) this.heldTranscripts.delete(sessionId);
  }

  /**
   * Whether a wake group still waits on this member: it is in flight, or it paused with an automatic resume
   * that has not started yet, whose run then settles in its place.
   */
  private awaitsMember(member: WorkflowRunRecord, records: readonly WorkflowRunRecord[]): boolean {
    if (this.active.has(member.runId) || member.state === "queued" || member.state === "running") return true;
    return member.state === "paused" && member.pause?.autoResume === true
      && !records.some((other) => other.options.resumeFromRunId === member.runId);
  }

  /** Runs a final delivery of this wake group already carried: sent by this process, or found in the session after a restart. */
  private carriedGroupRunIds(ctx: ExtensionContext, group: string): ReadonlySet<string> {
    const carried = new Set(this.carriedRuns.get(ctx.sessionManager.getSessionId()));
    for (const details of sessionBackgroundDeliveries(ctx)) {
      const wakeGroup = details.wakeGroup;
      if (!isRecord(wakeGroup) || wakeGroup.name !== group || !Array.isArray(wakeGroup.runIds)) continue;
      for (const runId of wakeGroup.runIds) if (typeof runId === "string") carried.add(runId);
    }
    return carried;
  }

  /** One run's delivery text: its in-process transcript, else what its record and sealed script keep. */
  private async deliveryText(ctx: ExtensionContext, record: WorkflowRunRecord, format: BackgroundDeliveryFormat): Promise<string> {
    const transcript = this.transcripts.get(record.runId);
    // After a restart only the record remains, and it keeps script error lines, never their text.
    const script = transcript === undefined && quotesOwnScript(record) ? await this.readRunScript(ctx.cwd, record) : undefined;
    return formatBackgroundDelivery(record, backgroundResultDetails(record), transcript, script, format);
  }

  private send(
    ctx: ExtensionContext,
    content: string,
    details: BackgroundWorkflowResultDetails,
    wake: boolean,
    continuation: DynamaxContinuation | undefined,
  ): void {
    // Before the message: the turn it starts must already see the request it continues. A session that is not
    // idle steers the message into the turn already running instead, which starts no turn to continue it.
    if (continuation !== undefined && ctx.isIdle()) this.continuationListener?.(ctx, continuation);
    this.pi.sendMessage(
      { customType: WORKFLOW_RESULT_CUSTOM_TYPE, content, display: true, details },
      // Delivery waits for an idle session, and pi steers a message sent while a run starts into that run.
      { triggerTurn: wake },
    );
  }
}

/** How a background run delivers beyond waking: its wake group and the Dynamax request it continues. */
export type BackgroundDeliveryOrigin = Pick<WorkflowBackgroundOrigin, "wakeGroup" | "dynamaxContinuation" | "turnBudgetRemaining">;

export function backgroundOrigin(
  ctx: Pick<ExtensionContext, "sessionManager">,
  requestedAt = Date.now(),
  wakeOnComplete = false,
  delivery: BackgroundDeliveryOrigin = {},
): WorkflowBackgroundOrigin {
  const origin = { sessionId: ctx.sessionManager.getSessionId(), requestedAt };
  return {
    ...(wakeOnComplete ? { ...origin, wakeOnComplete } : origin),
    ...(delivery.wakeGroup === undefined ? {} : { wakeGroup: delivery.wakeGroup }),
    ...(delivery.dynamaxContinuation ? { dynamaxContinuation: true } : {}),
    ...(delivery.turnBudgetRemaining === undefined ? {} : { turnBudgetRemaining: delivery.turnBudgetRemaining }),
  };
}

/**
 * What the Dynamax turn pool these runs started from has left once their own output is counted, read from their
 * records for when this process no longer holds the pool; undefined when that turn set none. Each run's
 * remainder was read as it started, so it already counts every run of the pool that settled before it, and a
 * run holds the pool's whole remainder while it runs, so none ran beside it: the smallest remainder less its
 * own run's output is what is left. Only the newest run of a resume chain counts.
 */
export function remainingTurnBudget(records: readonly WorkflowRunRecord[]): number | undefined {
  const newest = records.filter((record) => !records.some((other) => other.options.resumeFromRunId === record.runId));
  const left = newest.flatMap((record) => {
    const pool = record.background?.origin.turnBudgetRemaining;
    return pool === undefined ? [] : [pool - ((record.usage ?? record.progress.usage)?.totals.output ?? 0)];
  });
  return left.length === 0 ? undefined : Math.max(0, Math.min(...left));
}

/** The Dynamax request a waking delivery of these runs continues; undefined when none started under Dynamax. */
function dynamaxContinuation(records: readonly WorkflowRunRecord[]): DynamaxContinuation | undefined {
  const continuing = records.flatMap((record) => record.background?.origin.dynamaxContinuation === true ? [record.background.origin] : []);
  if (continuing.length === 0) return undefined;
  const requestedAt = Math.max(...continuing.map((origin) => origin.requestedAt));
  const budgetRemaining = remainingTurnBudget(records);
  return budgetRemaining === undefined ? { requestedAt } : { budgetRemaining, requestedAt };
}

/** A wake group member's note while the group waits: how many other members, and its own scheduled resume. */
function wakeGroupWaitingNote(group: string, others: number, resuming: boolean): string {
  const waiting = resuming
    ? `this run's scheduled resume${others > 0 ? ` and ${others} more ${others === 1 ? "run" : "runs"}` : ""}`
    : `${others} ${others === 1 ? "run" : "runs"}`;
  return `Wake group ${group}: ${waiting} still to settle; the last to settle delivers every member's result together.`;
}

export function backgroundResultDetails(record: WorkflowRunRecord): BackgroundWorkflowResultDetails {
  if (!isDeliverableState(record.state)) throw new Error(`Workflow run ${record.runId} has not finished or paused.`);
  const summary = retainedRunSummary(record);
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
    // Judged from the record alone, as when the run settled: no longer active, and not resumed yet.
    relaunchActions: availableWorkflowRunActions(record, { activeRunIds: new Set(), resumedAs: new Map() })
      .filter((action) => action === "resume" || action === "restart"),
  };
}

/** A settled run's one-line outcome from its record: the result's summary, or its state and message. */
export function retainedRunSummary(record: WorkflowRunRecord): string {
  if (record.state !== "completed") return truncateText(`Workflow ${record.state}: ${record.message}`, SUMMARY_LIMIT);
  if (record.result.kind === "unavailable") {
    return truncateText(`Workflow completed; retained result is unavailable: ${record.result.reason}`, SUMMARY_LIMIT);
  }
  const summary = workflowResultSummary(record.result.value);
  return summary === undefined ? "Workflow completed; its result has no summary line." : truncateText(summary, SUMMARY_LIMIT);
}

export interface BackgroundDeliveryFormat {
  /** Render the full result, as for an agent acting on it at once; by default, when the run asked to wake it. */
  readonly woken?: boolean;
  /** A line under the outcome, such as the wake group's progress on a member delivered silently. */
  readonly note?: string;
  /** `Still running in this session:` lines that close the delivery. */
  readonly stillRunning?: readonly string[];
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
  format: BackgroundDeliveryFormat = {},
): string {
  const woken = format.woken ?? record.background?.origin.wakeOnComplete === true;
  const stillRunning = format.stillRunning ?? [];
  const usage = woken && record.state === "completed" ? formatWorkflowUsageLine(record.usage, { models: true }) : undefined;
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
    ...(format.note === undefined ? [] : [format.note]),
    "",
    ...backgroundRunFileLines(record),
    ...retainedRunRecoveryLines(record),
    ...(usage === undefined ? [] : [usage]),
    ...(stillRunning.length === 0 ? [] : ["", ...stillRunning]),
  ].join("\n");
}

/** A wake group's final delivery: every member's woken delivery, oldest first, then what else still runs. */
export function formatWakeGroupDelivery(group: string, members: readonly string[], stillRunning: readonly string[] = []): string {
  return [
    `# Background wake group: ${group}`,
    "",
    `All ${members.length} ${members.length === 1 ? "run" : "runs"} in this wake group have settled; each one's delivery follows.`,
    ...members.flatMap((member) => ["", member]),
    ...(stillRunning.length === 0 ? [] : ["", ...stillRunning]),
  ].join("\n");
}

/**
 * The exact call that resumes a run that failed, paused or lost coverage, from its record. A run the user
 * stopped gets none, nor one still in flight or whose automatic resume is already scheduled.
 */
export function retainedRunRecoveryLines(record: WorkflowRunRecord): string[] {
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
      argumentsSealed: retainsSealedArgs(record),
      chainedFrom: record.chainedFrom,
    },
    record.health?.counts,
    recoveryPause(record),
    record.health?.warnings,
  );
}

/**
 * When the call can be made: a paused run's next eligible time, or the reset of the usage window that stopped a
 * synchronous run, as its own result said.
 */
function recoveryPause(record: WorkflowRunRecord): { readonly nextEligibleAt: number } | undefined {
  if (record.state === "paused") return record.pause;
  const resetAt = record.health?.usageLimit?.resetAt;
  return resetAt === undefined ? undefined : { nextEligibleAt: resetAt };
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
  if (!isInlineWorkflowRun(record) || fingerprint === undefined || record.scriptFile === undefined || record.scriptSeal === undefined) return undefined;
  try {
    const sealed = { runId: record.runId, sourceFingerprint: fingerprint, argsDigest: record.argsDigest };
    if (!(await verifyWorkflowRunScriptSeal(sealed, record.scriptSeal))) return undefined;
    const source = await readWorkflowRunScript(cwd, record.runId);
    return inlineScriptFingerprint(source) === fingerprint ? source : undefined;
  } catch {
    return undefined;
  }
}

function wokenDeliveryBody(record: WorkflowRunRecord, summary: string): string {
  if (record.state !== "completed") return `Workflow ${record.state}: ${record.message}`;
  return record.result.kind === "value" ? formatResultForContext(record.result.value, record.runId) : summary;
}

/** The retained record, script and journal, relative to the workflow cwd like the synchronous result's lines. */
function backgroundRunFileLines(record: WorkflowRunRecord): string[] {
  return formatWorkflowRunFileLines(record.runId, record.scriptFile !== undefined);
}

/** The details of every background delivery already in the session. */
function* sessionBackgroundDeliveries(ctx: ExtensionContext): Generator<Record<string, unknown>> {
  for (const entry of ctx.sessionManager.getEntries()) {
    const details = workflowResultMessageDetails(entry);
    if (details?.background === true) yield details;
  }
}

function sessionHasBackgroundDelivery(ctx: ExtensionContext, runId: string): boolean {
  for (const details of sessionBackgroundDeliveries(ctx)) {
    if (details.runId === runId) return true;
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
