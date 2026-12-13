import assert from "node:assert/strict";
import { test } from "bun:test";
import type { CreateAgentSession, RunContext } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { GlobalAgentSlots, globalConcurrencyCap } from "../.pi/extensions/pi-workflow-engine/src/global-concurrency.ts";
import {
  assistantTextMessage,
  createAgentRunnerSession,
  createProgress,
  createRunContext,
  createTextSession,
  runAgent,
} from "./agent-runner-fixtures.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500 && !condition(); attempt++) await delay(2);
  assert.ok(condition(), "condition was never met");
}

function withSlots(rc: RunContext, slots: GlobalAgentSlots, capacity: number): RunContext {
  return { ...rc, globalSlots: { slots, capacity } };
}

test("the process-wide cap is PI_WORKFLOW_GLOBAL_CONCURRENCY, else the larger of 8 and the run's own concurrency", () => {
  assert.equal(globalConcurrencyCap(4, {}), 8);
  assert.equal(globalConcurrencyCap(16, {}), 16);
  assert.equal(globalConcurrencyCap(16, { PI_WORKFLOW_GLOBAL_CONCURRENCY: "3" }), 3);
  assert.equal(globalConcurrencyCap(4, { PI_WORKFLOW_GLOBAL_CONCURRENCY: "100000" }), 256);
  assert.equal(globalConcurrencyCap(4, { PI_WORKFLOW_GLOBAL_CONCURRENCY: "0" }), 1);
  assert.equal(globalConcurrencyCap(4, { PI_WORKFLOW_GLOBAL_CONCURRENCY: "lots" }), 8);
});

test("two concurrent runs take a process-wide slot inside their own semaphore slot, so they share its cap and both finish", async () => {
  const slots = new GlobalAgentSlots();
  const releases: Array<() => void> = [];
  let active = 0;
  let peak = 0;
  const createSession: CreateAgentSession = async () => ({
    session: createAgentRunnerSession({
      messages: [assistantTextMessage("done")],
      getLastAssistantText: () => "done",
      async prompt() {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => releases.push(resolve));
        active--;
      },
    }),
  });
  const semaphoreA = new Semaphore(2);
  const semaphoreB = new Semaphore(2);
  const progressA = createProgress();
  const progressB = createProgress();
  const runA = withSlots(createRunContext({ createSession, semaphore: semaphoreA, progress: progressA }), slots, 1);
  const runB = withSlots(createRunContext({ createSession, semaphore: semaphoreB, progress: progressB }), slots, 1);

  const calls = [
    runAgent(runA, "a1", { label: "a1", resume: "off" }),
    runAgent(runA, "a2", { label: "a2", resume: "off" }),
    runAgent(runB, "b1", { label: "b1", resume: "off" }),
    runAgent(runB, "b2", { label: "b2", resume: "off" }),
  ];
  await until(() => releases.length === 1);
  await delay(5);

  // Every waiting agent already holds its run's slot (lock order run, then process-wide), and none has started.
  assert.equal(slots.activeCount(), 1);
  assert.deepEqual([semaphoreA.stats().peakActive, semaphoreB.stats().peakActive], [2, 2]);
  assert.deepEqual(
    [...progressA.events, ...progressB.events].filter((event) => event.startsWith("start:")),
    ["start:a1"],
  );
  assert.ok(progressB.events.includes(
    "log:waiting for a process-wide agent slot: all 1 are held across workflow runs (PI_WORKFLOW_GLOBAL_CONCURRENCY)",
  ));

  for (let index = 0; index < calls.length; index++) {
    await until(() => releases.length > index);
    releases[index]();
  }
  assert.deepEqual(await Promise.all(calls), ["done", "done", "done", "done"]);
  assert.equal(peak, 1);
  assert.equal(slots.activeCount(), 0);
  assert.deepEqual(
    [runA.diagnostics.snapshot().warnings.global_slot_wait, runB.diagnostics.snapshot().warnings.global_slot_wait],
    [1, 2],
  );
});

test("a run a subagent starts inside its slot runs within that slot instead of waiting for another", async () => {
  const slots = new GlobalAgentSlots();
  const nestedRun = withSlots(createRunContext({ createSession: async () => createTextSession() }), slots, 1);
  let nested: unknown;
  const outerRun = withSlots(
    createRunContext({
      createSession: async () => ({
        session: createAgentRunnerSession({
          messages: [assistantTextMessage("outer")],
          getLastAssistantText: () => "outer",
          // As an allowlisted `workflow` tool call would: the only slot is this agent's own.
          async prompt() {
            nested = await runAgent(nestedRun, "nested", { resume: "off" });
          },
        }),
      }),
    }),
    slots,
    1,
  );

  assert.equal(await runAgent(outerRun, "outer", { resume: "off" }), "outer");
  assert.equal(nested, "done");
  assert.equal(slots.activeCount(), 0);
});

test("nested siblings share the available slots and grandchildren can still proceed", async () => {
  for (const capacity of [1, 2]) {
    const slots = new GlobalAgentSlots();
    let active = 0;
    let peak = 0;
    const child = () => slots.run(capacity, async () => {
      active++;
      peak = Math.max(peak, active);
      await slots.run(capacity, async () => { await Promise.resolve(); });
      active--;
    });
    await slots.run(capacity, () => Promise.all([child(), child(), child()]));
    assert.equal(peak, capacity);
    assert.equal(slots.activeCount(), 0);
  }
});

test("a background child keeps its borrowed slot until it finishes", async () => {
  const slots = new GlobalAgentSlots();
  const gate = Promise.withResolvers<void>();
  let child: Promise<void> | undefined;
  await slots.run(1, async () => {
    child = slots.run(1, () => gate.promise);
  });
  assert.equal(slots.activeCount(), 1);
  const next = slots.run(1, async () => "next");
  gate.resolve();
  await child;
  assert.equal(await next, "next");
  assert.equal(slots.activeCount(), 0);
});

test("a call cancelled while waiting for a process-wide slot leaves the queue to the next", async () => {
  const slots = new GlobalAgentSlots();
  let release: (() => void) | undefined;
  const holder = slots.run(1, () => new Promise<void>((resolve) => {
    release = resolve;
  }));
  const controller = new AbortController();
  const cancelled = slots.run(1, async () => "never", { signal: controller.signal });
  const next = slots.run(2, async () => "next");

  controller.abort(new Error("cancelled while waiting"));
  await assert.rejects(cancelled, /cancelled while waiting/);
  // The cancelled first waiter no longer holds back the one behind it, which fits under its own capacity of 2.
  assert.equal(await next, "next");
  release?.();
  await holder;
  assert.equal(slots.activeCount(), 0);
});
