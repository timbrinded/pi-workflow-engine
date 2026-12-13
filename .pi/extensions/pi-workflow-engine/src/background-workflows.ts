import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowAbortError, WorkflowPauseError } from "./cancellation.ts";
import { createSharedBudgetPool } from "./budget.ts";
import { formatTurnBudgetLine, type DynamaxTurnBudget } from "./dynamax.ts";
import { isRecord } from "./guards.ts";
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
import { readSealedWorkflowRunArgs, type KeptWorkflowRunArgs } from "./workflow-run-args.ts";
import {
  availableWorkflowRunActions,
  isInlineWorkflowRun,
  retainsSealedArgs,
  supersedingRuns,
  type WorkflowRunLifecycleAction,
} from "./workflow-run-history.ts";
import { WORKFLOW_RESULT_CUSTOM_TYPE, workflowResultMessageDetails } from "./session-workflow-runs.ts";
import {
  ProjectWorkflowRunStore,
  readSealedWorkflowRunScript,
  type SealedWorkflowRunScript,
  type WorkflowRunStore,
} from "./workflow-run-store.ts";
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
  /** The Dynamax turn pool the run draws on; its waking delivery continues on this pool. */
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

/** The Dynamax request a waking delivery continues, with its turn's output-token pool. */
export interface DynamaxContinuation {
  /**
   * The request's pool, which the woken turn draws on: the live one while this process holds it, else one rebuilt
   * from its runs' records. Absent when the request's turn set no pool.
   */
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
  /**
   * Turn pools by id, with the session they belong to, until it shuts down: the live pool a run this process
   * started drew on, or one rebuilt from its runs' records, so every later run and woken turn of that request
   * draws on one account.
   */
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
    if (input.turnPool) this.turnPools.set(input.turnPool.id, { sessionId, pool: input.turnPool });

    await started.promise;
    const record = await this.storeForCwd(input.ctx.cwd).load(input.runId);
    if (record?.state !== "running" || !record.background || record.background.origin.sessionId !== sessionId) {
      controller.abort(new WorkflowAbortError("Background workflow could not persist its origin metadata."));
      throw new Error(`Background workflow ${input.runId} did not create a durable run record.`);
    }

    accepted = true;
    scheduleDelivery();
  }

  /** Whether the background run executes in this process, from its start, before its record exists, until it settles. */
  isActive(runId: string): boolean {
    return this.active.has(runId);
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

  /**
   * The turn pool a run drew on, so a resume or woken turn continuing its request draws on the same account: the
   * live pool while this session holds it, else one rebuilt once from the project's records and kept for the
   * session (see {@link restoreTurnPool}). Undefined when the run drew on none.
   */
  async turnPoolFor(ctx: ExtensionContext, record: WorkflowRunRecord): Promise<DynamaxTurnBudget | undefined> {
    const ref = record.turnPool;
    if (ref === undefined) return undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const held = this.turnPools.get(ref.id);
    if (held?.sessionId === sessionId) return held.pool;
    const pool = restoreTurnPool(ref, await this.storeForCwd(ctx.cwd).list());
    // Another lookup may have rebuilt it meanwhile; the first one kept wins, so all of them share one account.
    const kept = this.turnPools.get(ref.id);
    if (kept?.sessionId === sessionId) return kept.pool;
    this.turnPools.set(ref.id, { sessionId, pool });
    return pool;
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
    for (const [poolId, held] of this.turnPools) if (held.sessionId === sessionId) this.turnPools.delete(poolId);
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
    else if (!delivered) await this.sendRun(ctx, store, record);
    await markDelivery(store, runId, { state: "delivered", deliveredAt: Date.now() });
    releaseTranscript();
    return true;
  }

  private async sendRun(ctx: ExtensionContext, store: WorkflowRunStore, record: WorkflowRunRecord): Promise<void> {
    const observed = this.observed(ctx, record.runId);
    // A run already resumed wakes no one: its resume returned to the host, or delivers on its own.
    const resumedAs = supersedingRuns(await store.list()).get(record.runId);
    const wake = wakesAgent(record) && !observed && resumedAs === undefined;
    const content = await this.deliveryText(ctx, record, {
      // The host already read an observed run's outcome, and a resumed run's lives on in its resume, so either
      // delivery keeps the summary.
      ...(observed || resumedAs !== undefined ? { woken: false } : {}),
      ...(resumedAs === undefined ? {} : { resumedAs }),
      stillRunning: wake ? this.stillRunningLines(ctx, new Set([record.runId])) : [],
    });
    this.send(ctx, content, backgroundResultDetails(record, resumedAs), wake, wake ? await this.continuation(ctx, [record]) : undefined);
    this.observedRuns.get(ctx.sessionManager.getSessionId())?.delete(record.runId);
  }

  /**
   * The Dynamax request these runs' waking delivery continues, made at the newest continuing run's request time,
   * on the newest continuing run's turn pool; undefined when none started under Dynamax.
   */
  private async continuation(ctx: ExtensionContext, records: readonly WorkflowRunRecord[]): Promise<DynamaxContinuation | undefined> {
    const continuing = records.flatMap((record) =>
      record.background?.origin.dynamaxContinuation === true ? [{ record, origin: record.background.origin }] : []
    );
    if (continuing.length === 0) return undefined;
    const requestedAt = Math.max(...continuing.map(({ origin }) => origin.requestedAt));
    const pooled = continuing
      .map(({ record }) => record)
      .filter((record) => record.turnPool !== undefined)
      .sort((left, right) => right.createdAt - left.createdAt)[0];
    const pool = pooled === undefined ? undefined : await this.turnPoolFor(ctx, pooled);
    return pool === undefined ? { requestedAt } : { pool, requestedAt };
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
    const resumedAs = supersedingRuns(records);
    if (others > 0 || resuming) {
      if (delivered) return;
      // Only a headline: the group's final delivery carries this member's full result and next steps.
      const note = wakeGroupWaitingNote(group, record.runId, others, resuming);
      const content = await this.deliveryText(ctx, record, { woken: false, compact: true, note });
      const held = this.heldTranscripts.get(sessionId) ?? new Set<string>();
      held.add(record.runId);
      this.heldTranscripts.set(sessionId, held);
      this.send(ctx, content, backgroundResultDetails(record, resumedAs.get(record.runId)), false, undefined);
      return;
    }

    const ordered = [...members].sort((left, right) => left.createdAt - right.createdAt);
    const runIds = ordered.map((member) => member.runId);
    // Members whose outcomes the host already read, or that it already resumed, wake no one; any other member
    // that wakes still does.
    const wake = ordered.some((member) => wakesAgent(member) && !this.observed(ctx, member.runId) && !resumedAs.has(member.runId));
    const parts: string[] = [];
    for (const member of ordered) {
      const memberResumedAs = resumedAs.get(member.runId);
      parts.push(await this.deliveryText(ctx, member, { woken: true, ...(memberResumedAs === undefined ? {} : { resumedAs: memberResumedAs }) }));
    }
    const stillRunning = wake ? this.stillRunningLines(ctx, new Set(runIds)) : [];
    this.send(
      ctx,
      formatWakeGroupDelivery(group, parts, stillRunning),
      { ...backgroundResultDetails(record, resumedAs.get(record.runId)), wakeGroup: { name: group, runIds } },
      wake,
      wake ? await this.continuation(ctx, ordered) : undefined,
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
    const script = transcript === undefined ? await readQuotableRunScript(ctx.cwd, record, this.readRunScript) : undefined;
    // The resume call leaves out args only when they verify, as the workflow tool verifies them.
    const recovers = format.resumedAs === undefined && format.compact !== true && offersRetainedRunRecovery(record);
    const keptArgs = recovers ? await readSealedWorkflowRunArgs(ctx.cwd, record) : undefined;
    return formatBackgroundDelivery(record, backgroundResultDetails(record, format.resumedAs), transcript, script, {
      ...format,
      ...(keptArgs === undefined ? {} : { keptArgs }),
    });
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
    const armed = continuation !== undefined && ctx.isIdle();
    if (armed) this.continuationListener?.(ctx, continuation);
    // The woken turn continues on the request's pool, so its delivery names what is left, as a tool result does.
    const text = armed && continuation.pool !== undefined ? `${content}\n${formatTurnBudgetLine(continuation.pool)}` : content;
    this.pi.sendMessage(
      { customType: WORKFLOW_RESULT_CUSTOM_TYPE, content: text, display: true, details },
      // Delivery waits for an idle session, and pi steers a message sent while a run starts into that run.
      { triggerTurn: wake },
    );
  }
}

/** How a background run delivers beyond waking: its wake group and the Dynamax request it continues. */
export type BackgroundDeliveryOrigin = Pick<WorkflowBackgroundOrigin, "wakeGroup" | "dynamaxContinuation">;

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
  };
}

/**
 * What a turn pool's runs spent, by their records: the sum of every run that drew on it, each counted by its own
 * output. Runs of one pool may have run at the same time, so no run's view of the pool says what the others
 * spent; each record's own spend does, whatever overlapped. A resume is a run of its own, whose replayed calls
 * spent nothing.
 */
export function turnPoolSpent(poolId: string, records: readonly WorkflowRunRecord[]): number {
  let spent = 0;
  for (const record of records) {
    if (record.turnPool?.id !== poolId) continue;
    spent += Math.max(record.usage?.totals.output ?? 0, record.progress.usage?.totals.output ?? 0);
  }
  return spent;
}

/**
 * The turn pool `ref` names, rebuilt from the project's records for a process that no longer holds it: the same
 * id and total, having spent what its runs' records say ({@link turnPoolSpent}). Runs that draw on it keep the
 * id, so a later rebuild counts them too.
 */
export function restoreTurnPool(ref: NonNullable<WorkflowRunRecord["turnPool"]>, records: readonly WorkflowRunRecord[]): DynamaxTurnBudget {
  return createSharedBudgetPool(ref.total, { id: ref.id, spent: turnPoolSpent(ref.id, records) });
}

/**
 * A wake group member's note while the group waits: how many other members, its own scheduled resume, and where
 * its full result and next steps are.
 */
function wakeGroupWaitingNote(group: string, runId: string, others: number, resuming: boolean): string {
  const waiting = resuming
    ? `this run's scheduled resume${others > 0 ? ` and ${others} more ${others === 1 ? "run" : "runs"}` : ""}`
    : `${others} ${others === 1 ? "run" : "runs"}`;
  return [
    `Wake group ${group}: ${waiting} still to settle; the last to settle delivers every member's result together,`,
    `with this run's full Health block and next steps (workflow_runs status ${runId} shows them now).`,
  ].join(" ");
}

/** `resumedAs` names the run that already resumed this one, which then offers no second resume. */
export function backgroundResultDetails(record: WorkflowRunRecord, resumedAs?: string): BackgroundWorkflowResultDetails {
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
    // Judged as when the run settled: no longer active, and resumed only if `resumedAs` says so.
    relaunchActions: availableWorkflowRunActions(record, {
      activeRunIds: new Set(),
      resumedAs: new Map(resumedAs === undefined ? [] : [[record.runId, resumedAs]]),
    })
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
  /** The run that already resumed this one (see {@link supersedingRuns}), named in place of a resume call. */
  readonly resumedAs?: string;
  /** The run's args as {@link readSealedWorkflowRunArgs} read them; without them the resume call asks for them again. */
  readonly keptArgs?: KeptWorkflowRunArgs;
  /**
   * Only the run's headline: its state, Health line, summary, note and record, for a wake group member whose
   * group's final delivery carries the rest, so the host does not read the same block twice.
   */
  readonly compact?: boolean;
}

/**
 * The host model only sees this text, never `details`. A woken agent acts on it at once, so it gets the
 * result as the synchronous tool path renders it; a silent delivery keeps the summary. Both open with the
 * run's Health block and name the run's files; a later turn reads the retained result with `workflow_runs status`.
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
  const excerpts = recordScriptExcerpts(record, script);
  // In process, the run's own Health block; after a restart, what its record kept.
  const health = transcript?.health ?? formatRunHealth(record.progress, record.health, { audience: "record", quote: excerpts.quote });
  const excerpt = record.state === "failed" ? transcript?.excerpt ?? excerpts.failure : undefined;
  const heading = [
    `## Background workflow: ${details.name}`,
    "",
    // A resume, including an automatic one, has a new run id; name the run the agent started.
    details.resumedFromRunId ? `Run ID: ${details.runId} (resumed from ${details.resumedFromRunId})` : `Run ID: ${details.runId}`,
    `State: ${details.status}`,
    "",
  ];
  if (format.compact === true) {
    return [
      ...heading,
      ...health.slice(0, 1),
      details.summary,
      ...(format.note === undefined ? [] : [format.note]),
      "",
      ...backgroundRunFileLines(record).slice(0, 1),
    ].join("\n");
  }
  return [
    ...heading,
    ...health,
    "",
    woken ? wokenDeliveryBody(record, details.summary) : details.summary,
    ...(excerpt === undefined ? [] : [excerpt]),
    ...(format.note === undefined ? [] : [format.note]),
    "",
    ...backgroundRunFileLines(record),
    ...(format.resumedAs === undefined ? retainedRunRecoveryLines(record, format.keptArgs) : [`Resumed as: ${format.resumedAs}; check that run instead.`]),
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
 * Whether a retained run gets a recovery call: one that failed, paused or lost coverage. A run the user stopped
 * gets none, nor one still in flight or whose automatic resume is already scheduled.
 */
export function offersRetainedRunRecovery(record: WorkflowRunRecord): boolean {
  if (record.state === "stopped" || record.state === "queued" || record.state === "running") return false;
  if (record.state === "paused" && record.pause?.autoResume === true) return false;
  if (record.state === "completed" && !isRunHealthDegraded(record.progress, record.health)) return false;
  // A workflow whose source is unverifiable replays nothing, and an internal one no name resolves to.
  return record.workflow.sourceKind !== "unverifiable";
}

/** Args a recovery call has not verified: it never promises their reuse. */
const UNVERIFIED_ARGS: KeptWorkflowRunArgs = { kind: "unverified", reason: "they were not verified" };

/**
 * The exact call that resumes a run {@link offersRetainedRunRecovery} offers one for, from its record. It leaves
 * out args only when `keptArgs`, the run's args as {@link readSealedWorkflowRunArgs} read them, verified: the
 * record's own claim to have sealed them may be a repository's.
 */
export function retainedRunRecoveryLines(record: WorkflowRunRecord, keptArgs: KeptWorkflowRunArgs = UNVERIFIED_ARGS): string[] {
  if (!offersRetainedRunRecovery(record)) return [];
  return formatRecoveryHint(
    {
      runId: record.runId,
      name: record.workflow.name,
      inline: isInlineWorkflowRun(record),
      scriptPersisted: record.scriptFile !== undefined,
      argumentsPresent: record.options.argumentsPresent,
      argumentsSealed: keptArgs.kind === "sealed",
      ...(keptArgs.kind === "unverified" && retainsSealedArgs(record) ? { argumentsUnverified: keptArgs.reason } : {}),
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
  if (!persistsInlineScript(record)) return undefined;
  const read = await readSealedScriptOrUnsealed(cwd, record);
  return read.kind === "sealed" ? read.source : undefined;
}

/**
 * How this pi install stands to the persisted script an inline run's recovery call would run: `sealed` when it
 * sealed the run and the file still matches, `edited` when it sealed the run and the file changed since (as
 * fixing a script error does), `foreign` when no seal of this install covers the run, so the record and script
 * may have come with the repository. Undefined for a run that persisted no inline script.
 */
export async function runScriptProvenance(cwd: string, record: WorkflowRunRecord): Promise<RunScriptProvenance | undefined> {
  if (!persistsInlineScript(record)) return undefined;
  const { kind } = await readSealedScriptOrUnsealed(cwd, record);
  return kind === "unsealed" ? "foreign" : kind === "sealed" ? "sealed" : "edited";
}

export type RunScriptProvenance = "sealed" | "edited" | "foreign";

function persistsInlineScript(record: WorkflowRunRecord): boolean {
  return isInlineWorkflowRun(record) && record.scriptFile !== undefined;
}

/** {@link readSealedWorkflowRunScript}, reading a seal that cannot be checked, such as under a malformed key, as none. */
async function readSealedScriptOrUnsealed(cwd: string, record: WorkflowRunRecord): Promise<SealedWorkflowRunScript> {
  try {
    return await readSealedWorkflowRunScript(cwd, record);
  } catch {
    return { kind: "unsealed" };
  }
}

/** What a record's script line numbers quote: the run's own script lines, and a failed run's fatal line. */
export interface RecordScriptExcerpts {
  readonly quote?: ScriptLineQuoter;
  /** A failed run's `at script line N: <text>`, or `at script line N` when its script cannot be quoted. */
  readonly failure?: string;
}

/**
 * Quotes for a record's script line numbers from `script`, the run's sealed script (see {@link
 * readQuotableRunScript}); without it, a failed run's fatal line still reads `at script line N`.
 */
export function recordScriptExcerpts(record: WorkflowRunRecord, script: string | undefined): RecordScriptExcerpts {
  const quote: ScriptLineQuoter | undefined = script === undefined
    ? undefined
    : (location, name) => formatScriptLineExcerpt(script, location, name);
  const line = record.state === "failed" ? record.health?.failureLine : undefined;
  const failure = line === undefined ? undefined : (quote === undefined ? undefined : quoteLine(quote, line)) ?? `at script line ${line}`;
  return { ...(quote === undefined ? {} : { quote }), ...(failure === undefined ? {} : { failure }) };
}

/**
 * The run's sealed script, read only when its record names a line of the run's own script to quote; the record
 * keeps those line numbers, never their text.
 */
export async function readQuotableRunScript(
  cwd: string,
  record: WorkflowRunRecord,
  read: (cwd: string, record: WorkflowRunRecord) => Promise<string | undefined> = readSealedRunScript,
): Promise<string | undefined> {
  return quotesOwnScript(record) ? await read(cwd, record) : undefined;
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
