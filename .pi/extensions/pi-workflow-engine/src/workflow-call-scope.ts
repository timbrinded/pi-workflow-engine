import { abortReason, linkAbortSignal, WorkflowAbortError } from "./cancellation.ts";
import { RUNAWAY_LOOP_LIMIT, type RunawayWatch, type WatchedCall, type WatchedCallKind } from "./runaway-watch.ts";
import { withScriptFrames } from "./script-error-location.ts";
import { markDelivered, runOutsideScript } from "./script-rejections.ts";

/**
 * How long a workflow that finished waits for the calls it left running to stop once they are aborted, and a stopped
 * one for its script to end.
 */
export const ORPHAN_DRAIN_TIMEOUT_MS = 2_000;

/**
 * How many more calls a stopped script may make, each of which rejects, before it counts as swallowing the stop: enough
 * for a loop that catches per item to get through a long list and reach its `finally`.
 */
const CALLS_AFTER_STOP = RUNAWAY_LOOP_LIMIT;

/** How long it may go on making them once its run ended without it: a loop that waits between calls would take hours. */
const CALLS_AFTER_END_MS = 60_000;

/**
 * Abort reason for a call still running when its workflow's script returned or threw: nothing reads its result
 * any more, so it stops. It aborts only the scope's own calls, so a completed run stays completed.
 */
export class WorkflowOrphanedCallError extends WorkflowAbortError {
  constructor() {
    super("The workflow finished while this call was still running, so it was stopped.");
    this.name = "WorkflowOrphanedCallError";
  }
}

/** One `api.workflow()` call: the scope that made it, and its own script's scope once that script starts. */
export interface SubWorkflowCall {
  readonly parent: WorkflowCallScope;
  child?: WorkflowCallScope;
}

export interface WorkflowCallScopeOptions {
  /** What stops the scope's calls: the run's signal, or a sub-workflow's own. */
  readonly signal: AbortSignal | undefined;
  /** The whole run's own signal, which a sub-workflow's `signal` does not replace. */
  readonly runSignal?: AbortSignal;
  /** The call a sub-workflow's scope runs for; none for the top-level script. */
  readonly subWorkflow?: SubWorkflowCall;
  readonly watch: RunawayWatch;
  /** The script is looping on `calls` calls in a row that started no agent; called under the script's own call. */
  readonly onRunaway: (calls: number) => void;
}

/**
 * Everything one workflow scope's script starts through its API, and the only place that decides when, and whether,
 * the script sees it settle:
 *
 * - Once the script settled while its run goes on, nothing it left running settles for it, and no new call does: its
 *   result is captured, and code it left behind must not change it.
 * - Once nothing reads its result any more ({@link stopped}), its calls reject so that it can clean up and end. One
 *   that swallows the stop and keeps calling is parked after {@link CALLS_AFTER_STOP}, or {@link CALLS_AFTER_END_MS}
 *   after its run ended: its next call never settles.
 * - A failure, or a call that started no agent, reaches the script only after a turn of the event loop. A script that
 *   retries one in a loop would otherwise never let a timer, I/O or a stop run.
 * - A script looping on calls that start no agent is stopped ({@link RunawayWatch}).
 *
 * The calls run under the scope's own signal, so the ones a script leaves running when it returns (a missing await,
 * e.g. `forEach(async ...)`) can be stopped without stopping the run or, for a sub-workflow, its parent.
 */
export class WorkflowCallScope {
  private readonly controller = new AbortController();
  private readonly running = new Map<Promise<unknown>, SubWorkflowCall | undefined>();
  private readonly unlink: () => void;
  /** The script settled while its run went on. */
  private closed = false;
  private callsAfterStop = 0;
  /** When {@link close} stopped waiting for the script. */
  private endedAt = Infinity;
  private notifyParked = (): void => {};
  /** Resolves once the script, or a sub-workflow's it may be waiting for, was parked, so it never settles. */
  private readonly parked = new Promise<void>((resolve) => {
    this.notifyParked = resolve;
  });

  constructor(private readonly options: WorkflowCallScopeOptions) {
    this.unlink = linkAbortSignal(options.signal, this.controller);
    if (options.subWorkflow) options.subWorkflow.child = this;
  }

  /**
   * Whether nothing reads the script's result any more: the whole run stopped, or the script that called this one
   * settled or stopped. A sub-workflow whose own signal aborted while the run carries on is not stopped: its parent
   * still waits for it, so it must never be parked.
   */
  private get stopped(): boolean {
    const parent = this.options.subWorkflow?.parent;
    return this.options.runSignal?.aborted === true || (parent !== undefined && (parent.closed || parent.stopped));
  }

  /** When this script, or one waiting for it, was given up on; a sub-workflow whose script never ends is not closed. */
  private get abandonedAt(): number {
    return Math.min(this.endedAt, this.options.subWorkflow?.parent.abandonedAt ?? Infinity);
  }

  /** What the scope's calls run under: its `signal`, and the scope's own once it closes. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Start an `agent()` or `classify()` call. */
  call<T>(start: () => Promise<T>, kind: "agent" | "classifier" = "agent"): Promise<T> {
    const watched = this.open(kind);
    return watched === undefined ? never() : this.track(this.begin(() => runOutsideScript(start)), watched);
  }

  /** Start a `workflow()` call, whose script's scope attaches itself to the call it is given. */
  subWorkflow<T>(start: (call: SubWorkflowCall) => Promise<T>): Promise<T> {
    const watched = this.open("group");
    if (watched === undefined) return never();
    const call: SubWorkflowCall = { parent: this };
    return this.track(watched.runSlot(() => this.begin(() => start(call))), watched, call);
  }

  /** Start a `parallel()` or `pipeline()` call, which runs each of its slots through `runSlot`. */
  fanOut<T>(start: (runSlot: WatchedCall["runSlot"]) => Promise<T>): Promise<T> {
    const watched = this.open("group");
    return watched === undefined ? never() : this.forScript(this.begin(() => start((slot) => watched.runSlot(slot))), watched);
  }

  /**
   * End the scope: its script settled, or its run stopped. Wait up to `drainMs` for the calls still running to stop
   * (so their usage is recorded and their worktrees removed before the run finalizes), and return how many there
   * were. A stopped run passes its `script`, which gets that long to end too, so what its `catch` and `finally`
   * blocks do is part of the run; one that was parked is not waited for.
   */
  async close({ drainMs = ORPHAN_DRAIN_TIMEOUT_MS, script }: { drainMs?: number; script?: Promise<unknown> } = {}): Promise<number> {
    if (!this.stopped) this.closed = true;
    const orphaned = this.running.size;
    const ending = this.unsettled();
    if (this.stopped && script !== undefined) ending.push(Promise.race([script, this.parked]));
    try {
      if (ending.length === 0) return 0;
      this.controller.abort(new WorkflowOrphanedCallError());
      await settledWithin(ending, drainMs);
      return orphaned;
    } finally {
      this.endedAt = performance.now();
      this.unlink();
    }
  }

  /**
   * Watch a call the script makes now, or nothing when it must never settle. A runaway loop is stopped here, on the
   * call after its last one, so the error's stack holds the script line that made it.
   */
  private open(kind: WatchedCallKind): WatchedCall | undefined {
    if (this.closed) return undefined;
    if (!this.stopped) {
      const looped = this.options.watch.looping();
      if (looped !== undefined) this.options.onRunaway(looped);
    }
    if (this.stopped && this.swallowsStop()) {
      this.park();
      return undefined;
    }
    return this.options.watch.open(kind);
  }

  /** Whether a stopped script making another call is no longer cleaning up. */
  private swallowsStop(): boolean {
    return ++this.callsAfterStop > CALLS_AFTER_STOP || performance.now() - this.abandonedAt > CALLS_AFTER_END_MS;
  }

  private park(): void {
    this.notifyParked();
    this.options.subWorkflow?.parent.park();
  }

  /** Start a call, or reject it when the script is stopped. One that throws as it starts rejects like any other. */
  private async begin<T>(start: () => Promise<T>): Promise<T> {
    if (this.stopped) throw abortReason(this.signal);
    return await withScriptFrames(start);
  }

  private track<T>(call: Promise<T>, watched: WatchedCall, subWorkflow?: SubWorkflowCall): Promise<T> {
    this.running.set(call, subWorkflow);
    return this.forScript(call, watched);
  }

  /**
   * The promise the script gets. One the script never awaited must not reject unhandled, so it gets a no-op catch, and
   * only as it is about to reject: a promise with a second reaction loses the async stack through it on Node, which
   * is how a failure further down is located in the script.
   */
  private forScript<T>(call: Promise<T>, watched: WatchedCall): Promise<T> {
    const forScript: Promise<T> = this.deliver(call, watched, () => void forScript.catch(() => undefined));
    return forScript;
  }

  /** An async function, not a `then` bridge, for the same async stack. */
  private async deliver<T>(call: Promise<T>, watched: WatchedCall, onReject: () => void): Promise<T> {
    let value: T;
    try {
      value = await call;
    } catch (error) {
      this.running.delete(call);
      watched.settle(false);
      await nextTurn();
      if (this.closed) return await never();
      markDelivered(error);
      onReject();
      throw error;
    }
    this.running.delete(call);
    if (watched.settle(true)) await nextTurn();
    if (this.closed) return await never();
    return value;
  }

  /** The calls still stopping. A sub-workflow whose script was parked never settles, but its own calls do. */
  private unsettled(): Promise<unknown>[] {
    return [...this.running].flatMap(([call, subWorkflow]) => {
      const child = subWorkflow?.child;
      return child === undefined ? [call] : [Promise.race([call, child.parked]), ...child.unsettled()];
    });
  }
}

/** A promise that never settles; once nothing references it, it and whatever awaits it are collected. */
function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

/** Let timers, I/O and a pending stop run. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settledWithin(calls: readonly Promise<unknown>[], timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(calls),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
