import assert from "node:assert/strict";
import { test } from "bun:test";
import { Type } from "typebox";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowAgentLimiter, WorkflowAgentLimitError } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import { WorkflowBudgetExceededError, type WorkflowBudget } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { WorkflowAbortError } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import { bindParallel, bindPipeline, Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { runWorkflowWithContext, type WorkflowContextOptions } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { ProgressTracker } from "../.pi/extensions/pi-workflow-engine/src/progress.ts";
import { WorkflowProviderUsageLimitError } from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import { describeScriptErrorSite, RunDiagnostics, type ScriptErrorOutput } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import type { LoadedWorkflow, WorkflowModule, WorkflowRef } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { assistantTextMessage, createAgentRunnerSession, createRunContext, createTextSession, runAgent } from "./agent-runner-fixtures.ts";

function diagnosticsFor(semaphore = new Semaphore(2)): RunDiagnostics {
  return new RunDiagnostics({ semaphore });
}

function capture(locate?: ScriptErrorOutput["locate"]): ScriptErrorOutput & { readonly logs: string[] } {
  const logs: string[] = [];
  return { logs, log: (message) => logs.push(message), locate };
}

function tracker(): ProgressTracker {
  return new ProgressTracker({ hasUI: false } as unknown as ExtensionContext, "diagnostics", "diagnostics-run");
}

function workflowModule(name: string, run: WorkflowModule["default"], extra: Partial<LoadedWorkflow> = {}): LoadedWorkflow {
  return {
    meta: { name, description: "" },
    default: run,
    source: { kind: "fingerprint", fingerprint: `run-diagnostics-test:${name}:${run.toString()}` },
    ...extra,
  };
}

function contextOpts(resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>): WorkflowContextOptions {
  return { abortController: new AbortController(), submissionLimit: 16, resolveWorkflow, depth: 0, progressPrefix: "" };
}

const TEXT_SESSION: CreateAgentSession = async () => createTextSession();

test("a fan-out logs each distinct script error once with the slots that threw it and keeps an example", async () => {
  const diagnostics = diagnosticsFor();
  const out = capture();

  const results = await bindPipeline({ reportFanOut: (call) => diagnostics.openFanOut(call, out) })(
    [0, 1, 2],
    async (item) => item,
    async () => {
      throw new TypeError("found.items is undefined");
    },
  );

  assert.deepEqual(results, [null, null, null]);
  assert.deepEqual(out.logs, ["pipeline item indexes 0, 1, 2 stage 2 threw TypeError: found.items is undefined"]);
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.counts.scriptErrors, 3);
  assert.equal(snapshot.counts.nullSlots, 3);
  assert.deepEqual(snapshot.scriptErrors, [
    { kind: "pipeline", indexes: [0, 1, 2], count: 3, stage: 2, name: "TypeError", message: "found.items is undefined" },
  ]);
});

test("engine-reported failures are null slots but not script errors; a thrown primitive is a script error", async () => {
  const diagnostics = diagnosticsFor();
  const out = capture();
  const reported = new Error("agent failed");
  diagnostics.markReported(reported);

  const results = await bindParallel({ reportFanOut: (call) => diagnostics.openFanOut(call, out) })([
    async () => {
      throw reported;
    },
    async () => {
      throw "plain failure";
    },
  ]);

  assert.deepEqual(results, [null, null]);
  assert.deepEqual(out.logs, ["parallel slot index 1 threw plain failure"]);
  assert.equal(diagnostics.isReported("plain failure"), false);
  assert.deepEqual(diagnostics.snapshot().counts, {
    scriptErrors: 1,
    nullSlots: 2,
    undefinedSlots: 0,
    refusedBudget: 0,
    refusedLimit: 0,
    refusedUsageLimit: 0,
    refusedAllotment: 0,
    stoppedAtBudget: 0,
    classifierFailures: 0,
    subWorkflowFailures: 0,
    unlistedFailures: 0,
    journaledCalls: 0,
    unjournaledCalls: 0,
    unverifiedCalls: 0,
    untrustableCalls: 0,
  });
});

test("settled mode still reports script errors but leaves no null slots", async () => {
  const diagnostics = diagnosticsFor();
  const out = capture();

  await bindParallel({ reportFanOut: (call) => diagnostics.openFanOut(call, out) })(
    [async () => { throw new RangeError("bad index"); }],
    { settled: true },
  );

  assert.deepEqual(out.logs, ["parallel slot index 0 threw RangeError: bad index"]);
  assert.equal(diagnostics.snapshot().counts.scriptErrors, 1);
  assert.equal(diagnostics.snapshot().counts.nullSlots, 0);
});

test("slots that resolve to undefined are counted and named once per fan-out", async () => {
  const diagnostics = diagnosticsFor();
  const out = capture();
  const parallel = bindParallel({ reportFanOut: (call) => diagnostics.openFanOut(call, out) });

  await parallel([async () => undefined, async () => 1, async () => undefined]);

  assert.deepEqual(out.logs, ["parallel: 2 of 3 slots resolved to undefined; check for a missing return"]);
  assert.equal(diagnostics.snapshot().counts.undefinedSlots, 2);
  assert.equal(diagnostics.snapshot().counts.nullSlots, 0);
});

test("a script-error locator places fan-out errors on a script line; a failing locator leaves them unlocated", async () => {
  const diagnostics = diagnosticsFor();
  const located = capture(() => ({ line: 41, column: 7 }));
  const broken = capture(() => {
    throw new Error("locator failure");
  });

  await bindParallel({ reportFanOut: (call) => diagnostics.openFanOut(call, located) })([
    async () => { throw new TypeError("first"); },
  ]);
  await bindParallel({ reportFanOut: (call) => diagnostics.openFanOut(call, broken) })([
    async () => { throw new TypeError("second"); },
  ]);

  assert.deepEqual(located.logs, ["parallel slot index 0 threw TypeError: first at script line 41"]);
  assert.deepEqual(broken.logs, ["parallel slot index 0 threw TypeError: second"]);
  assert.deepEqual(diagnostics.snapshot().scriptErrors, [
    { kind: "parallel", indexes: [0], count: 1, line: 41, name: "TypeError", message: "first" },
    { kind: "parallel", indexes: [0], count: 1, name: "TypeError", message: "second" },
  ]);
});

test("a script-line quoter keeps the failing line beside its example; a failing quoter keeps none", async () => {
  const diagnostics = diagnosticsFor();
  const quoted = { ...capture(() => ({ line: 4 })), quote: (location: { readonly line: number }) => `at script line ${location.line}: return x.y;` };
  const broken = {
    ...capture(() => ({ line: 9 })),
    quote: () => {
      throw new Error("quoter failure");
    },
  };

  await bindParallel({ reportFanOut: (call) => diagnostics.openFanOut(call, quoted) })([
    async () => { throw new TypeError("first"); },
  ]);
  await bindParallel({ reportFanOut: (call) => diagnostics.openFanOut(call, broken) })([
    async () => { throw new TypeError("second"); },
  ]);

  assert.deepEqual(diagnostics.snapshot().scriptErrors, [
    { kind: "parallel", indexes: [0], count: 1, line: 4, name: "TypeError", message: "first", excerpt: "at script line 4: return x.y;" },
    { kind: "parallel", indexes: [0], count: 1, line: 9, name: "TypeError", message: "second" },
  ]);
});

test("the run keeps at most three distinct script error examples", async () => {
  const diagnostics = diagnosticsFor();
  const parallel = bindParallel({ reportFanOut: (call) => diagnostics.openFanOut(call, capture()) });

  await parallel(["a", "b", "a", "c", "d"].map((message) => async () => {
    throw new TypeError(message);
  }));

  assert.deepEqual(diagnostics.snapshot().scriptErrors.map((example) => example.message), ["a", "b", "c"]);
  assert.equal(diagnostics.snapshot().counts.scriptErrors, 5);
});

test("refusals are counted every time but logged once per run", () => {
  const diagnostics = diagnosticsFor();
  const out = capture();

  assert.equal(diagnostics.recordRefusal(new WorkflowBudgetExceededError(100, 120), out), true);
  assert.equal(diagnostics.recordRefusal(new WorkflowBudgetExceededError(100, 130), out), true);
  assert.equal(diagnostics.recordRefusal(new WorkflowAgentLimitError(4), out), true);
  assert.equal(diagnostics.recordRefusal(new WorkflowAgentLimitError(4), out), true);
  assert.equal(diagnostics.recordRefusal(new Error("not a refusal"), out), false);

  assert.deepEqual(out.logs, [
    "budget exhausted (spent 120 of 100); refusing further agents",
    "agent limit of 4 reached; refusing further agents",
  ]);
  assert.equal(diagnostics.snapshot().counts.refusedBudget, 2);
  assert.equal(diagnostics.snapshot().counts.refusedLimit, 2);
});

test("a sub-workflow allotment's refusals and agents the budget stopped count apart from the run's refusals", () => {
  const diagnostics = diagnosticsFor();
  const out = capture();

  assert.equal(diagnostics.recordRefusal(new WorkflowBudgetExceededError(1_000, 700, { reserved: 300, stopped: true }), out), true);
  assert.equal(diagnostics.recordRefusal(new WorkflowBudgetExceededError(1_000, 720, { reserved: 300 }), out), true);
  assert.equal(diagnostics.recordRefusal(new WorkflowBudgetExceededError(50, 60, { scope: "sub-workflow" }), out), true);
  assert.equal(diagnostics.recordRefusal(new WorkflowAgentLimitError(2, true), out), true);
  assert.equal(diagnostics.recordRefusal(new WorkflowBudgetExceededError(100, 120, { scope: "agent" }), out), false);

  // The run's budget line says what reserve: true agents still hold, so "spent 700 of 1000" does not read as room.
  assert.equal(out.logs[0], "budget exhausted (spent 700 of 1000, 300 reserved for reserve: true agents); refusing further agents");
  const counts = diagnostics.snapshot().counts;
  assert.deepEqual(
    [counts.stoppedAtBudget, counts.refusedBudget, counts.refusedAllotment, counts.refusedLimit],
    [1, 1, 2, 0],
  );
});

test("only warning kinds that occurred appear in the snapshot", () => {
  const diagnostics = diagnosticsFor();
  assert.deepEqual(diagnostics.snapshot().warnings, {});

  diagnostics.warn("schema_reprompt");
  diagnostics.warn("schema_reprompt");
  diagnostics.warn("journal_write_failed");

  assert.deepEqual(diagnostics.snapshot().warnings, { schema_reprompt: 2, journal_write_failed: 1 });
});

test("timing reports wall time, summed agent time, the slowest agents, peak concurrency, queue wait p95 and its total", () => {
  let now = 1_000;
  const waits = Array.from({ length: 20 }, (_, index) => index * 10);
  const diagnostics = new RunDiagnostics({
    semaphore: { stats: () => ({ capacity: 8, peakActive: 6, queueWaitsMs: waits }) },
    now: () => now,
  });

  for (const [label, durationMs] of [["find:a", 300], ["synth", 900], ["find:b", 100], ["verify", 500]] as const) {
    diagnostics.recordAgentTime(label, durationMs);
  }
  now = 61_000;

  assert.deepEqual(diagnostics.snapshot().timing, {
    wallMs: 60_000,
    agentMs: 1_800,
    peakConcurrency: 6,
    concurrencyCap: 8,
    queueWaitP95Ms: 180,
    queueWaitMs: 1_900,
    slowestAgents: [
      { label: "synth", durationMs: 900 },
      { label: "verify", durationMs: 500 },
      { label: "find:a", durationMs: 300 },
    ],
  });
});

test("a non-string prompt fails its own row with code script and is marked reported", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress });

  const error = await runAgent(rc, undefined as unknown as string, { label: "typo" }).then(
    () => undefined,
    (failure: unknown) => failure,
  );

  assert.match(String(error), /agent\(\) prompt must be a string; received undefined/);
  assert.equal(rc.diagnostics.isReported(error), true);
  const rows = progress.snapshot().phases.flatMap((phase) => phase.agents);
  assert.deepEqual(rows.map((row) => [row.label, row.status, row.errorCode]), [["typo", "failed", "script"]]);
  assert.ok(progress.snapshot().logs.some((line) => line.startsWith("typo failed: agent() prompt must be a string")));
});

test("an unanswerable schema fails its own row with code script before any session starts", async () => {
  let sessions = 0;
  const progress = tracker();
  const rc = createRunContext({
    createSession: async () => {
      sessions++;
      return createTextSession();
    },
    progress,
  });

  const error = await runAgent(rc, "list the files", { label: "list", schema: Type.Array(Type.String()) }).then(
    () => undefined,
    (failure: unknown) => failure,
  );

  assert.ok(error instanceof TypeError);
  assert.match(error.message, /agent\(\) schema root must be Type\.Object\(\{ \.\.\. \}\), not an array schema/);
  assert.equal(rc.diagnostics.isReported(error), true);
  assert.equal(sessions, 0);
  const rows = progress.snapshot().phases.flatMap((phase) => phase.agents);
  assert.deepEqual(rows.map((row) => [row.label, row.status, row.errorCode]), [["list", "failed", "script"]]);
});

test("an option a script sets to null, or a false schema, is unset: the agent keeps its defaults and answers in text", async () => {
  for (const unset of [{ schema: null }, { schema: false }, { schema: null, tools: null, skills: null, model: null, maxTurns: null, label: null }]) {
    const seen: string[] = [];
    const session = createAgentRunnerSession({
      getLastAssistantText: () => "done",
      messages: [assistantTextMessage("done")],
      async prompt(text) { seen.push(text); },
    });
    const progress = tracker();
    const rc = createRunContext({ createSession: async () => ({ session }), progress });
    // An untyped script's `schema: wantJson ? Findings : null` reaches the engine as null.
    const options = JSON.parse(JSON.stringify(unset));
    const mod = workflowModule("unset", async (api) => await api.agent("list the files", options));

    assert.equal(await runWorkflowWithContext(rc, progress, mod, "", contextOpts()), "done");
    assert.deepEqual(seen, ["list the files"], "no final_answer instruction");
  }
});

test("a list option that is not a list of names fails its call as a script error before the agent starts", async () => {
  for (const [options, message] of [
    [{ tools: "read" }, "agent() tools must be an array of names; received string"],
    [{ skills: "review" }, "agent() skills must be an array of names; received string"],
    [{ toolHints: [1] }, "agent() toolHints must be an array of names; received an array with other values"],
  ] as const) {
    const progress = tracker();
    const rc = createRunContext({ createSession: async () => assert.fail("no agent should start"), progress });
    await assert.rejects(runAgent(rc, "list the files", { label: "list", ...JSON.parse(JSON.stringify(options)) }), { name: "TypeError", message });
    assert.deepEqual(progress.snapshot().phases.flatMap((phase) => phase.agents).map((row) => [row.label, row.errorCode]), [["list", "script"]]);
  }
});

test("a fan-out rejected for its arguments is a script error even when the script never awaits it", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress });
  const mod = workflowModule("misuse", async (api) => {
    const stage = JSON.parse("null");
    void api.pipeline(["a"], stage);
    void api.pipeline(["b"], stage);
    return await api.agent("summarise", { label: "summary" });
  });

  assert.equal(await runWorkflowWithContext(rc, progress, mod, "", contextOpts()), "done");

  const { counts, scriptErrors } = rc.diagnostics.snapshot();
  assert.equal(counts.scriptErrors, 2);
  assert.deepEqual(scriptErrors.map((site) => describeScriptErrorSite(site)), ["pipeline calls (×2)"]);
  const logged = progress.snapshot().logs.filter((line) => line.startsWith("pipeline call rejected: TypeError: api.pipeline() stage 1 is null"));
  assert.equal(logged.length, 1);
});

test("a fan-out rejected for its arguments that fails the run is counted as one script error", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress });
  const mod = workflowModule("misuse", async (api) => await api.parallel(JSON.parse("{}")));

  await assert.rejects(runWorkflowWithContext(rc, progress, mod, "", contextOpts()), /takes an array of functions; received an object/);

  assert.equal(rc.diagnostics.snapshot().counts.scriptErrors, 1);
});

test("calls that fail before they are queued are listed up to a cap, and past it only when their error is new", () => {
  const diagnostics = diagnosticsFor();
  const out = capture();
  const schema = new TypeError("bad schema");
  const listed = Array.from({ length: 120 }, () => diagnostics.listsRejection(schema, out)).filter(Boolean).length;

  assert.equal(listed, 100);
  assert.equal(diagnostics.listsRejection(new Error("model not found"), out), true);
  assert.equal(diagnostics.listsRejection(new Error("model not found"), out), false);
  assert.equal(diagnostics.snapshot().counts.unlistedFailures, 21);
  assert.equal(out.logs.length, 1);
});

test("a drop-in workflow whose default export is not async runs like an async one", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress });
  // A drop-in module loads without a type check.
  const run = (() => ({ labelled: 3 })) as unknown as WorkflowModule["default"];
  assert.deepEqual(await runWorkflowWithContext(rc, progress, workflowModule("plain", run), "", contextOpts()), { labelled: 3 });
});

test("an agent cut off by its run stopping gets the stopped code; a provider usage limit keeps its own", async () => {
  for (const [reason, code, log] of [
    [new WorkflowAbortError("Workflow stopped"), "stopped", "work stopped"],
    [new WorkflowProviderUsageLimitError({ stopReason: "error", providerMessage: "HTTP 429" }), "WORKFLOW_PROVIDER_USAGE_LIMIT", "work failed: HTTP 429"],
  ] as const) {
    const progress = tracker();
    const controller = new AbortController();
    const rc = createRunContext({
      createSession: async () => {
        controller.abort(reason);
        throw reason;
      },
      progress,
      signal: controller.signal,
    });

    await assert.rejects(runAgent(rc, "hello", { label: "work" }), (error) => error === reason);
    const rows = progress.snapshot().phases.flatMap((phase) => phase.agents);
    assert.deepEqual(rows.map((row) => [row.label, row.status, row.errorCode]), [["work", "failed", code]]);
    assert.ok(progress.snapshot().logs.includes(log), progress.snapshot().logs.join("\n"));
    assert.equal(rc.diagnostics.isReported(reason), true);
  }
});

test("budget refusals before queueing get no rows, are counted, and log once per run", async () => {
  const progress = tracker();
  const exhausted: WorkflowBudget = { total: 100, spent: () => 250, remaining: () => 0, reserve: () => 0, reserved: () => 0 };
  const rc = createRunContext({ createSession: TEXT_SESSION, progress, budget: exhausted });
  const mod = workflowModule("refused", async (api) =>
    await api.parallel([1, 2, 3].map((index) => () => api.agent("work", { label: `work:${index}` }))),
  );

  const result = await runWorkflowWithContext(rc, progress, mod, "", contextOpts());

  assert.deepEqual(result, [null, null, null]);
  assert.deepEqual(progress.snapshot().phases.flatMap((phase) => phase.agents), []);
  assert.deepEqual(progress.snapshot().logs.filter((line) => line.includes("budget")), [
    "budget exhausted (spent 250 of 100); refusing further agents",
  ]);
  const { counts } = rc.diagnostics.snapshot();
  assert.equal(counts.refusedBudget, 3);
  assert.equal(counts.nullSlots, 3);
  assert.equal(counts.scriptErrors, 0);
});

test("a budget refusal after queueing fails its row with the budget code and logs once", async () => {
  const progress = tracker();
  let checks = 0;
  // Passes the pre-queue check, then refuses inside the concurrency slot.
  const budget: WorkflowBudget = {
    total: 10,
    spent: () => 10,
    remaining: () => (checks++ === 0 ? 1 : 0),
    reserve: () => 0,
    reserved: () => 0,
  };
  const rc = createRunContext({ createSession: TEXT_SESSION, progress, budget });

  await assert.rejects(runAgent(rc, "work", { label: "late" }), WorkflowBudgetExceededError);

  const rows = progress.snapshot().phases.flatMap((phase) => phase.agents);
  assert.deepEqual(rows.map((row) => [row.label, row.status, row.errorCode]), [["late", "failed", "WORKFLOW_BUDGET_EXCEEDED"]]);
  assert.deepEqual(progress.snapshot().logs, ["budget exhausted (spent 10 of 10); refusing further agents"]);
  assert.equal(rc.diagnostics.snapshot().counts.refusedBudget, 1);
});

test("agent-limit refusals fail their rows with the limit code and log once per run", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress, agentLimiter: new WorkflowAgentLimiter(1) });
  const mod = workflowModule("limited", async (api) =>
    await api.parallel([1, 2, 3].map((index) => () => api.agent("work", { label: `work:${index}` }))),
  );

  const result = await runWorkflowWithContext(rc, progress, mod, "", contextOpts());

  assert.deepEqual(result, ["done", null, null]);
  const rows = progress.snapshot().phases.flatMap((phase) => phase.agents);
  assert.deepEqual(rows.map((row) => [row.status, row.errorCode]), [
    ["done", undefined],
    ["failed", "WORKFLOW_AGENT_LIMIT_EXCEEDED"],
    ["failed", "WORKFLOW_AGENT_LIMIT_EXCEEDED"],
  ]);
  assert.deepEqual(progress.snapshot().logs.filter((line) => line.includes("limit")), [
    "agent limit of 1 reached; refusing further agents",
  ]);
  assert.equal(progress.snapshot().logs.some((line) => line.includes("failed:")), false);
  const { counts } = rc.diagnostics.snapshot();
  assert.equal(counts.refusedLimit, 2);
  assert.equal(counts.scriptErrors, 0);
});

test("an agent failure inside api.parallel is a null slot, not a script error", async () => {
  const progress = tracker();
  const rc = createRunContext({
    createSession: async () => {
      throw new Error("session boom");
    },
    progress,
  });
  const mod = workflowModule("agent-failure", async (api) => await api.parallel([() => api.agent("work", { label: "work" })]));

  assert.deepEqual(await runWorkflowWithContext(rc, progress, mod, "", contextOpts()), [null]);

  const rows = progress.snapshot().phases.flatMap((phase) => phase.agents);
  assert.deepEqual(rows.map((row) => [row.status, row.errorCode]), [["failed", "error"]]);
  assert.ok(progress.snapshot().logs.includes("work failed: session boom"));
  assert.equal(progress.snapshot().logs.some((line) => line.includes("threw")), false);
  const { counts, timing } = rc.diagnostics.snapshot();
  assert.equal(counts.nullSlots, 1);
  assert.equal(counts.scriptErrors, 0);
  assert.deepEqual(timing.slowestAgents.map((agent) => agent.label), ["work"]);
});

test("a script error inside api.parallel is logged with its slot and counted", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress });
  const mod = workflowModule("script-bug", async (api) =>
    await api.parallel([
      async () => "ok",
      async () => {
        throw new TypeError("found.items is undefined");
      },
    ]),
  );

  assert.deepEqual(await runWorkflowWithContext(rc, progress, mod, "", contextOpts()), ["ok", null]);

  assert.ok(progress.snapshot().logs.includes("parallel slot index 1 threw TypeError: found.items is undefined"));
  assert.equal(rc.diagnostics.snapshot().counts.scriptErrors, 1);
});

test("a workflow's script-error locator maps its fan-out errors to a script line", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress });
  const mod = workflowModule(
    "located",
    async (api) => await api.pipeline([1], async () => {
      throw new TypeError("bad stage");
    }),
    { locateScriptError: () => ({ line: 12 }) },
  );

  await runWorkflowWithContext(rc, progress, mod, "", contextOpts());

  assert.ok(progress.snapshot().logs.includes("pipeline item index 0 stage 1 threw TypeError: bad stage at script line 12"));
});

test("a failed sub-workflow inside a fan-out is attributed to the child, not counted as a script error", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress, semaphore: new Semaphore(4) });
  const child = workflowModule("child", async () => {
    throw new TypeError("child bug");
  });
  const parent = workflowModule("parent", async (api) =>
    await api.parallel([() => api.workflow("child"), () => api.workflow("child")]),
  );

  assert.deepEqual(await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child)), [null, null]);

  assert.deepEqual(progress.snapshot().logs.filter((line) => line.includes("child")), ["workflow child failed: TypeError: child bug"]);
  const { counts } = rc.diagnostics.snapshot();
  assert.equal(counts.subWorkflowFailures, 2);
  assert.equal(counts.scriptErrors, 0);
  assert.equal(counts.nullSlots, 2);
});

test("a child's own fan-out script errors log under the child's namespace", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress });
  const child = workflowModule("child", async (api) =>
    await api.parallel([async () => {
      throw new TypeError("inner");
    }]),
  );
  const parent = workflowModule("parent", async (api) => await api.workflow("child"));

  assert.deepEqual(await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child)), [null]);

  assert.ok(progress.snapshot().logs.includes("child: parallel slot index 0 threw TypeError: inner"));
  assert.equal(rc.diagnostics.snapshot().counts.scriptErrors, 1);
  assert.equal(rc.diagnostics.snapshot().counts.subWorkflowFailures, 0);
});

test("a resumed run counts each call's journal outcome under a fixed key, keeping reason text as a transcript example", () => {
  const diagnostics = new RunDiagnostics({ semaphore: new Semaphore(1), resuming: true });
  diagnostics.recordResumeOutcome("find:1", { kind: "replayed" });
  diagnostics.recordResumeOutcome("find:2", { kind: "replayed" });
  diagnostics.recordResumeOutcome("verify:1", { kind: "invalidated", reason: "repository replay does not support tracked symbolic links: secrets/key.pem" });
  diagnostics.recordResumeOutcome("verify:2", { kind: "invalidated", reason: "repository replay does not support tracked submodules: vendor/lib" });
  diagnostics.recordResumeOutcome("judge", { kind: "invalidated", reason: "multiple cached entries match this agent call" });

  const snapshot = diagnostics.snapshot();
  assert.deepEqual(snapshot.resume, { replayed: 2, ambiguous: 1, "invalidated:unsupported-repository": 2 });
  // The first call of each key keeps its full reason for the transcript.
  assert.deepEqual(snapshot.resumeExamples, {
    ambiguous: "judge: multiple cached entries match this agent call",
    "invalidated:unsupported-repository": "verify:1: repository replay does not support tracked symbolic links: secrets/key.pem",
  });

  // A run that resumes nothing accounts nothing.
  const fresh = diagnosticsFor();
  fresh.recordResumeOutcome("find:1", { kind: "live-no-entry" });
  assert.equal(fresh.snapshot().resume, undefined);
});

test("calls with no resume policy keep up to five distinct label patterns for the transcript", () => {
  const diagnostics = diagnosticsFor();
  assert.equal(diagnostics.snapshot().unpolicied, undefined);
  for (const label of ["find:1", "find:2", "verify:1", "a", "b", "c"]) diagnostics.recordUnpoliciedCall(label);
  assert.deepEqual(diagnostics.snapshot().unpolicied, { calls: 6, labels: ["find:#", "verify:#", "a", "b", "c"], more: false });
  diagnostics.recordUnpoliciedCall("c");
  diagnostics.recordUnpoliciedCall("d");
  assert.deepEqual(diagnostics.snapshot().unpolicied, { calls: 8, labels: ["find:#", "verify:#", "a", "b", "c"], more: true });
});
