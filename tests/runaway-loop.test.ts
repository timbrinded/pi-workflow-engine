import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WorkflowAgentLimiter, WorkflowRunawayLoopError } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import { WorkflowAbortError } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { runWorkflowWithContext, type WorkflowContextOptions } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { ProgressTracker } from "../.pi/extensions/pi-workflow-engine/src/progress.ts";
import { RUNAWAY_LOOP_LIMIT } from "../.pi/extensions/pi-workflow-engine/src/runaway-watch.ts";
import type { LoadedWorkflow, WorkflowApi, WorkflowRef } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { createAgentRunnerSession, createRunContext, createTextSession } from "./agent-runner-fixtures.ts";

const TEXT_SESSION: CreateAgentSession = async () => createTextSession();

function tracker(): ProgressTracker {
  return new ProgressTracker({ hasUI: false } as unknown as ExtensionContext, "runaway", "runaway-run");
}

function workflowModule(name: string, run: (api: WorkflowApi) => Promise<unknown>): LoadedWorkflow {
  return { meta: { name, description: "" }, default: run, source: { kind: "fingerprint", fingerprint: `runaway-test:${name}` } };
}

/** A run context whose `stopRun` aborts its own signal and whose `runSignal` is that signal, as the engine wires a top-level run. */
function stoppableRun(maxAgents: number, createSession: CreateAgentSession = TEXT_SESSION) {
  const controller = new AbortController();
  const progress = tracker();
  const rc = createRunContext({
    createSession,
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
  assert.equal(error.calls, RUNAWAY_LOOP_LIMIT);
  // One admitted call, then the refusals, then as many again as a stopped script may still make, then the one that parks it.
  assert.equal(calls, 1 + RUNAWAY_LOOP_LIMIT + RUNAWAY_LOOP_LIMIT + 1);
  assert.ok(progress.snapshot().logs.some((line) => line.startsWith("Stopped the workflow: 10000 calls in a row started no agent")));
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
        if (!api.signal?.aborted) refusals++;
      }
    }
  });
  setTimeout(() => controller.abort(new Error("stopped by the user")), 5);

  const error = await failure(runWorkflowWithContext(rc, progress, mod, "", opts()));

  assert.match(String(error), /stopped by the user/);
  assert.ok(refusals > 0 && refusals < RUNAWAY_LOOP_LIMIT, `refusals: ${refusals}`);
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

/** A session whose prompt runs until the session is aborted, as a long agent does. */
const HANGING_SESSION: CreateAgentSession = async () => {
  let release = (): void => {};
  return {
    session: createAgentRunnerSession({
      prompt: () => new Promise<void>((resolve) => { release = resolve; }),
      async abort() {
        release();
      },
    }),
  };
};

function rows(progress: ProgressTracker) {
  return progress.snapshot().phases.flatMap((phase) => phase.agents);
}

test("a retried call with a schema no agent can answer yields, so a stop lands on the loop", async () => {
  const { controller, rc, progress, opts } = stoppableRun(4);
  let attempts = 0;
  const mod = workflowModule("bad-schema-loop", async (api) => {
    for (;;) {
      if (!api.signal?.aborted) attempts++;
      try {
        await api.agent("list files", { label: "list", tools: [], schema: Type.Array(Type.String()) });
      } catch {
        // Retried as if the agent had failed on its own.
      }
    }
  });
  setTimeout(() => controller.abort(new Error("stopped by the user")), 5);

  const error = await failure(runWorkflowWithContext(rc, progress, mod, "", opts()));

  assert.match(String(error), /stopped by the user/);
  assert.ok(attempts > 0 && attempts < RUNAWAY_LOOP_LIMIT, `attempts: ${attempts}`);
});

test("one fan-out over more items than the run admits completes with null slots instead of a runaway stop", async () => {
  const { rc, progress, opts } = stoppableRun(1);
  const items = Array.from({ length: RUNAWAY_LOOP_LIMIT + 10 }, (_, index) => index);
  const mod = workflowModule("wide-fan-out", async (api) =>
    await api.pipeline(items, (item) => api.agent(`check ${item}`, { label: "check", tools: [] })),
  );

  const result = await runWorkflowWithContext(rc, progress, mod, "", opts());

  assert.ok(Array.isArray(result));
  assert.equal(result.length, items.length);
  assert.equal(result.filter((value) => value === null).length, items.length - 1);
  assert.equal(rc.diagnostics.snapshot().warnings.runaway_loop, undefined);
});

test("a fan-out slot that retries refused calls is stopped as a runaway loop", async () => {
  const { rc, progress, opts } = stoppableRun(1);
  const mod = workflowModule("slot-loop", async (api) =>
    await api.parallel([async () => {
      for (;;) {
        try {
          await api.agent("find", { label: "find", tools: [] });
        } catch {
          // A retry inside one slot is a loop, however the fan-out counts its first refusal.
        }
      }
    }]),
  );

  const error = await failure(runWorkflowWithContext(rc, progress, mod, "", opts()));

  assert.ok(error instanceof WorkflowRunawayLoopError, String(error));
  assert.equal(rc.diagnostics.snapshot().warnings.runaway_loop, 1);
});

test("a loop that swallows fan-out failures parks once its run stopped, so the event loop keeps running", async () => {
  const { rc, progress, opts } = stoppableRun(1);
  let roundsAfterStop = 0;
  const mod = workflowModule("swallow-fan-out", async (api) => {
    for (;;) {
      if (api.signal?.aborted) roundsAfterStop++;
      try {
        await api.parallel([() => api.agent("find", { label: "find", tools: [] })]);
      } catch {
        // Each fan-out of a stopped run comes back here too, until the script has made too many of them.
      }
    }
  });

  const error = await failure(runWorkflowWithContext(rc, progress, mod, "", opts()));
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.ok(error instanceof WorkflowRunawayLoopError, String(error));
  assert.equal(roundsAfterStop, RUNAWAY_LOOP_LIMIT);
});

test("a fan-out an abandoned script never awaited does not reject unhandled once its run stopped", async () => {
  const { controller, rc, progress, opts } = stoppableRun(4, HANGING_SESSION);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const mod = workflowModule("abandoned-fan-out", async (api) => {
      const audits = api.parallel([() => api.agent("deep audit", { label: "audit", tools: [] })]);
      try {
        await api.agent("quick check", { label: "quick", tools: [] });
      } catch {
        // The stop: carry on to the fan-out, which the abandoned script never reaches.
      }
      return await audits;
    });
    setTimeout(() => controller.abort(new Error("stopped by the user")), 20);

    const error = await failure(runWorkflowWithContext(rc, progress, mod, "", opts()));
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    assert.match(String(error), /stopped by the user/);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("an agent the runaway stop cuts off is stopped, not failed with the loop's code", async () => {
  const { rc, progress, opts } = stoppableRun(1, HANGING_SESSION);
  const mod = workflowModule("loop-beside-agent", async (api) => {
    const audit = api.agent("deep audit", { label: "audit", tools: [] });
    // Loop only once the audit holds the run's one agent, so every later call is refused before it queues.
    while (api.agents.remaining() > 0) await new Promise((resolve) => setTimeout(resolve, 1));
    for (;;) {
      try {
        await api.agent("find", { label: "find", tools: [] });
      } catch {
        // Refused: the one admitted agent is still running.
      }
    }
    return await audit;
  });

  const error = await failure(runWorkflowWithContext(rc, progress, mod, "", opts()));

  assert.ok(error instanceof WorkflowRunawayLoopError, String(error));
  assert.deepEqual(rows(progress).map((row) => [row.label, row.status, row.errorCode]), [["audit", "failed", "stopped"]]);
});
