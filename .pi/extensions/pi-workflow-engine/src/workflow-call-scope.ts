import { linkAbortSignal, WorkflowAbortError } from "./cancellation.ts";
import type { RunawayWatch, WatchedCall, WatchedCallKind } from "./runaway-watch.ts";

/** How long a workflow that finished waits for the calls it left running to stop once they are aborted. */
export const ORPHAN_DRAIN_TIMEOUT_MS = 2_000;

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
 * - Once the scope is {@link parked}, nothing settles for the script, whatever it built on the promise.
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
  private closed = false;

  constructor(private readonly options: WorkflowCallScopeOptions) {
    this.unlink = linkAbortSignal(options.signal, this.controller);
    if (options.subWorkflow) options.subWorkflow.child = this;
  }

  /**
   * Whether nothing settles for the script any more, so it stops where it is: it settled, the whole run stopped, or
   * the script that called it did. Its result is already discarded, and a rejection it no longer awaits would end the
   * pi process as unhandled. A sub-workflow whose own scope aborted while the run carries on is not parked: its
   * script still sees its calls reject, so it can end.
   */
  get parked(): boolean {
    return this.closed || this.options.runSignal?.aborted === true || this.options.subWorkflow?.parent.parked === true;
  }

  /** What the scope's calls run under: its `signal`, and the scope's own once it closes. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Start an `agent()` or `classify()` call. */
  call<T>(start: () => Promise<T>): Promise<T> {
    const watched = this.open("agent");
    return watched === undefined ? never() : this.track(invoke(start), watched);
  }

  /** Start a `workflow()` call, whose script's scope attaches itself to the call it is given. */
  subWorkflow<T>(start: (call: SubWorkflowCall) => Promise<T>): Promise<T> {
    const watched = this.open("group");
    if (watched === undefined) return never();
    const call: SubWorkflowCall = { parent: this };
    return this.track(watched.runSlot(() => invoke(() => start(call))), watched, call);
  }

  /** Start a `parallel()` or `pipeline()` call, which runs each of its slots through `runSlot`. */
  fanOut<T>(start: (runSlot: WatchedCall["runSlot"]) => Promise<T>): Promise<T> {
    const watched = this.open("group");
    return watched === undefined ? never() : this.forScript(invoke(() => start((slot) => watched.runSlot(slot))), watched);
  }

  /**
   * Close the scope once its script settled: abort the calls still running, wait up to `drainMs` for them to stop
   * (so their usage is recorded and their worktrees removed before the run finalizes), and return how many there were.
   */
  async close(drainMs = ORPHAN_DRAIN_TIMEOUT_MS): Promise<number> {
    this.closed = true;
    const orphaned = this.running.size;
    try {
      if (orphaned === 0) return 0;
      this.controller.abort(new WorkflowOrphanedCallError());
      await settledWithin(this.unsettled(), drainMs);
      return orphaned;
    } finally {
      this.unlink();
    }
  }

  /**
   * Watch a call the script makes now, or nothing when the scope is parked. A runaway loop is stopped here, on the
   * call after its last one, so the error's stack holds the script line that made it.
   */
  private open(kind: WatchedCallKind): WatchedCall | undefined {
    if (this.parked) return undefined;
    const looped = this.options.watch.looping();
    if (looped !== undefined) this.options.onRunaway(looped);
    return this.parked ? undefined : this.options.watch.open(kind);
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
      if (this.parked) return await never();
      onReject();
      throw error;
    }
    this.running.delete(call);
    if (watched.settle(true)) await nextTurn();
    if (this.parked) return await never();
    return value;
  }

  /** The calls still stopping. A parked sub-workflow's script never settles, so its own calls stand in for its call. */
  private unsettled(): Promise<unknown>[] {
    return [...this.running].flatMap(([call, subWorkflow]) => subWorkflow?.child ? subWorkflow.child.unsettled() : [call]);
  }
}

/** Start a call so that one that throws as it starts rejects like any other. */
async function invoke<T>(start: () => Promise<T>): Promise<T> {
  return await start();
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
