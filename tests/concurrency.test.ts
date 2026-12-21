import assert from "node:assert/strict";
import { test } from "bun:test";
import { WorkflowBudgetExceededError } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { WorkflowAbortError } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import {
  bindParallel,
  bindPipeline,
  parallel,
  pipeline,
  Semaphore,
  type FanOutCall,
  type FanOutReporterFactory,
} from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { unknownErrorMessage } from "../.pi/extensions/pi-workflow-engine/src/unknown-error.ts";
import {
  STRUCTURED_OUTPUT_ERROR_CODE,
  WorkflowStructuredOutputError,
} from "../.pi/extensions/pi-workflow-engine/src/structured-output.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("Semaphore caps concurrent work", async () => {
  const semaphore = new Semaphore(2);
  let active = 0;
  let maxSeen = 0;

  const results = await Promise.all(
    [0, 1, 2, 3, 4].map((value) =>
      semaphore.run(async () => {
        active++;
        maxSeen = Math.max(maxSeen, active);
        await delay(5);
        active--;
        return value;
      }),
    ),
  );

  assert.equal(maxSeen, 2);
  assert.deepEqual(results, [0, 1, 2, 3, 4]);
  assert.equal(active, 0);
});

test("Semaphore releases its slot after a failure", async () => {
  const semaphore = new Semaphore(1);

  await assert.rejects(
    semaphore.run(async () => {
      throw new Error("boom");
    }),
    /boom/,
  );

  const value = await semaphore.run(async () => "after failure");
  assert.equal(value, "after failure");
});

test("parallel preserves input order", async () => {
  const results = await parallel([
    async () => {
      await delay(8);
      return "first";
    },
    async () => {
      await delay(1);
      return "second";
    },
    async () => "third",
  ]);

  assert.deepEqual(results, ["first", "second", "third"]);
});

test("parallel limits eager submission while preserving order", async () => {
  let started = 0;
  let active = 0;
  let maxActive = 0;
  const running = parallel(
    [0, 1, 2, 3, 4].map((value) => async () => {
      started++;
      active++;
      maxActive = Math.max(maxActive, active);
      await delay(5);
      active--;
      return value;
    }),
    { limit: 2 },
  );

  await delay(1);
  assert.equal(started, 2);
  const results = await running;
  assert.deepEqual(results, [0, 1, 2, 3, 4]);
  assert.equal(maxActive, 2);
});

test("parallel resolves a throwing thunk to null and keeps survivors", async () => {
  const results = await parallel([
    async () => {
      await delay(4);
      return "first";
    },
    async () => {
      throw new Error("boom");
    },
    async () => "third",
  ]);

  assert.deepEqual(results, ["first", null, "third"]);
});

test("parallel settled mode preserves order and distinguishes null values from failures", async () => {
  const results = await parallel(
    [
      async () => {
        await delay(8);
        return "first";
      },
      async () => null,
      async () => {
        await delay(1);
        const error = new Error("boom");
        error.name = "ExpectedError";
        throw error;
      },
      async () => {
        throw "plain failure";
      },
    ],
    { settled: true },
  );

  assert.deepEqual(results, [
    { ok: true, value: "first" },
    { ok: true, value: null },
    { ok: false, error: { name: "ExpectedError", message: "boom" } },
    { ok: false, error: { message: "plain failure" } },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(results)), results);
});

test("parallel keeps structured-output exhaustion fail-soft by default and detailed when settled", async () => {
  const createFailure = async (): Promise<never> => {
    throw new WorkflowStructuredOutputError("finder", 2);
  };

  assert.deepEqual(await parallel([createFailure]), [null]);
  assert.deepEqual(await parallel([createFailure], { settled: true }), [
    {
      ok: false,
      error: {
        name: "WorkflowStructuredOutputError",
        message: 'Schema agent "finder" did not call final_answer after 3 prompt attempts (2 repairs).',
        code: STRUCTURED_OUTPUT_ERROR_CODE,
        details: { agentLabel: "finder", promptAttempts: 3, repairAttempts: 2 },
      },
    },
  ]);
});

test("parallel settled mode serializes hostile thrown values without hanging", async () => {
  const hostileError = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "message" || property === Symbol.toPrimitive) throw new Error("serialization trap");
        return undefined;
      },
    },
  );

  const outcome = await Promise.race([
    parallel(
      [
        async () => {
          throw hostileError;
        },
      ],
      { settled: true },
    ),
    delay(500).then(() => "pending" as const),
  ]);

  assert.notEqual(outcome, "pending");
  assert.deepEqual(outcome, [{ ok: false, error: { message: "unknown error" } }]);
});

test("parallel does not submit queued work after a fatal failure", async () => {
  const started: number[] = [];

  await assert.rejects(
    parallel(
      [0, 1, 2].map((index) => async () => {
        started.push(index);
        if (index === 0) throw new WorkflowAbortError("fatal first task");
        return index;
      }),
      { limit: 1 },
    ),
    /fatal first task/,
  );

  assert.deepEqual(started, [0]);
});

test("parallel still rejects on run abort", async () => {
  const controller = new AbortController();
  const running = parallel(
    [
      async () => {
        await delay(20);
        return "late";
      },
      async () => {
        await delay(20);
        return "also late";
      },
    ],
    { signal: controller.signal },
  );

  controller.abort(new WorkflowAbortError("stop"));

  await assert.rejects(running, /stop/);
});

test("parallel settles when an abort reason has hostile prototype traps", async () => {
  const controller = new AbortController();
  const hostileReason = new Proxy({}, {
    getPrototypeOf() {
      throw new Error("prototype trap");
    },
  });
  const running = parallel(
    [
      async () => await new Promise<never>(() => undefined),
    ],
    { signal: controller.signal, drainTimeoutMs: 10 },
  );

  controller.abort(hostileReason);
  const outcome = await Promise.race([
    running.then(
      () => "resolved" as const,
      (error: unknown) => error,
    ),
    delay(500).then(() => "pending" as const),
  ]);

  assert.notEqual(outcome, "pending");
  assert.notEqual(outcome, "resolved");
  assert.ok(outcome instanceof WorkflowAbortError);
});

test("parallel settled mode aborts siblings when a thunk fails fatally", async () => {
  const controller = new AbortController();
  let siblingAborted = false;
  const running = parallel(
    [
      async () => {
        await delay(2);
        throw new WorkflowAbortError("fatal settled thunk");
      },
      async () =>
        await new Promise<string>((_resolve, reject) => {
          controller.signal.addEventListener(
            "abort",
            () => {
              siblingAborted = true;
              reject(controller.signal.reason);
            },
            { once: true },
          );
        }),
    ],
    { signal: controller.signal, abortController: controller, settled: true },
  );

  await assert.rejects(running, /fatal settled thunk/);
  assert.equal(siblingAborted, true);
});

test("parallel drains cooperative siblings before rejecting a fatal failure", async () => {
  const controller = new AbortController();
  let siblingUnwound = false;
  const running = parallel(
    [
      async () => {
        await delay(1);
        throw new WorkflowAbortError("fatal with drain");
      },
      async () => {
        try {
          await delay(20);
          return "late";
        } finally {
          await delay(5);
          siblingUnwound = true;
        }
      },
    ],
    { signal: controller.signal, abortController: controller },
  );

  await assert.rejects(running, /fatal with drain/);
  assert.equal(siblingUnwound, true);
});

test("parallel settled mode retains budget exhaustion details", async () => {
  const results = await parallel(
    [
      async () => 1,
      async () => {
        throw new WorkflowBudgetExceededError(10, 12);
      },
    ],
    { settled: true },
  );

  assert.deepEqual(results, [
    { ok: true, value: 1 },
    {
      ok: false,
      error: {
        name: "WorkflowBudgetExceededError",
        message: "Workflow token budget exhausted: spent 12 output tokens of 10.",
        code: "WORKFLOW_BUDGET_EXCEEDED",
      },
    },
  ]);
});

test("bound parallel keeps the engine submission limit when workflow options contain extra keys", async () => {
  const internalController = new AbortController();
  const workflowController = new AbortController();
  const bound = bindParallel({
    signal: internalController.signal,
    abortController: internalController,
    limit: 1,
  });
  const workflowOptions = {
    settled: true as const,
    signal: workflowController.signal,
    abortController: workflowController,
    limit: 10,
  };
  let active = 0;
  let maxActive = 0;

  const results = await bound(
    [0, 1, 2].map((value) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await delay(2);
      active--;
      return value;
    }),
    workflowOptions,
  );

  assert.equal(maxActive, 1);
  assert.deepEqual(results, [
    { ok: true, value: 0 },
    { ok: true, value: 1 },
    { ok: true, value: 2 },
  ]);
  assert.equal(workflowController.signal.aborted, false);
});

test("bound parallel keeps the engine abort signal when workflow options contain extra keys", async () => {
  const internalController = new AbortController();
  const workflowController = new AbortController();
  const bound = bindParallel({
    signal: internalController.signal,
    abortController: internalController,
    limit: 1,
  });
  const workflowOptions = {
    settled: true as const,
    signal: workflowController.signal,
    abortController: workflowController,
    limit: 10,
  };
  internalController.abort(new WorkflowAbortError("internal stop"));

  await assert.rejects(bound([async () => "unreachable"], workflowOptions), /internal stop/);
  assert.equal(workflowController.signal.aborted, false);
});

test("pipeline passes previous result, original item, and index through stages", async () => {
  interface StageRecord {
    readonly stage: 1 | 2;
    readonly prev: number;
    readonly item: number;
    readonly index: number;
  }

  const records: StageRecord[] = [];
  const results = await pipeline(
    [2, 4],
    async (prev, item, index) => {
      records.push({ stage: 1, prev, item, index });
      return prev + index;
    },
    async (prev, item, index) => {
      records.push({ stage: 2, prev, item, index });
      return prev * item;
    },
  );

  assert.deepEqual(results, [4, 20]);
  assert.deepEqual(
    records.sort((a, b) => a.stage - b.stage || a.index - b.index),
    [
      { stage: 1, prev: 2, item: 2, index: 0 },
      { stage: 1, prev: 4, item: 4, index: 1 },
      { stage: 2, prev: 2, item: 2, index: 0 },
      { stage: 2, prev: 5, item: 4, index: 1 },
    ],
  );
});

test("pipeline drops a failing item to null and skips its remaining stages", async () => {
  const stage3Items: number[] = [];

  const results = await pipeline(
    [1, 2, 3],
    async (prev) => prev * 2,
    async (prev, item) => {
      if (item === 2) throw new Error("bad item");
      return prev + 1;
    },
    async (prev, item) => {
      stage3Items.push(item);
      return prev * 10;
    },
  );

  assert.deepEqual(results, [30, null, 70]);
  assert.deepEqual(stage3Items, [1, 3]);
});

test("pipeline preserves the abort reason when a stage throws afterward", async () => {
  const controller = new AbortController();

  await assert.rejects(
    bindPipeline({ signal: controller.signal, abortController: controller })(
      [1],
      async () => {
        controller.abort(new WorkflowAbortError("stop"));
        throw new Error("plain after abort");
      },
    ),
    /stop/,
  );
});

test("pipeline aborts sibling item chains after a fatal failure", async () => {
  const controller = new AbortController();
  let siblingStage2Ran = false;
  let siblingUnwound = false;

  const running = bindPipeline({ signal: controller.signal, abortController: controller })(
    [1, 2],
    async (_prev, item) => {
      if (item === 1) {
        await delay(1);
        throw new WorkflowAbortError("fatal");
      }
      try {
        await delay(10);
        return item;
      } finally {
        await delay(5);
        siblingUnwound = true;
      }
    },
    async (prev) => {
      siblingStage2Ran = true;
      return prev;
    },
  );

  await assert.rejects(running, /fatal/);
  assert.equal(controller.signal.aborted, true);
  assert.equal(siblingStage2Ran, false);
  assert.equal(siblingUnwound, true);
});

test("a pipeline chain limit lets an early item finish before items past the limit start", async () => {
  async function stageOrder(limit: number | undefined): Promise<string[]> {
    // One FIFO slot, as agents share a run's semaphore.
    const semaphore = new Semaphore(1);
    const order: string[] = [];
    const stage = (name: string) => async (_prev: number, item: number) =>
      await semaphore.run(async () => {
        order.push(`${name}:${item}`);
        await delay(1);
        return item;
      });
    await bindPipeline({ limit })([0, 1, 2, 3], stage("find"), stage("verify"));
    return order;
  }

  // Unbounded, every item's first stage queues ahead of item 0's second: a barrier in all but name.
  assert.deepEqual(await stageOrder(undefined), ["find:0", "find:1", "find:2", "find:3", "verify:0", "verify:1", "verify:2", "verify:3"]);
  assert.deepEqual(await stageOrder(2), ["find:0", "find:1", "verify:0", "verify:1", "find:2", "find:3", "verify:2", "verify:3"]);
});

test("Semaphore reserves the released slot before a newcomer microtask", async () => {
  const semaphore = new Semaphore(1);
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  let active = 0;
  let peak = 0;
  const work = (name: string) => async () => {
    order.push(name);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    active--;
  };
  const a = semaphore.run(() => gate.promise);
  const b = semaphore.run(work("B"));
  gate.resolve();
  const c = Promise.resolve().then(() => semaphore.run(work("C")));
  await Promise.all([a, b, c]);
  assert.equal(peak, 1);
  assert.deepEqual(order, ["B", "C"]);
});

test("Semaphore hands a selected cancelled reservation onward", async () => {
  const semaphore = new Semaphore(1);
  const gate = Promise.withResolvers<void>();
  const controller = new AbortController();
  const a = semaphore.run(() => gate.promise);
  const b = semaphore.run(async () => assert.fail("cancelled work ran"), { signal: controller.signal });
  const rejected = assert.rejects(b, /selected/);
  gate.resolve();
  queueMicrotask(() => controller.abort(new WorkflowAbortError("selected")));
  const c = semaphore.run(async () => "next");
  await Promise.all([a, rejected]);
  assert.equal(await c, "next");
  assert.equal(await semaphore.run(async () => "still available"), "still available");
});

test("Semaphore maintains capacity and FIFO through repeated cancellation interleavings", async () => {
  for (let round = 0; round < 30; round++) {
    const semaphore = new Semaphore(1 + round % 4);
    const controllers = Array.from({ length: 30 }, () => new AbortController());
    const admitted: number[] = [];
    let active = 0;
    let peak = 0;
    const work = controllers.map((controller, index) => semaphore.run(async () => {
      admitted.push(index);
      peak = Math.max(peak, ++active);
      for (let tick = 0; tick <= (index + round) % 5; tick++) await Promise.resolve();
      active--;
    }, { signal: controller.signal }));
    const settled = Promise.allSettled(work);
    for (let i = 0; i < controllers.length; i++) {
      if ((i + round) % 3 === 0) controllers[i]!.abort();
      await Promise.resolve();
    }
    await settled;
    assert.ok(peak <= 1 + round % 4);
    assert.deepEqual(admitted, [...admitted].sort((a, b) => a - b));
    assert.equal(await semaphore.run(async () => 42), 42);
  }
});

function recordingReporter(): { readonly calls: FanOutCall[]; readonly events: string[]; readonly reportFanOut: FanOutReporterFactory } {
  const calls: FanOutCall[] = [];
  const events: string[] = [];
  return {
    calls,
    events,
    reportFanOut(call) {
      calls.push(call);
      return {
        onRecoverableFailure(error, slot) {
          events.push(`failed:${slot.kind}:${slot.index}:${slot.stage ?? "-"}:${unknownErrorMessage(error)}`);
        },
        onUndefinedResult(slot) {
          events.push(`undefined:${slot.kind}:${slot.index}:${slot.stage ?? "-"}`);
        },
        settled() {
          events.push("settled");
        },
      };
    },
  };
}

test("Semaphore records its peak concurrency and one queue-wait sample per acquired slot", async () => {
  const semaphore = new Semaphore(2);
  await Promise.all([0, 1, 2, 3].map(() => semaphore.run(() => delay(5))));
  const controller = new AbortController();
  controller.abort(new WorkflowAbortError("never queued"));
  await assert.rejects(semaphore.run(async () => undefined, { signal: controller.signal }), /never queued/);

  const stats = semaphore.stats();
  assert.equal(stats.capacity, 2);
  assert.equal(stats.peakActive, 2);
  assert.equal(stats.queueWaitsMs.length, 4);
  assert.equal(stats.queueWaitsMs.filter((waitMs) => waitMs >= 1).length, 2);
});

test("parallel reports failed and undefined slots to its fan-out reporter without changing them", async () => {
  const { calls, events, reportFanOut } = recordingReporter();

  const results = await parallel(
    [async () => 1, async () => { throw new TypeError("boom"); }, async () => undefined],
    { reportFanOut },
  );

  assert.deepEqual(results, [1, null, undefined]);
  assert.deepEqual(calls, [{ kind: "parallel", size: 3, settled: false }]);
  assert.equal(events.at(-1), "settled");
  assert.deepEqual(events.slice(0, -1).sort(), ["failed:parallel:1:-:boom", "undefined:parallel:2:-"]);
});

test("settled parallel opens its reporter in settled mode and keeps its error entries", async () => {
  const { calls, events, reportFanOut } = recordingReporter();
  const bound = bindParallel({ reportFanOut });

  const results = await bound([async () => { throw new TypeError("boom"); }], { settled: true });

  assert.deepEqual(results, [{ ok: false, error: { name: "TypeError", message: "boom" } }]);
  assert.deepEqual(calls, [{ kind: "parallel", size: 1, settled: true }]);
  assert.deepEqual(events, ["failed:parallel:0:-:boom", "settled"]);
});

test("pipeline reports the failing item with the 1-based stage that threw", async () => {
  const { calls, events, reportFanOut } = recordingReporter();

  const results = await bindPipeline({ reportFanOut })(
    [1, 2, 3],
    async (prev) => prev,
    async (prev, item) => {
      if (item === 2) throw new TypeError("stage two");
      return prev;
    },
    async (prev, item) => (item === 3 ? undefined : prev * 10),
  );

  assert.deepEqual(results, [10, null, undefined]);
  assert.deepEqual(calls, [{ kind: "pipeline", size: 3, settled: false }]);
  assert.equal(events.at(-1), "settled");
  assert.deepEqual(events.slice(0, -1).sort(), ["failed:pipeline:1:2:stage two", "undefined:pipeline:2:3"]);
});

test("a throwing fan-out reporter never changes a fan-out's outcome", async () => {
  const throwing: FanOutReporterFactory = () => ({
    onRecoverableFailure() {
      throw new Error("reporter failure");
    },
    onUndefinedResult() {
      throw new Error("reporter failure");
    },
    settled() {
      throw new Error("reporter failure");
    },
  });
  const unopenable: FanOutReporterFactory = () => {
    throw new Error("factory failure");
  };
  const thunks = [async () => 1, async () => { throw new TypeError("boom"); }, async () => undefined];

  assert.deepEqual(await parallel(thunks, { reportFanOut: throwing }), [1, null, undefined]);
  assert.deepEqual(await parallel(thunks, { reportFanOut: unopenable }), [1, null, undefined]);
  assert.deepEqual(await bindPipeline({ reportFanOut: throwing })([1, 2], async (item) => {
    if (item === 2) throw new TypeError("boom");
    return item;
  }), [1, null]);
});

test("parallel rejects a misshapen fan-out before scheduling anything, naming the entry and the fix", async () => {
  let called = 0;
  const thunk = async () => {
    called++;
    return 1;
  };
  const untyped = parallel as unknown as (thunks: unknown) => Promise<unknown>;

  const started = Promise.resolve("already running");
  await assert.rejects(untyped([thunk, started]), (error: unknown) => {
    assert.ok(error instanceof TypeError);
    assert.match(error.message, /entry 1 is a Promise \(it started when the array was built/);
    assert.match(error.message, /items\.map\(\(item\) => \(\) => api\.agent\(\.\.\.\)\)/);
    return true;
  });
  assert.equal(called, 0, "no thunk runs when any entry is not a function");

  await assert.rejects(untyped(thunk), /api\.parallel\(\) takes an array of functions; received a function/);
  await assert.rejects(untyped({}), /received an object/);
  await assert.rejects(untyped(new Set([thunk])), /received a Set/);
  await assert.rejects(untyped(undefined), /received undefined/);
  await assert.rejects(untyped([thunk, 3]), /entry 1 is a number/);

  const bound = bindParallel({}) as unknown as (thunks: unknown, options?: unknown) => Promise<unknown>;
  await assert.rejects(bound([started], { settled: true }), /entry 0 is a Promise/);
});

test("pipeline rejects a non-array or a non-function stage before any stage runs", async () => {
  let called = 0;
  const stage = async (prev: unknown) => {
    called++;
    return prev;
  };
  const untyped = pipeline as unknown as (items: unknown, ...stages: unknown[]) => Promise<unknown>;

  await assert.rejects(untyped({ a: 1 }, stage), /api\.pipeline\(\) takes an array of items first; received an object/);
  await assert.rejects(untyped([1, 2], stage, Promise.resolve(1)), /stage 2 is a Promise, not a function/);
  await assert.rejects(untyped([1], "verify"), /stage 1 is a string, not a function/);
  assert.equal(called, 0);
});
