import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { createBudget, WorkflowBudgetExceededError } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import {
  runClassifier,
  WorkflowClassifierError,
  WorkflowClassifierUnavailableError,
} from "../.pi/extensions/pi-workflow-engine/src/classify.ts";
import { createWorkflowUsageRecorder } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import type { CreateAgentSession, RunContext } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import type { AgentRetryScheduler } from "../.pi/extensions/pi-workflow-engine/src/agent-retry.ts";
import { parallel, type FanOutReporterFactory } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { createProgress, createRunContext, createTextSession } from "./agent-runner-fixtures.ts";

type ClassifierRegistry = Pick<ModelRegistry, "find" | "classify" | "getAvailableOfType" | "getModelOfType">;
type ClassifierModelRef = Parameters<ModelRegistry["classify"]>[0];

const JEV = { type: "classifier", provider: "typesafe", id: "jev-latest", name: "Jev", api: "typesafe-classifier", input: ["text"], contextWindow: 8192 } as unknown as ClassifierModelRef;
const CLEF = { ...JEV, provider: "cloudflare-workers-ai", id: "@cf/cloudflare/clef" } as ClassifierModelRef;

const CONTEXT: ClassifierContext = {
  state: { finding: "Null dereference in parser" },
  questions: { duplicate: { type: "bool", instructions: "Is this a duplicate?", criteria: { true: "Same defect", false: "Different defect" } } },
};

function classifierResult(overrides: Partial<ClassifierResult> = {}): ClassifierResult {
  return {
    api: "typesafe-classifier",
    provider: "typesafe",
    model: "jev-latest",
    answers: { duplicate: { type: "bool", probability: 0.9 } },
    usage: { input: 30, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 34, cost: { input: 0.001, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.0015 } },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  } as ClassifierResult;
}

function classifierRun(input: {
  readonly available?: readonly ClassifierModelRef[];
  readonly result?: ClassifierResult;
  readonly budget?: number;
  readonly agentTimeoutMs?: number;
  readonly classify?: ClassifierRegistry["classify"];
  readonly progress?: ReturnType<typeof createProgress>;
  readonly retryScheduler?: AgentRetryScheduler;
} = {}): { rc: RunContext; usage: ReturnType<typeof createWorkflowUsageRecorder>; classified: ClassifierModelRef[]; lookups: () => number } {
  const classified: ClassifierModelRef[] = [];
  let lookups = 0;
  const registry: ClassifierRegistry = {
    find: () => undefined,
    async getAvailableOfType() {
      lookups += 1;
      return (input.available ?? [JEV]) as never;
    },
    getModelOfType: ((_type: string, provider: string, id: string) =>
      [JEV, CLEF].find((model) => model.provider === provider && model.id === id)) as ClassifierRegistry["getModelOfType"],
    async classify(model, context, options) {
      classified.push(model);
      return input.classify ? await input.classify(model, context, options) : input.result ?? classifierResult();
    },
  };
  const usage = createWorkflowUsageRecorder();
  const createSession: CreateAgentSession = async () => createTextSession();
  const rc: RunContext = {
    ...createRunContext({
      createSession,
      usage,
      budget: createBudget(input.budget ?? null, usage),
      agentTimeoutMs: input.agentTimeoutMs,
      progress: input.progress,
      // A retry backs off at once, by half its ceiling.
      retryScheduler: input.retryScheduler ?? { async sleep() {}, random: () => 0.5 },
    }),
    createSession,
    modelRegistry: registry,
    classifierRoutes: new Map(),
  };
  return { rc, usage, classified, lookups: () => lookups };
}

test("classify uses the first credentialed classifier and records its usage like an agent", async () => {
  const { rc, usage, classified } = classifierRun();

  const answers = await runClassifier(rc, CONTEXT, { phase: "Triage" });

  assert.deepEqual(answers, { duplicate: { type: "bool", probability: 0.9 } });
  assert.deepEqual(classified, [JEV]);
  const [agent] = usage.snapshot().agents;
  assert.equal(agent?.label, "classify:typesafe/jev-latest");
  assert.equal(agent?.phase, "Triage");
  assert.equal(agent?.usage.output, 4);
  assert.equal(rc.budget.spent(), 4);
});

test("classify resolves an explicit provider/id and rejects unknown refs or a host without classifiers", async () => {
  const explicit = classifierRun();
  await runClassifier(explicit.rc, CONTEXT, { model: "cloudflare-workers-ai/@cf/cloudflare/clef", label: "dedup" });
  assert.deepEqual(explicit.classified, [CLEF]);
  assert.equal(explicit.usage.snapshot().agents[0]?.label, "dedup");
  // An untyped script may label a call with its index.
  await runClassifier(explicit.rc, CONTEXT, { model: "cloudflare-workers-ai/@cf/cloudflare/clef", label: 3 as unknown as string });
  assert.equal(explicit.usage.snapshot().agents[1]?.label, "3");

  await assert.rejects(() => runClassifier(explicit.rc, CONTEXT, { model: "jev-latest" }), WorkflowClassifierUnavailableError);
  await assert.rejects(() => runClassifier(classifierRun({ available: [] }).rc, CONTEXT), /No classifier model has working credentials/);
  await assert.rejects(
    () => runClassifier(createRunContext({ createSession: async () => createTextSession() }), CONTEXT),
    WorkflowClassifierUnavailableError,
  );
});

test("a failed classifier call still counts its usage, and a spent budget stops the call before it starts", async () => {
  const failed = classifierRun({ result: classifierResult({ stopReason: "error", errorMessage: "rate limited", answers: {} }) });
  await assert.rejects(() => runClassifier(failed.rc, CONTEXT), (error: unknown) =>
    error instanceof WorkflowClassifierError && /classifier error: rate limited/.test(error.message));
  // The transient failure was asked again once, and both responses count.
  assert.equal(failed.classified.length, 2);
  assert.equal(failed.usage.snapshot().totals.output, 8);

  const spent = classifierRun({ budget: 4 });
  await runClassifier(spent.rc, CONTEXT);
  await assert.rejects(() => runClassifier(spent.rc, CONTEXT), WorkflowBudgetExceededError);
  assert.equal(spent.classified.length, 1);
});

test("a stalled classifier gives its concurrency slot back at the per-agent timeout", async () => {
  const stalled = classifierRun({
    agentTimeoutMs: 20,
    classify: (_model, _context, options) =>
      new Promise((resolve) => {
        options?.signal?.addEventListener("abort", () => resolve(classifierResult({ stopReason: "aborted", answers: {} })), { once: true });
      }),
  });

  await assert.rejects(() => runClassifier(stalled.rc, CONTEXT, { label: "slow" }), /slow: classifier timed out after 20ms/);
});

test("a model preference list uses the first ref with working credentials", async () => {
  const run = classifierRun({ available: [CLEF] });
  await runClassifier(run.rc, CONTEXT, { model: ["typesafe/jev-latest", "cloudflare-workers-ai/@cf/cloudflare/clef"] });
  assert.deepEqual(run.classified, [CLEF]);

  await assert.rejects(() => runClassifier(classifierRun({ available: [] }).rc, CONTEXT, { model: ["typesafe/jev-latest"] }), WorkflowClassifierUnavailableError);
});

test("a run resolves each classifier route once, however many calls use it", async () => {
  const run = classifierRun();
  const route = ["typesafe/jev-latest", "openrouter/~typesafe/jev-latest"];
  await Promise.all([runClassifier(run.rc, CONTEXT, { model: route }), runClassifier(run.rc, CONTEXT, { model: route }), runClassifier(run.rc, CONTEXT)]);

  assert.equal(run.classified.length, 3);
  // One lookup for the preference list and one for the default route.
  assert.equal(run.lookups(), 2);
});

test("classifier failures are attributed, counted, and logged once per code, so a fallback is not a script error", async () => {
  const progress = createProgress();
  const { rc } = classifierRun({ result: classifierResult({ stopReason: "error", errorMessage: "400 invalid question schema" }), progress });
  const reportFanOut: FanOutReporterFactory = (call) => rc.diagnostics.openFanOut(call, progress);

  const results = await parallel([() => runClassifier(rc, CONTEXT), () => runClassifier(rc, CONTEXT)], { reportFanOut });

  assert.deepEqual(results, [null, null]);
  // A failure pi-ai would not retry is not asked again.
  assert.deepEqual(progress.events.filter((event) => event.startsWith("log:")), [
    "log:classify failed: classify:typesafe/jev-latest: classifier error: 400 invalid question schema",
  ]);
  const { counts } = rc.diagnostics.snapshot();
  assert.equal(counts.classifierFailures, 2);
  assert.equal(counts.nullSlots, 2);
  assert.equal(counts.scriptErrors, 0);
});

test("a transient classifier failure is asked again once, after a jittered backoff slept outside the slot", async () => {
  const progress = createProgress();
  const delays: number[] = [];
  const slotFreeDuringBackoff: boolean[] = [];
  let calls = 0;
  const run: ReturnType<typeof classifierRun> = classifierRun({
    progress,
    classify: async () => {
      calls++;
      return calls === 1 ? classifierResult({ stopReason: "error", errorMessage: "503 service unavailable", answers: {} }) : classifierResult();
    },
    retryScheduler: {
      async sleep(delayMs) {
        delays.push(delayMs);
        // The run's only slot is free while the classifier backs off, so another call can take it.
        let ran = false;
        await Promise.race([run.rc.semaphore.run(async () => { ran = true; }), new Promise((resolve) => setTimeout(resolve, 50))]);
        slotFreeDuringBackoff.push(ran);
      },
      random: () => 0.25,
    },
  });

  const answers = await runClassifier(run.rc, CONTEXT);

  assert.deepEqual(answers, { duplicate: { type: "bool", probability: 0.9 } });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [250]);
  assert.deepEqual(slotFreeDuringBackoff, [true]);
  assert.ok(progress.events.includes("log:classify:typesafe/jev-latest: transient classifier failure; retry 1/1 in 250ms"));
  assert.deepEqual(run.rc.diagnostics.snapshot().warnings, { classify_retry: 1 });
  assert.equal(run.rc.diagnostics.snapshot().counts.classifierFailures, 0);
});

test("a host with no classifier configured is a warning, not lost work, so probing for one never degrades a run", async () => {
  const progress = createProgress();
  const { rc } = classifierRun({ available: [], progress });
  const reportFanOut: FanOutReporterFactory = (call) => rc.diagnostics.openFanOut(call, progress);

  const results = await parallel([() => runClassifier(rc, CONTEXT), () => runClassifier(rc, CONTEXT)], { reportFanOut });

  assert.deepEqual(results, [null, null]);
  assert.deepEqual(progress.events.filter((event) => event.startsWith("log:")), [
    "log:classify failed: No classifier model has working credentials. Configure one (for example TypeSafe Jev via OpenRouter) or pass { model: \"provider/id\" }.",
  ]);
  const { counts, warnings } = rc.diagnostics.snapshot();
  assert.equal(counts.classifierFailures, 0);
  assert.equal(counts.scriptErrors, 0);
  assert.equal(warnings.classifier_unavailable, 2);
});

test("a classifier call the budget refused counts as a budget refusal", async () => {
  const progress = createProgress();
  const spent = classifierRun({ budget: 4, progress });
  await runClassifier(spent.rc, CONTEXT);

  const error = await runClassifier(spent.rc, CONTEXT).then(() => undefined, (failure: unknown) => failure);

  assert.ok(error instanceof WorkflowBudgetExceededError);
  assert.equal(spent.rc.diagnostics.isReported(error), true);
  assert.equal(spent.rc.diagnostics.snapshot().counts.refusedBudget, 1);
  assert.equal(spent.rc.diagnostics.snapshot().counts.classifierFailures, 0);
  assert.ok(progress.events.includes("log:budget exhausted (spent 4 of 4); refusing further agents"));
});
