import { AsyncLocalStorage } from "node:async_hooks";
import { abortReason, safeInstanceOf } from "./cancellation.ts";

/** One workflow scope's script, as the rejections nothing awaited are traced back to it. */
export interface ScriptOwner {
  /** Something the script built on its own rejected, and nothing awaited it at the time. */
  readonly onUnawaited: (reason: unknown) => void;
}

interface RejectionGuard {
  /** Holds the owner in everything a script runs, however far from its own code. */
  readonly scripts: AsyncLocalStorage<ScriptOwner | undefined>;
  /** Errors the engine handed to scripts: Bun, unlike Node, reports a rejection without its async context. */
  readonly delivered: WeakSet<object>;
}

/** On `globalThis`, since pi loads a second copy of this module on `/reload` and two guards would each defer to the other. */
const GUARD = Symbol.for("pi-workflow-engine.script-rejections.v1");

/**
 * Run a script so that a promise it leaves unawaited cannot end the pi process.
 *
 * Node ends a process on an unhandled rejection. The engine settles its own promises safely, but a script builds its
 * own on them (an async helper awaited later, `forEach(async ...)`, a `.then`), which the engine never sees. So one
 * failing agent, or a stop, would take down pi and every other run in it. Rejections from anywhere else keep Node's
 * default: they are raised as uncaught exceptions, unless someone else listens for them.
 */
export function runScript<T>(owner: ScriptOwner, script: () => T): T {
  return rejectionGuard().scripts.run(owner, script);
}

/** Run what a script's call does for it (an agent's session, a classifier), whose stray rejections are not the script's. */
export function runOutsideScript<T>(work: () => T): T {
  return rejectionGuard().scripts.run(undefined, work);
}

/** Remember an error a script is about to receive. */
export function markDelivered(error: unknown): void {
  if (isObject(error)) rejectionGuard().delivered.add(error);
}

/**
 * The run's signal as a script sees it. It aborts inside the script's own context, so a promise the script rejects
 * from an abort listener (a `fetch`, a wait) is known to be the script's, not that of whoever stopped the run.
 */
export function scriptSignal(owner: ScriptOwner, signal: AbortSignal | undefined): AbortSignal | undefined {
  if (signal === undefined || signal.aborted) return signal;
  const controller = new AbortController();
  signal.addEventListener("abort", () => {
    const reason = abortReason(signal);
    markDelivered(reason);
    runScript(owner, () => controller.abort(reason));
  }, { once: true });
  return controller.signal;
}

function rejectionGuard(): RejectionGuard {
  const installed: RejectionGuard | undefined = Reflect.get(globalThis, GUARD);
  if (installed !== undefined) return installed;
  const guard: RejectionGuard = { scripts: new AsyncLocalStorage(), delivered: new WeakSet() };
  Reflect.set(globalThis, GUARD, guard);
  // It stays for the life of the process: what a script abandoned can reject long after its run ended.
  process.on("unhandledRejection", (reason) => {
    const owner = guard.scripts.getStore();
    if (owner !== undefined) {
      owner.onUnawaited(reason);
      return;
    }
    if (wasDelivered(guard, reason) || process.listenerCount("unhandledRejection") > 1 || !nodeRaisesRejections()) return;
    // Raised from a task of its own: throwing here would drop the other rejections Node is reporting.
    queueMicrotask(() => {
      throw reason;
    });
  });
  return guard;
}

/** Whether Node, had nobody listened, would raise a rejection, or was started to only warn about it or ignore it. */
function nodeRaisesRejections(): boolean {
  const options = `${process.env.NODE_OPTIONS ?? ""} ${process.execArgv.join(" ")}`;
  const mode = [...options.matchAll(/--unhandled-rejections[= ](\S+)/g)].at(-1)?.[1];
  return mode === undefined || mode === "throw" || mode === "strict";
}

/** An abortable API rejects with the signal's reason, or with an `AbortError` that carries it as its cause. */
function wasDelivered(guard: RejectionGuard, reason: unknown): boolean {
  if (!isObject(reason)) return false;
  if (guard.delivered.has(reason)) return true;
  const cause: unknown = safeInstanceOf(reason, Error) ? reason.cause : undefined;
  return isObject(cause) && guard.delivered.has(cause);
}

function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}
