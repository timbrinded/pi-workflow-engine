import { linkAbortSignal, WorkflowAbortError } from "./cancellation.ts";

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

/**
 * The `agent()`, `classify()` and `workflow()` calls one workflow scope starts, run under the scope's own signal,
 * so the calls a script leaves running when it returns (a missing await, e.g. `forEach(async ...)`) can be stopped
 * without stopping the run or, for a sub-workflow, its parent.
 */
export class WorkflowCallScope {
  private readonly controller = new AbortController();
  private readonly running = new Set<Promise<unknown>>();
  private readonly unlink: () => void;
  private closed = false;

  /**
   * `runSignal` is the whole run's own signal, which a sub-workflow's `parent` signal does not replace: once it
   * aborts the run is over, so a new call never settles. A sub-workflow whose own scope aborted while the run carries
   * on still gets its calls' rejections, so its script can end.
   */
  constructor(
    parent: AbortSignal | undefined,
    private readonly runSignal?: AbortSignal,
  ) {
    this.unlink = linkAbortSignal(parent, this.controller);
  }

  /** Whether a call or fan-out started now never settles: the script settled, or the whole run stopped. */
  get parked(): boolean {
    return this.closed || this.runSignal?.aborted === true;
  }

  /** What the scope's calls run under: the parent's signal, and the scope's own once it closes. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * Start a call in this scope. The promise the script gets settles as the call does while the scope is open, and
   * never once it has closed: the script is done, so a continuation it abandoned neither runs on with a stopped
   * call's error nor rejects unhandled, which ends a Bun process. A no-op catch on that promise keeps a call the
   * script never awaited from rejecting unhandled; an await still sees its failure. A call started once the whole run
   * stopped never settles either: rejecting it at once would let a script that swallows errors spin on new calls
   * without ever yielding, while the stopped run has already discarded whatever it would return.
   */
  track<T>(start: () => Promise<T>): Promise<T> {
    // An abandoned continuation calling again after the script finished or its run stopped: nothing would read the result.
    if (this.parked) return never();
    const call = start();
    this.running.add(call);
    const forScript = this.deliver(call);
    forScript.catch(() => undefined);
    return forScript;
  }

  /**
   * Close the scope once its script settled: abort the calls still running, wait up to `drainMs` for them to stop
   * (so their usage is recorded and their worktrees removed before the run finalizes), and return how many there were.
   */
  async close(drainMs = ORPHAN_DRAIN_TIMEOUT_MS): Promise<number> {
    this.closed = true;
    const orphaned = [...this.running];
    try {
      if (orphaned.length === 0) return 0;
      this.controller.abort(new WorkflowOrphanedCallError());
      await settledWithin(orphaned, drainMs);
      return orphaned.length;
    } finally {
      this.unlink();
    }
  }

  /**
   * An async function, not a `then` bridge, so an error's async stack still runs through the script line that
   * awaited the call, which is how a failure is located in the script.
   */
  private async deliver<T>(call: Promise<T>): Promise<T> {
    let value: T;
    try {
      value = await call;
    } catch (error) {
      this.running.delete(call);
      if (this.closed) return await never();
      throw error;
    }
    this.running.delete(call);
    if (this.closed) return await never();
    return value;
  }
}

/** A promise that never settles; once nothing references it, it and whatever awaits it are collected. */
function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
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
