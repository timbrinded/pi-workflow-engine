import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowAgentLimiter, WorkflowRunawayLoopError } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import { WorkflowAbortError } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import { RUNAWAY_REFUSAL_LIMIT, type CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { runWorkflowWithContext, type WorkflowContextOptions } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { ProgressTracker } from "../.pi/extensions/pi-workflow-engine/src/progress.ts";
import type { LoadedWorkflow, WorkflowApi, WorkflowRef } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { createRunContext, createTextSession } from "./agent-runner-fixtures.ts";

const TEXT_SESSION: CreateAgentSession = async () => createTextSession();

function tracker(): ProgressTracker {
  return new ProgressTracker({ hasUI: false } as unknown as ExtensionContext, "runaway", "runaway-run");
}

function workflowModule(name: string, run: (api: WorkflowApi) => Promise<unknown>): LoadedWorkflow {
  return { meta: { name, description: "" }, default: run, source: { kind: "fingerprint", fingerprint: `runaway-test:${name}` } };
}

/** A run context whose `stopRun` aborts its own signal and whose `runSignal` is that signal, as the engine wires a top-level run. */
function stoppableRun(maxAgents: number) {
  const controller = new AbortController();
  const progress = tracker();
  const rc = createRunContext({
    createSession: TEXT_SESSION,
    progress,
    signal: controller.signal,
    agentLimiter: new WorkflowAgentLimiter(maxAgents),
  });
  rc.stopRun = (reason) => controller.abort(reason);
  rc.runSignal = controller.signal;
  const opts = (resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>): WorkflowContextOptions => ({
    abortController: controller,
    submissionLimit: 4,
    resolveWorkflow,
    depth: 0,
    progressPrefix: "",
  });
  return { controller, progress, rc, opts };
}

async function failure(run: Promise<unknown>): Promise<unknown> {
  return await run.then(
    () => assert.fail("expected the run to fail"),
    (error: unknown) => error,
  );
}

test("a loop that swallows refusals is stopped as a runaway loop instead of spinning forever", async () => {
  const { rc, progress, opts } = stoppableRun(1);
  let calls = 0;
  const mod = workflowModule("swallow-loop", async (api) => {
    const found: string[] = [];
    while (found.length < 5) {
      calls++;
      try {
        found.push(await api.agent("find one more", { label: "find", tools: [] }));
      } catch {
        // Retrying a refused call: the bug the runaway stop exists for.
      }
    }
    return found;
  });

  const error = await failure(runWorkflowWithContext(rc, progress, mod, "", opts()));

  assert.ok(error instanceof WorkflowRunawayLoopError, String(error));
  assert.equal(error.code, "WORKFLOW_RUNAWAY_LOOP");
  assert.equal(error.refusals, RUNAWAY_REFUSAL_LIMIT);
  // One admitted call, then the refusals; the stop closes the script's scope, so it parks on the last refusal.
  assert.equal(calls, RUNAWAY_REFUSAL_LIMIT + 1);
  assert.ok(progress.snapshot().logs.some((line) => line.startsWith("Stopped the workflow: 10000 agent() calls in a row were refused")));
});

test("a refusal loop over api.parallel ends when the runaway stop turns its fan-out fatal", async () => {
  const { rc, progress, opts } = stoppableRun(2);
  const mod = workflowModule("parallel-loop", async (api) => {
    const found: unknown[] = [];
    while (found.length < 10) {
      const round = await api.parallel([() => api.agent("find", { label: "find", tools: [] })]);
      found.push(...round.filter((value) => value !== null));
    }
    return found;
  });

  const error = await failure(runWorkflowWithContext(rc, progress, mod, "", opts()));

  assert.ok(error instanceof WorkflowRunawayLoopError, String(error));
});

test("a refused call yields to the event loop, so a stop lands on a loop long before the runaway limit", async () => {
  const { controller, rc, progress, opts } = stoppableRun(1);
  let refusals = 0;
  const mod = workflowModule("stoppable-loop", async (api) => {
    for (;;) {
      try {
        await api.agent("find", { label: "find", tools: [] });
      } catch {
        refusals++;
      }
    }
  });
  setTimeout(() => controller.abort(new Error("stopped by the user")), 5);

  const error = await failure(runWorkflowWithContext(rc, progress, mod, "", opts()));

  assert.match(String(error), /stopped by the user/);
  assert.ok(refusals > 0 && refusals < RUNAWAY_REFUSAL_LIMIT, `refusals: ${refusals}`);
});

test("a sub-workflow that swallows refusals is stopped too, and its parked loop does not hold the run", async () => {
  const { rc, progress, opts } = stoppableRun(1);
  const child = workflowModule("child-loop", async (api) => {
    for (;;) {
      try {
        await api.agent("find", { label: "child:find", tools: [] });
      } catch {
        // Swallowed, as in the parent test.
      }
    }
  });
  const parent = workflowModule("parent", async (api) => await api.workflow("child-loop"));

  const started = performance.now();
  const error = await failure(runWorkflowWithContext(rc, progress, parent, "", opts(async () => child)));

  assert.ok(error instanceof WorkflowRunawayLoopError, String(error));
  assert.ok(performance.now() - started < 10_000);
});

test("a sub-workflow whose own scope aborted while the run carries on still sees its calls reject and ends", async () => {
  const { rc, progress, opts } = stoppableRun(4);
  const child = workflowModule("child-fatal", async (api) => {
    try {
      // A fatal fan-out failure aborts the child's own controller, not the run.
      await api.parallel([async () => { throw new WorkflowAbortError("child gave up"); }]);
    } catch {
      // Swallowed; the next call must still settle (reject) rather than park the child forever.
    }
    return await api.agent("after", { label: "child:after", tools: [] }).then(() => "ran", () => "rejected");
  });
  const parent = workflowModule("parent", async (api) => {
    try {
      return await api.workflow("child-fatal");
    } catch {
      return "child failed";
    }
  });

  const result = await runWorkflowWithContext(rc, progress, parent, "", opts(async () => child));

  assert.equal(result, "child failed");
});
