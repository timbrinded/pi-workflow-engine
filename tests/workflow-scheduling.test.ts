import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { runWorkflowWithContext } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { ProgressTracker } from "../.pi/extensions/pi-workflow-engine/src/progress.ts";
import type { LoadedWorkflow, WorkflowModule } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { assistantTextMessage, createAgentRunnerSession, createRunContext } from "./agent-runner-fixtures.ts";

function tracker(): ProgressTracker {
  return new ProgressTracker({ hasUI: false } as unknown as ExtensionContext, "scheduling", "scheduling-run");
}

function workflowModule(name: string, run: WorkflowModule["default"]): LoadedWorkflow {
  return {
    meta: { name, description: "" },
    default: run,
    source: { kind: "fingerprint", fingerprint: `workflow-scheduling-test:${name}:${run.toString()}` },
  };
}

test("a run's pipeline keeps at most its submission limit of item chains in flight", async () => {
  const progress = tracker();
  const prompts: string[] = [];
  const createSession: CreateAgentSession = async () => ({
    session: createAgentRunnerSession({
      messages: [assistantTextMessage("ok")],
      getLastAssistantText: () => "ok",
      async prompt(text) {
        prompts.push(text);
        await new Promise((resolve) => setTimeout(resolve, 1));
      },
    }),
  });
  // One slot: agents run in the order they queue for it.
  const rc = createRunContext({ createSession, progress, semaphore: new Semaphore(1) });
  const mod = workflowModule("pipeline", async (api) =>
    await api.pipeline(
      [0, 1, 2, 3],
      (_prev, item) => api.agent(`find:${item}`, { label: `find:${item}`, resume: "off" }),
      (_prev, item) => api.agent(`verify:${item}`, { label: `verify:${item}`, resume: "off" }),
    ),
  );

  const result = await runWorkflowWithContext(rc, progress, mod, "", {
    abortController: new AbortController(),
    submissionLimit: 2,
    depth: 0,
    progressPrefix: "",
  });

  assert.deepEqual(result, ["ok", "ok", "ok", "ok"]);
  // Item 0 is verified behind one other finder, not behind every item's.
  assert.deepEqual(prompts, ["find:0", "find:1", "verify:0", "verify:1", "find:2", "find:3", "verify:2", "verify:3"]);
});
