import { performance } from "node:perf_hooks";
import { abortReason, isFatalWorkflowError, throwIfAborted } from "./cancellation.ts";
import { isFiniteNumber } from "./guards.ts";
import { unknownErrorMessage } from "./unknown-error.ts";

/**
 * A counting semaphore: bounds how many async tasks run at once.
 *
 * This is the single global concurrency cap for a workflow run. Every `agent()`
 * call acquires a slot before spawning a session and releases it when done, so the
 * cap holds no matter how `parallel`/`pipeline` are nested — exactly like the
 * built-in Workflow tool, where "concurrent agent() calls are capped and excess queue".
 */
export class Semaphore {
  private active = 0;
  private peakActive = 0;
  private readonly queueWaitsMs: number[] = [];
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {
    if (!Number.isInteger(max) || max < 1) throw new RangeError("Semaphore capacity must be a positive integer");
  }

  async run<T>(fn: () => Promise<T>, options: { onWait?: () => void; onQueueWaitMs?: (durationMs: number) => void; signal?: AbortSignal } = {}): Promise<T> {
    throwIfAborted(options.signal);
    const queuedAt = performance.now();
    if (this.active >= this.max) {
      options.onWait?.();
      await this.waitForSlot(options.signal);
    } else {
      this.active++;
      this.peakActive = Math.max(this.peakActive, this.active);
    }
    try {
      const queueWaitMs = performance.now() - queuedAt;
      this.queueWaitsMs.push(queueWaitMs);
      options.onQueueWaitMs?.(queueWaitMs);
      throwIfAborted(options.signal);
      return await fn();
    } finally {
      // Transfer ownership directly. A selected waiter owns this reservation
      // even before its continuation runs, including if it is then cancelled.
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }

  /** Always-on timing for run diagnostics: one queue-wait sample per acquired slot. */
  stats(): SemaphoreStats {
    return { capacity: this.max, peakActive: this.peakActive, queueWaitsMs: [...this.queueWaitsMs] };
  }

  private async waitForSlot(signal: AbortSignal | undefined): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const waiter = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        cleanup();
        reject(abortReason(signal));
      };
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export interface SemaphoreStats {
  readonly capacity: number;
  /** Most slots held at once; a slot handed straight to a waiter never raises it. */
  readonly peakActive: number;
  /** How long each acquired slot waited, in milliseconds, in acquisition order. */
  readonly queueWaitsMs: readonly number[];
}

export type FanOutKind = "parallel" | "pipeline";

/** One `parallel`/`pipeline` call, as its reporter sees it. */
export interface FanOutCall {
  readonly kind: FanOutKind;
  /** Number of thunks or items. */
  readonly size: number;
  /** Settled-mode `parallel`: a failure becomes an error entry instead of a `null` slot. */
  readonly settled: boolean;
}

/** A fan-out slot: its 0-based `index`, as the script sees it, and in a pipeline the 1-based `stage` it reached (the one that threw). */
export interface FanOutSlot {
  readonly kind: FanOutKind;
  readonly index: number;
  readonly stage?: number;
}

/**
 * Reports one fan-out call's failed and `undefined` slots. Reporting never changes the outcome: a
 * recoverable failure still becomes its `null` slot (or settled error entry), and a throwing reporter
 * is ignored. `settled` runs once when the call finishes, however it finishes.
 */
export interface FanOutReporter {
  onRecoverableFailure(error: unknown, slot: FanOutSlot): void;
  /** The slot's thunk resolved to `undefined`, usually a thunk that forgot to `return`. */
  onUndefinedResult(slot: FanOutSlot): void;
  settled(): void;
}

/** Opens a reporter per call, so anything a reporter deduplicates stays within one fan-out. */
export type FanOutReporterFactory = (call: FanOutCall) => FanOutReporter;

/** Runs one slot's thunk (a pipeline item's whole chain), so what it does can be told apart from other slots'. */
export type SlotRunner = <T>(start: () => Promise<T>) => Promise<T>;

/** Starts a workflow scope's fan-out; the promise it returns is the one the script gets (`WorkflowCallScope.fanOut`). */
export type FanOutStarter = <R>(start: (runSlot: SlotRunner) => Promise<R>) => Promise<R>;

/** What a workflow scope binds its `parallel` and `pipeline` to; unbound, a fan-out runs its slots as they are. */
interface FanOutBinding {
  readonly startFanOut?: FanOutStarter;
  /** Reports a fan-out rejected for its arguments, before any slot ran; the script may never look at its promise. */
  readonly reportMisuse?: (error: Error, kind: FanOutKind) => void;
  /** Set for each call by `startFanOut`. */
  readonly runSlot?: SlotRunner;
}

export interface ParallelOptions extends FanOutBinding {
  readonly signal?: AbortSignal;
  readonly abortController?: AbortController;
  readonly limit?: number;
  /** Maximum time to drain already-started tasks after a fatal failure. */
  readonly drainTimeoutMs?: number;
  /** Reports each call's failed and `undefined` slots; the engine binds one that surfaces script errors. */
  readonly reportFanOut?: FanOutReporterFactory;
}

export interface ParallelSettledOptions {
  readonly settled: true;
}

export interface ParallelSettledError {
  readonly name?: string;
  readonly message: string;
  readonly code?: string;
  readonly details?: Readonly<Record<string, string | number | boolean | null>>;
}

export type ParallelSettledResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ParallelSettledError };

export interface WorkflowParallel {
  <T>(thunks: Array<() => Promise<T>>): Promise<Array<T | null>>;
  <T>(thunks: Array<() => Promise<T>>, options: ParallelSettledOptions): Promise<Array<ParallelSettledResult<T>>>;
}

export interface PipelineOptions extends FanOutBinding {
  readonly signal?: AbortSignal;
  readonly abortController?: AbortController;
  /** Maximum item chains in flight at once; an item starts its first stage only when an earlier chain finishes. */
  readonly limit?: number;
  /** Maximum time to drain already-started item chains after a fatal failure. */
  readonly drainTimeoutMs?: number;
  /** Reports each call's failed and `undefined` slots; the engine binds one that surfaces script errors. */
  readonly reportFanOut?: FanOutReporterFactory;
}

const DEFAULT_FATAL_DRAIN_TIMEOUT_MS = 1_000;

export function compactResults<T>(values: ReadonlyArray<T | null | undefined>): T[] {
  return values.filter((value): value is T => value != null);
}

/** Run every thunk concurrently and wait for all results; recoverable failures become null slots by default. */
export function parallel<T>(
  thunks: Array<() => Promise<T>>,
  options: ParallelOptions & ParallelSettledOptions,
): Promise<Array<ParallelSettledResult<T>>>;
export function parallel<T>(thunks: Array<() => Promise<T>>, options?: ParallelOptions): Promise<Array<T | null>>;
export async function parallel<T>(
  thunks: Array<() => Promise<T>>,
  options: ParallelOptions & Partial<ParallelSettledOptions> = {},
): Promise<Array<T | null> | Array<ParallelSettledResult<T>>> {
  rejectMisuse(parallelMisuse(thunks), "parallel", options);
  const settled = options.settled === true;
  const reporter = openFanOutReporter(options.reportFanOut, {
    kind: "parallel",
    size: thunks.length,
    settled,
  });
  const slots = slotReport(reporter, (index) => ({ kind: "parallel", index }));
  try {
    if (settled) {
      return await runParallel(
        thunks,
        options,
        (value): ParallelSettledResult<T> => ({ ok: true, value }),
        (error): ParallelSettledResult<T> => ({ ok: false, error: serializeParallelError(error) }),
        slots,
      );
    }

    return await runParallel(
      thunks,
      options,
      (value): T | null => value,
      (): T | null => null,
      slots,
    );
  } finally {
    settleFanOutReporter(reporter);
  }
}

export function bindParallel(options: ParallelOptions): WorkflowParallel {
  function boundParallel<T>(thunks: Array<() => Promise<T>>): Promise<Array<T | null>>;
  function boundParallel<T>(
    thunks: Array<() => Promise<T>>,
    workflowOptions: ParallelSettledOptions,
  ): Promise<Array<ParallelSettledResult<T>>>;
  function boundParallel<T>(
    thunks: Array<() => Promise<T>>,
    workflowOptions?: ParallelSettledOptions,
  ): Promise<Array<T | null> | Array<ParallelSettledResult<T>>> {
    return startFanOut<Array<T | null> | Array<ParallelSettledResult<T>>>(options, (bound) =>
      workflowOptions?.settled ? parallel(thunks, { ...bound, settled: true }) : parallel(thunks, bound));
  }

  return boundParallel;
}

/** Start a bound fan-out through its workflow scope, when it has one. */
function startFanOut<R>(options: ParallelOptions, run: (options: ParallelOptions) => Promise<R>): Promise<R> {
  return options.startFanOut ? options.startFanOut((runSlot) => run({ ...options, runSlot })) : run(options);
}

/**
 * A misshapen fan-out is a script bug, so it rejects the call before anything is scheduled instead of becoming
 * null slots. Passing promises (`items.map((x) => api.agent(...))`) has already started every agent outside the
 * submission limit, and a non-array never settles, so neither may pass silently.
 */
function parallelMisuse(thunks: unknown): TypeError | undefined {
  if (!Array.isArray(thunks)) {
    return new TypeError(
      `api.parallel() takes an array of functions; received ${describeFanOutValue(thunks)}. Write items.map((item) => () => api.agent(...)).`,
    );
  }
  const index = thunks.findIndex((thunk) => typeof thunk !== "function");
  if (index === -1) return undefined;
  const entry: unknown = thunks[index];
  const started = isThenable(entry) ? " (it started when the array was built, outside the run's submission limit)" : "";
  return new TypeError(
    `api.parallel() takes functions, not promises or values: entry ${index} is ${describeFanOutValue(entry)}${started}. ` +
      "Write items.map((item) => () => api.agent(...)), not items.map((item) => api.agent(...)).",
  );
}

function pipelineMisuse(items: unknown, stages: readonly unknown[]): TypeError | undefined {
  if (!Array.isArray(items)) {
    return new TypeError(`api.pipeline() takes an array of items first; received ${describeFanOutValue(items)}.`);
  }
  const index = stages.findIndex((stage) => typeof stage !== "function");
  if (index === -1) return undefined;
  return new TypeError(
    `api.pipeline() stage ${index + 1} is ${describeFanOutValue(stages[index])}, not a function. ` +
      "Each stage is (prev, item, index) => api.agent(...).",
  );
}

function rejectMisuse(error: TypeError | undefined, kind: FanOutKind, options: FanOutBinding): void {
  if (error === undefined) return;
  ignoreReporterFailure(() => options.reportMisuse?.(error, kind));
  throw error;
}

function describeFanOutValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "an array";
  if (isThenable(value)) return "a Promise";
  if (typeof value === "function") return "a function";
  if (typeof value === "object") return value instanceof Set ? "a Set" : value instanceof Map ? "a Map" : "an object";
  return `a ${typeof value}`;
}

function isThenable(value: unknown): boolean {
  return (typeof value === "object" || typeof value === "function") && value !== null && typeof readProperty(value, "then") === "function";
}

/** A fan-out reporter addressed by slot index. */
interface SlotReport {
  failed(error: unknown, index: number): void;
  undefinedResult(index: number): void;
}

function openFanOutReporter(factory: FanOutReporterFactory | undefined, call: FanOutCall): FanOutReporter | undefined {
  if (!factory) return undefined;
  try {
    return factory(call);
  } catch {
    return undefined;
  }
}

function slotReport(reporter: FanOutReporter | undefined, slotAt: (index: number) => FanOutSlot): SlotReport | undefined {
  if (!reporter) return undefined;
  return {
    failed: (error, index) => ignoreReporterFailure(() => reporter.onRecoverableFailure(error, slotAt(index))),
    undefinedResult: (index) => ignoreReporterFailure(() => reporter.onUndefinedResult(slotAt(index))),
  };
}

function settleFanOutReporter(reporter: FanOutReporter | undefined): void {
  if (reporter) ignoreReporterFailure(() => reporter.settled());
}

/** Reporting is advisory: it must never turn a slot's outcome into a fatal fan-out failure. */
function ignoreReporterFailure(report: () => void): void {
  try {
    report();
  } catch {
    // The slot keeps its null (or settled error) outcome either way.
  }
}

async function runParallel<T, Result>(
  thunks: Array<() => Promise<T>>,
  options: ParallelOptions,
  onSuccess: (value: T) => Result,
  onFailure: (error: unknown) => Result,
  slots?: SlotReport,
): Promise<Result[]> {
  throwIfAborted(options.signal);
  const results = new Array<Result>(thunks.length);
  if (thunks.length === 0) return results;

  const limit = normalizeLimit(options.limit, thunks.length);
  return await new Promise<Result[]>((resolve, reject) => {
    let terminal = false;
    let nextIndex = 0;
    let workersRemaining = limit;
    let fatalFailure: { readonly error: unknown } | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      options.signal?.removeEventListener("abort", onAbort);
      if (drainTimer) clearTimeout(drainTimer);
    };
    const settle = (force = false) => {
      if (terminal || (!force && workersRemaining > 0)) return;
      terminal = true;
      cleanup();
      if (fatalFailure) reject(fatalFailure.error);
      else resolve(results);
    };
    const recordFatalFailure = (error: unknown) => {
      if (fatalFailure) return;
      fatalFailure = { error };
      options.abortController?.abort(error);
      const timeoutMs = normalizeDrainTimeout(options.drainTimeoutMs);
      drainTimer = setTimeout(() => settle(true), timeoutMs);
    };
    const completeWorker = () => {
      workersRemaining--;
      settle();
    };
    const onAbort = () => recordFatalFailure(abortReason(options.signal));
    const runWorker = async () => {
      while (!fatalFailure) {
        throwIfAborted(options.signal);
        const index = nextIndex++;
        if (index >= thunks.length) return;
        try {
          const value = await (options.runSlot ? options.runSlot(() => thunks[index]()) : thunks[index]());
          if (fatalFailure) return;
          if (value === undefined) slots?.undefinedResult(index);
          results[index] = onSuccess(value);
        } catch (error) {
          if (fatalFailure) return;
          if (isFatalWorkflowError(error, options.signal)) {
            recordFatalFailure(error);
            return;
          }
          slots?.failed(error, index);
          results[index] = onFailure(error);
        }
      }
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    for (let worker = 0; worker < limit; worker++) {
      void runWorker().then(completeWorker, (error) => {
        recordFatalFailure(error);
        completeWorker();
      });
    }
  });
}

function serializeParallelError(error: unknown): ParallelSettledError {
  const message = readStringProperty(error, "message") ?? unknownErrorMessage(error);
  const name = readStringProperty(error, "name");
  const code = readStringProperty(error, "code");
  const details = readSerializableDetails(error);
  return {
    ...(name && name.length > 0 ? { name } : {}),
    message,
    ...(code && code.length > 0 ? { code } : {}),
    ...(details ? { details } : {}),
  };
}

function readStringProperty(value: unknown, property: "message" | "name" | "code"): string | undefined {
  const candidate = readProperty(value, property);
  return typeof candidate === "string" ? candidate : undefined;
}

function readSerializableDetails(
  value: unknown,
): Readonly<Record<string, string | number | boolean | null>> | undefined {
  const candidate = readProperty(value, "details");
  if (typeof candidate !== "object" || candidate === null) return undefined;
  try {
    const details: Record<string, string | number | boolean | null> = {};
    for (const [key, detail] of Object.entries(candidate)) {
      if (
        typeof detail === "string" ||
        typeof detail === "boolean" ||
        detail === null ||
        isFiniteNumber(detail)
      ) {
        details[key] = detail;
      }
    }
    return Object.keys(details).length > 0 ? details : undefined;
  } catch {
    return undefined;
  }
}

function readProperty(value: unknown, property: string): unknown {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return undefined;
  try {
    return Reflect.get(value, property);
  } catch {
    return undefined;
  }
}

function normalizeLimit(limit: number | undefined, itemCount: number): number {
  if (!isFiniteNumber(limit)) return Math.max(1, itemCount);
  return Math.max(1, Math.min(itemCount, Math.trunc(limit)));
}

function normalizeDrainTimeout(timeoutMs: number | undefined): number {
  if (!isFiniteNumber(timeoutMs)) return DEFAULT_FATAL_DRAIN_TIMEOUT_MS;
  return Math.max(0, Math.trunc(timeoutMs));
}

/**
 * Run each item through all stages independently. There is NO barrier between
 * stages: item A can be in stage 3 while item B is still in stage 1. Actual agent
 * concurrency is bounded by the run's Semaphore (inside each `agent()`), not here.
 * `limit` bounds the item chains in flight: every agent queues FIFO on that Semaphore,
 * so with all items started at once item 0's stage 2 would wait behind every other
 * item's stage 1. Bounded, it waits behind at most `limit - 1` of them.
 *
 * Each stage receives (previousResult, originalItem, index).
 */
export function bindPipeline(options: PipelineOptions) {
  function boundPipeline<Item, A>(
    items: readonly Item[],
    stage1: (prev: Item, item: Item, index: number) => Promise<A>,
  ): Promise<Array<A | null>>;
  function boundPipeline<Item, A, B>(
    items: readonly Item[],
    stage1: (prev: Item, item: Item, index: number) => Promise<A>,
    stage2: (prev: A, item: Item, index: number) => Promise<B>,
  ): Promise<Array<B | null>>;
  function boundPipeline<Item, A, B, C>(
    items: readonly Item[],
    stage1: (prev: Item, item: Item, index: number) => Promise<A>,
    stage2: (prev: A, item: Item, index: number) => Promise<B>,
    stage3: (prev: B, item: Item, index: number) => Promise<C>,
  ): Promise<Array<C | null>>;
  function boundPipeline<Item, A, B, C, D>(
    items: readonly Item[],
    stage1: (prev: Item, item: Item, index: number) => Promise<A>,
    stage2: (prev: A, item: Item, index: number) => Promise<B>,
    stage3: (prev: B, item: Item, index: number) => Promise<C>,
    stage4: (prev: C, item: Item, index: number) => Promise<D>,
  ): Promise<Array<D | null>>;
  function boundPipeline<Item, A, B, C, D, E>(
    items: readonly Item[],
    stage1: (prev: Item, item: Item, index: number) => Promise<A>,
    stage2: (prev: A, item: Item, index: number) => Promise<B>,
    stage3: (prev: B, item: Item, index: number) => Promise<C>,
    stage4: (prev: C, item: Item, index: number) => Promise<D>,
    stage5: (prev: D, item: Item, index: number) => Promise<E>,
  ): Promise<Array<E | null>>;
  function boundPipeline(
    items: readonly unknown[],
    ...stages: Array<(prev: unknown, item: unknown, index: number) => Promise<unknown>>
  ): Promise<Array<unknown | null>>;
  function boundPipeline(
    items: readonly unknown[],
    ...stages: Array<(prev: unknown, item: unknown, index: number) => Promise<unknown>>
  ): Promise<Array<unknown | null>> {
    return startFanOut(options, (bound) => runPipeline(items, stages, bound));
  }
  async function runPipeline(
    items: readonly unknown[],
    stages: ReadonlyArray<(prev: unknown, item: unknown, index: number) => Promise<unknown>>,
    options: PipelineOptions,
  ): Promise<Array<unknown | null>> {
    rejectMisuse(pipelineMisuse(items, stages), "pipeline", options);
    const reporter = openFanOutReporter(options.reportFanOut, {
      kind: "pipeline",
      size: items.length,
      settled: false,
    });
    // The 1-based stage each item reached, so a failure names the stage that threw.
    const stageReached: number[] = [];
    const slots = slotReport(reporter, (index) => {
      const stage = stageReached[index];
      return stage === undefined ? { kind: "pipeline", index } : { kind: "pipeline", index, stage };
    });
    try {
      return await runParallel(
        items.map((item, index) => async () => {
          let acc: unknown = item;
          for (const [position, stage] of stages.entries()) {
            throwIfAborted(options.signal);
            stageReached[index] = position + 1;
            acc = await stage(acc, item, index);
          }
          return acc;
        }),
        options,
        (value): unknown | null => value,
        (): unknown | null => null,
        slots,
      );
    } finally {
      settleFanOutReporter(reporter);
    }
  }
  return boundPipeline;
}

export type Pipeline = ReturnType<typeof bindPipeline>;

/** `pipeline` without a run's abort signal (tests, benchmarks). */
export const pipeline: Pipeline = bindPipeline({});
