import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { runWorkflowWithContext, type WorkflowContextOptions } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { ProgressTracker } from "../.pi/extensions/pi-workflow-engine/src/progress.ts";
import { formatRunHealth } from "../.pi/extensions/pi-workflow-engine/src/run-health.ts";
import type { LoadedWorkflow, WorkflowModule, WorkflowRef } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { WorkflowCallScope } from "../.pi/extensions/pi-workflow-engine/src/workflow-call-scope.ts";
import { RunawayWatch } from "../.pi/extensions/pi-workflow-engine/src/runaway-watch.ts";
import { assistantTextMessage, createAgentRunnerSession, createRunContext } from "./agent-runner-fixtures.ts";

const ORPHAN_LOG = "agent calls were still running when the workflow returned (missing await, e.g. forEach(async ...)?)";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tracker(): ProgressTracker {
  return new ProgressTracker({ hasUI: false } as unknown as ExtensionContext, "call-scope", "call-scope-run");
}

function workflowModule(name: string, run: WorkflowModule["default"]): LoadedWorkflow {
  return {
    meta: { name, description: "" },
    default: run,
    source: { kind: "fingerprint", fingerprint: `workflow-call-scope-test:${name}:${run.toString()}` },
  };
}

function contextOpts(resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>): WorkflowContextOptions {
  return { abortController: new AbortController(), submissionLimit: 16, resolveWorkflow, depth: 0, progressPrefix: "" };
}

/** Prompts whose text includes "block" run until their agent is aborted; the rest answer "ok" at once. */
function sessions(started: string[], aborted: string[]): CreateAgentSession {
  return async () => {
    let prompted = "";
    return {
      session: createAgentRunnerSession({
        messages: [assistantTextMessage("ok")],
        getLastAssistantText: () => "ok",
        async prompt(text) {
          prompted = text;
          started.push(text);
          if (text.includes("block")) await new Promise<void>(() => {});
        },
        async abort() {
          aborted.push(prompted);
        },
      }),
    };
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500 && !condition(); attempt++) await delay(2);
  assert.ok(condition(), "condition was never met");
}

/** Collects unhandled rejections while `run` executes; Bun ends the process on one when no listener is set. */
async function withUnhandledRejections(run: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await run();
    await delay(10);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  return unhandled;
}

test("agents a forEach(async) script leaves running are stopped once it returns; its result and outcome stand", async () => {
  const progress = tracker();
  const started: string[] = [];
  const aborted: string[] = [];
  const rc = createRunContext({ createSession: sessions(started, aborted), progress, semaphore: new Semaphore(4) });
  let continuedAfterReturn = 0;
  const mod = workflowModule("for-each", async (api) => {
    const results: string[] = [];
    [1, 2, 3].forEach(async (item) => {
      results.push(await api.agent(`block ${item}`, { label: `work:${item}`, resume: "off" }));
      continuedAfterReturn++;
    });
    await until(() => started.length === 3);
    return results;
  });
  const opts = contextOpts();
  let result: unknown;

  const unhandled = await withUnhandledRejections(async () => {
    result = await runWorkflowWithContext(rc, progress, mod, "", opts);
  });

  assert.deepEqual(unhandled, []);
  // The result was captured as the script returned it; the abandoned callbacks never ran on to change it.
  assert.deepEqual(result, []);
  assert.equal(continuedAfterReturn, 0);
  assert.deepEqual(aborted.sort(), ["block 1", "block 2", "block 3"]);
  // The scope's own controller stopped them, not the run's.
  assert.equal(opts.abortController.signal.aborted, false);
  const rows = progress.snapshot().phases.flatMap((phase) => phase.agents);
  assert.deepEqual(rows.map((row) => [row.label, row.status, row.errorCode]), [
    ["work:1", "failed", "stopped"],
    ["work:2", "failed", "stopped"],
    ["work:3", "failed", "stopped"],
  ]);
  // Logged after the calls' own stopped lines, so the ring keeps it last.
  assert.equal(progress.snapshot().logs.at(-1), `3 ${ORPHAN_LOG}`);
  const diagnostics = rc.diagnostics.snapshot();
  assert.equal(diagnostics.warnings.orphaned_call, 3);
  assert.ok(formatRunHealth(progress.snapshot(), diagnostics, { audience: "record" }).includes("Warnings: orphaned_call ×3"));
});

test("a sub-workflow's orphaned calls are stopped when it returns, while its parent carries on", async () => {
  const progress = tracker();
  const started: string[] = [];
  const aborted: string[] = [];
  const rc = createRunContext({ createSession: sessions(started, aborted), progress, semaphore: new Semaphore(4) });
  const child = workflowModule("child", async (api) => {
    void api.agent("block in child", { label: "left-running", resume: "off" });
    await until(() => started.includes("block in child"));
    return "child";
  });
  const parent = workflowModule("parent", async (api) => {
    const childResult = await api.workflow("child");
    const after = await api.agent("parent continues", { label: "after", resume: "off" });
    return [childResult, after];
  });
  const opts = contextOpts(async () => child);

  const result = await runWorkflowWithContext(rc, progress, parent, "", opts);

  assert.deepEqual(result, ["child", "ok"]);
  assert.deepEqual(aborted, ["block in child"]);
  assert.equal(opts.abortController.signal.aborted, false);
  assert.ok(progress.snapshot().logs.includes(`child: 1 ${ORPHAN_LOG.replace("agent calls were", "agent call was")}`));
  assert.equal(rc.diagnostics.snapshot().warnings.orphaned_call, 1);
});

test("calls a failing script leaves running are stopped too, without the orphan warning", async () => {
  const progress = tracker();
  const started: string[] = [];
  const aborted: string[] = [];
  const rc = createRunContext({ createSession: sessions(started, aborted), progress, semaphore: new Semaphore(4) });
  const mod = workflowModule("failing", async (api) => {
    void api.agent("block until stopped", { label: "in-flight", resume: "off" });
    await until(() => started.length === 1);
    throw new Error("script failed");
  });

  await assert.rejects(runWorkflowWithContext(rc, progress, mod, "", contextOpts()), /script failed/);

  assert.deepEqual(aborted, ["block until stopped"]);
  assert.equal(rc.diagnostics.snapshot().warnings.orphaned_call, undefined);
});

function callScope(): WorkflowCallScope {
  return new WorkflowCallScope({ signal: undefined, watch: new RunawayWatch(), onRunaway: () => {} });
}

test("a call the script never awaits cannot reject unhandled, while an awaited one still rejects", async () => {
  const scope = callScope();

  const unhandled = await withUnhandledRejections(async () => {
    void scope.call(async () => {
      throw new Error("never awaited");
    });
    await assert.rejects(
      scope.call(async () => {
        throw new Error("awaited");
      }),
      /awaited/,
    );
  });

  assert.deepEqual(unhandled, []);
  assert.equal(await scope.close(), 0);
});

test("once its scope closes, a running call never settles for the script and a new call never starts", async () => {
  const scope = callScope();
  let finish: (() => void) | undefined;
  // This call ignores the abort, so closing waits out its bounded drain.
  const call = scope.call(() => new Promise<string>((resolve) => {
    finish = () => resolve("late");
  }));
  let settled = false;
  call.then(() => {
    settled = true;
  }, () => {
    settled = true;
  });

  assert.equal(await scope.close({ drainMs: 20 }), 1);
  assert.equal(scope.signal.aborted, true);
  finish?.();
  await delay(5);
  assert.equal(settled, false);

  let lateCallStarted = false;
  void scope.call(async () => {
    lateCallStarted = true;
  });
  assert.equal(lateCallStarted, false);
});

test("a stopped script that waits between its calls gets a minute after its run ended, a sub-workflow's too", async () => {
  const run = new AbortController();
  const options = { signal: run.signal, runSignal: run.signal, watch: new RunawayWatch(), onRunaway: () => {} };
  const scope = new WorkflowCallScope(options);
  const child = new WorkflowCallScope({ ...options, subWorkflow: { parent: scope } });
  run.abort(new Error("stopped by the user"));
  const answer = async (): Promise<string> => "answer";
  /** Whether the script would see a call it makes now settle. */
  const settles = async (from: WorkflowCallScope): Promise<boolean> =>
    await Promise.race([from.call(answer).then(() => true, () => true), delay(20).then(() => false)]);

  await scope.close({ drainMs: 20, script: new Promise(() => {}) });
  assert.deepEqual([await settles(scope), await settles(child)], [true, true]);

  const { now } = performance;
  performance.now = () => now.call(performance) + 61_000;
  try {
    assert.deepEqual([await settles(child), await settles(scope)], [false, false]);
  } finally {
    performance.now = now;
  }
});
