export class WorkflowAbortError extends Error {
  constructor(message = "Workflow aborted") {
    super(message);
    this.name = "WorkflowAbortError";
  }
}

/** Abort reason used when a durable run can be resumed after its host session shuts down. */
export class WorkflowPauseError extends WorkflowAbortError {
  constructor(message = "Workflow paused because its host session shut down") {
    super(message);
    this.name = "WorkflowPauseError";
  }
}

/**
 * Abort reason for one agent the user skipped from the inspector. It deliberately does not extend
 * WorkflowAbortError: the run carries on, so `parallel()`/`pipeline()` turn the skipped branch into a
 * `null` slot while a direct `await agent()` sees this error.
 */
export class WorkflowAgentSkippedError extends Error {
  override readonly name = "WorkflowAgentSkippedError";
  readonly code = "WORKFLOW_AGENT_SKIPPED";

  constructor(readonly label: string) {
    super(`Workflow agent "${label}" was skipped by the user.`);
  }
}

export function abortReason(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason;
  if (safeInstanceOf(reason, Error)) return reason;
  if (typeof reason === "string" && reason.length > 0) return new WorkflowAbortError(reason);
  return new WorkflowAbortError();
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

export function isFatalWorkflowError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true;
  if (safeInstanceOf(error, WorkflowAbortError)) return true;
  if (safeInstanceOf(error, DOMException)) {
    try {
      return error.name === "AbortError";
    } catch {
      return false;
    }
  }
  return false;
}

export function isWorkflowPauseError(error: unknown): error is WorkflowPauseError {
  return safeInstanceOf(error, WorkflowPauseError);
}

/**
 * Settles as `work` does, or rejects with `signal`'s reason as soon as it aborts. A workflow script that catches
 * its run's stop, or keeps calling into a stopped run, cannot then keep the run from ending; its abandoned promise
 * gets a no-op catch, since nothing else reads it.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      work.catch(() => undefined);
      reject(abortReason(signal));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function linkAbortSignal(parent: AbortSignal | undefined, controller: AbortController): () => void {
  if (!parent) return () => {};
  if (parent.aborted) {
    controller.abort(abortReason(parent));
    return () => {};
  }
  const onAbort = () => controller.abort(abortReason(parent));
  parent.addEventListener("abort", onAbort, { once: true });
  return () => parent.removeEventListener("abort", onAbort);
}

const abortCallbacks = new WeakMap<AbortSignal, Set<() => void>>();

/**
 * Call back once when `signal` aborts; returns what cancels it. Every callback shares one listener, since Node walks
 * a signal's listeners to add another and a script can hold tens of thousands of fan-outs open at once.
 */
export function onAborted(signal: AbortSignal | undefined, callback: () => void): () => void {
  if (signal === undefined) return () => {};
  let callbacks = abortCallbacks.get(signal);
  if (callbacks === undefined) {
    const waiting = new Set<() => void>();
    signal.addEventListener("abort", () => waiting.forEach((waitingCallback) => waitingCallback()), { once: true });
    abortCallbacks.set(signal, waiting);
    callbacks = waiting;
  }
  callbacks.add(callback);
  return () => void callbacks.delete(callback);
}

export async function raceWithAbort<T>(operation: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return await operation();

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    const onAbort = () => finish(() => reject(abortReason(signal)));
    signal.addEventListener("abort", onAbort, { once: true });
    void operation().then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/** `instanceof` that treats a value whose prototype lookup throws (a hostile proxy) as no instance. */
export function safeInstanceOf<T>(value: unknown, constructor: abstract new (...args: never[]) => T): value is T {
  try {
    return value instanceof constructor;
  } catch {
    return false;
  }
}
