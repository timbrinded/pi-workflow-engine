import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  runWorkflowWithContext,
  type WorkflowContextOptions,
  type WorkflowProgress,
  type WorkflowRunContext,
} from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { WorkflowAgentLimiter } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import { createBudget } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { createWorkflowUsageRecorder, type WorkflowUsageSink } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import type { AgentProgress, CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import type {
  LoadedWorkflow,
  SubWorkflowOptions,
  WorkflowModule,
  WorkflowProgressEvent,
  WorkflowRef,
} from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { resolveWorkflowRef, type WorkflowDiscoveryContext } from "../.pi/extensions/pi-workflow-engine/index.ts";
import { WorktreeRegistry, type WorktreeGitCommandOptions } from "../.pi/extensions/pi-workflow-engine/src/worktree.ts";
import { assistantTextMessage, createAgentRunnerSession, createRunContext } from "./agent-runner-fixtures.ts";

interface CaptureProgress extends AgentProgress, WorkflowProgress {
  readonly phases: string[];
  readonly logs: string[];
  readonly events: WorkflowProgressEvent[];
  readonly agents: Array<{ readonly phase: string | undefined; readonly label: string }>;
}

function createProgress(): CaptureProgress {
  const phases: string[] = [];
  const logs: string[] = [];
  const events: WorkflowProgressEvent[] = [];
  const agents: Array<{ readonly phase: string | undefined; readonly label: string }> = [];
  let id = 0;
  return {
    phases,
    logs,
    events,
    agents,
    agentQueued: (phase, label) => {
      agents.push({ phase, label });
      return ++id;
    },
    agentStart: () => {},
    agentTool: () => {},
    agentActivity: () => {},
    agentWaiting: () => {},
    agentDone: () => {},
    agentFailed: () => {},
    agentSkipped: () => {},
    log: (message) => logs.push(message),
    phase: (title) => phases.push(title),
    event: (event) => events.push(event),
  };
}

function createRc(
  progress: CaptureProgress,
  semaphore: Semaphore,
  createSession: CreateAgentSession = async () => {
    throw new Error("No session fixture configured");
  },
  usage: WorkflowUsageSink = createWorkflowUsageRecorder(),
): WorkflowRunContext {
  return createRunContext({ cwd: process.cwd(), progress, semaphore, createSession, usage });
}

function workflowModule(name: string, run: WorkflowModule["default"]): LoadedWorkflow {
  return {
    meta: { name, description: "" },
    default: run,
    source: { kind: "fingerprint", fingerprint: `sub-workflow-test:${name}:${run.toString()}` },
  };
}

function contextOpts(resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>): WorkflowContextOptions {
  return { abortController: new AbortController(), submissionLimit: 16, resolveWorkflow, depth: 0, progressPrefix: "" };
}

function usageMessage(input: number, output: number): AssistantMessage {
  return {
    role: "assistant",
    api: "anthropic-messages",
    provider: "test",
    model: "test-model",
    content: [{ type: "text", text: "ok" }],
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: input / 1000000, output: output / 1000000, cacheRead: 0, cacheWrite: 0, total: (input + output) / 1000000 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

const NOOP_SESSION: CreateAgentSession = async () => ({
  session: createAgentRunnerSession({
    messages: [assistantTextMessage("ok")],
    prompt: async () => {},
    getLastAssistantText: () => "ok",
    subscribe: () => () => {},
    dispose: () => {},
    abort: async () => {},
  }),
});

function eventByKey(events: readonly WorkflowProgressEvent[], key: string): WorkflowProgressEvent | undefined {
  return events.find((event) => "key" in event && event.key === key);
}

function laneEvent(events: readonly WorkflowProgressEvent[], lane: string): WorkflowProgressEvent | undefined {
  return events.find((event) => event.type === "lane_item" && event.lane === lane);
}

test("api.workflow() runs a resolved sub-workflow and returns its result", async () => {
  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(4));
  const child = workflowModule("child", async () => "child-result");
  const parent = workflowModule("parent", async (api) => api.workflow("child"));

  const result = await runWorkflowWithContext(
    rc,
    progress,
    parent,
    "",
    contextOpts(async (ref) => {
      if (ref === "child") return child;
      throw new Error(`unexpected ref ${String(ref)}`);
    }),
  );

  assert.equal(result, "child-result");
});

test("api.workflow() passes args through to the child", async () => {
  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(4));
  const child = workflowModule("child", async (api) => `got:${api.args}`);
  const parent = workflowModule("parent", async (api) => api.workflow("child", "payload"));

  const result = await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  assert.equal(result, "got:payload");
});

test("api.workflow() hands a JSON value to the child verbatim as input and as JSON text as args", async () => {
  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(4));
  const child = workflowModule("child", async (api) => ({ args: api.args, input: api.input }));
  const parent = workflowModule("parent", async (api) => ({
    json: await api.workflow("child", { target: "src", depth: 2 }),
    text: await api.workflow("child", "HEAD~3"),
    none: await api.workflow("child"),
  }));

  const result = await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  assert.deepEqual(result, {
    json: { args: '{"target":"src","depth":2}', input: { target: "src", depth: 2 } },
    text: { args: "HEAD~3", input: "HEAD~3" },
    none: { args: "", input: "" },
  });
});

test("api.workflow() nesting rejection is promise-shaped", async () => {
  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(4));
  const catchChild = workflowModule("catch-child", async (api) =>
    api.workflow("anything").catch((error: unknown) => (error instanceof Error ? `caught:${error.message}` : "caught")),
  );
  const tryChild = workflowModule("try-child", async (api) => {
    try {
      await api.workflow("anything");
    } catch (error) {
      return error instanceof Error ? `caught:${error.message}` : "caught";
    }
    return "not caught";
  });
  const catchParent = workflowModule("parent", async (api) => api.workflow("catch-child"));
  const tryParent = workflowModule("parent", async (api) => api.workflow("try-child"));

  const catchResult = await runWorkflowWithContext(rc, progress, catchParent, "", contextOpts(async () => catchChild));
  const tryResult = await runWorkflowWithContext(rc, progress, tryParent, "", contextOpts(async () => tryChild));

  assert.equal(catchResult, "caught:workflow() can only nest one level deep");
  assert.equal(tryResult, "caught:workflow() can only nest one level deep");
});

test("api.workflow() throws when no resolver is configured", async () => {
  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(4));
  const parent = workflowModule("parent", async (api) => api.workflow("child"));

  await assert.rejects(() => runWorkflowWithContext(rc, progress, parent, "", contextOpts(undefined)), /not enabled/);
});

test("engine execution metadata injects the reviewed baseline into isolated worktree creation", async () => {
  const progress = createProgress();
  const baselineRef = "0123456789012345678901234567890123456789";
  const gitCalls: WorktreeGitCommandOptions[] = [];
  const worktrees = new WorktreeRegistry(process.cwd(), {
    runner: {
      async runGit(options) {
        gitCalls.push(options);
        let stdout = "";
        if (options.args.includes("--is-inside-work-tree")) stdout = "true\n";
        else if (options.args[0] === "rev-parse") stdout = `${baselineRef}\n`;
        return { ok: true, stdout, stderr: "" };
      },
    },
    patchCapture: async () => ({ patch: "", changed: false }),
  });
  let sessionCwd: string | undefined;
  const createSession: CreateAgentSession = async (options) => {
    sessionCwd = options.cwd;
    return await NOOP_SESSION(options);
  };
  const baseline = {
    ref: baselineRef,
    patch: "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-before\n+reviewed\n",
  };
  const mod: LoadedWorkflow = {
    ...workflowModule("baseline-injection", async (api) => await api.agent("fix", { isolation: "worktree" })),
    isolatedWorktreeBaseline: baseline,
  };
  const rc: WorkflowRunContext = {
    ...createRc(progress, new Semaphore(1), createSession),
    worktrees,
  };

  const result = await runWorkflowWithContext(rc, progress, mod, "", contextOpts());

  assert.deepEqual(result, { baselineOid: "0123456789012345678901234567890123456789", result: "ok", patch: "", changed: false });
  assert.match(sessionCwd ?? "", /pi-workflow-/);
  const add = gitCalls.find((call) => call.args[0] === "worktree" && call.args[1] === "add");
  assert.equal(add?.args.at(-1), baseline.ref);
  const apply = gitCalls.find((call) => call.args[0] === "apply");
  assert.equal(apply?.stdin, baseline.patch);
});

test("runWorkflowWithContext does not enter a workflow aborted after source capture starts", async () => {
  const progress = createProgress();
  const controller = new AbortController();
  const rc: WorkflowRunContext = { ...createRc(progress, new Semaphore(1)), signal: controller.signal };
  let workflowExecuted = false;
  const mod: LoadedWorkflow = {
    meta: { name: "cancel-before-default", description: "" },
    source: { kind: "fingerprint", fingerprint: "stable-source" },
    default: async () => {
      workflowExecuted = true;
      return "unexpected";
    },
  };
  queueMicrotask(() => controller.abort(new Error("cancel before workflow default")));

  await assert.rejects(
    () =>
      runWorkflowWithContext(rc, progress, mod, "", {
        abortController: controller,
        submissionLimit: 1,
      }),
    /cancel before workflow default/,
  );
  assert.equal(workflowExecuted, false);
});

test("sub-workflow phases nest under '<name> ▸ <title>'", async () => {
  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(4));
  const child = workflowModule("reviewer", async (api) => {
    api.phase("Scan");
    return "ok";
  });
  const parent = workflowModule("parent", async (api) => {
    api.phase("Top");
    await api.workflow("reviewer");
    return "done";
  });

  await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  assert.ok(progress.phases.includes("Top"), `expected parent phase, got ${JSON.stringify(progress.phases)}`);
  assert.ok(progress.phases.includes("reviewer ▸ Scan"), `expected nested phase, got ${JSON.stringify(progress.phases)}`);
});

test("parent agents after a sub-workflow stay in the parent phase", async () => {
  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(4), NOOP_SESSION);
  const child = workflowModule("reviewer", async (api) => {
    api.phase("Scan");
    return "ok";
  });
  const parent = workflowModule("parent", async (api) => {
    api.phase("Top");
    await api.workflow("reviewer");
    await api.agent("after child", { label: "after-child", thinkingLevel: "low" });
    return "done";
  });

  await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  assert.deepEqual(
    progress.agents.find((agent) => agent.label === "after-child"),
    { phase: "Top", label: "after-child" },
  );
});

test("child structured progress is namespaced while parent progress is not", async () => {
  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(4));
  const child = workflowModule("reviewer", async (api) => {
    api.log("child log");
    api.progress({ type: "counter", key: "kept", label: "kept", value: 1 });
    api.progress({ type: "summary", key: "target", value: "child" });
    api.progress({ type: "lane_item", lane: "Findings", title: "Child finding", status: "success" });
    return "ok";
  });
  const parent = workflowModule("parent", async (api) => {
    api.log("parent log");
    api.progress({ type: "counter", key: "kept", label: "kept", value: 2 });
    api.progress({ type: "summary", key: "target", value: "parent" });
    api.progress({ type: "lane_item", lane: "Findings", title: "Parent finding", status: "pending" });
    await api.workflow("reviewer");
    return "done";
  });

  await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  assert.deepEqual(eventByKey(progress.events, "kept"), { type: "counter", key: "kept", label: "kept", value: 2 });
  assert.deepEqual(eventByKey(progress.events, "reviewer.kept"), { type: "counter", key: "reviewer.kept", label: "kept", value: 1 });
  assert.deepEqual(eventByKey(progress.events, "target"), { type: "summary", key: "target", value: "parent" });
  assert.deepEqual(eventByKey(progress.events, "reviewer.target"), { type: "summary", key: "reviewer.target", value: "child" });
  assert.equal(laneEvent(progress.events, "Findings")?.type, "lane_item");
  assert.equal(laneEvent(progress.events, "reviewer ▸ Findings")?.type, "lane_item");
  assert.ok(progress.logs.includes("parent log"));
  assert.ok(progress.logs.includes("reviewer: child log"));
});

test("parent and sub-workflow agents share the run's usage recorder", async () => {
  const usage = createWorkflowUsageRecorder();
  const createSession: CreateAgentSession = async () => ({
    session: createAgentRunnerSession({
      messages: [usageMessage(10, 5)],
      prompt: async () => {},
      getLastAssistantText: () => "ok",
      subscribe: () => () => {},
      dispose: () => {},
      abort: async () => {},
    }),
  });
  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(2), createSession, usage);
  const child = workflowModule("child", async (api) => api.agent("child", { label: "child-agent" }));
  const parent = workflowModule("parent", async (api) => {
    const parentResult = await api.agent("parent", { label: "parent-agent" });
    const childResult = await api.workflow("child");
    return `${parentResult}/${String(childResult)}`;
  });

  const result = await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  assert.equal(result, "ok/ok");
  const snapshot = usage.snapshot();
  assert.deepEqual(
    snapshot.agents.map((agent) => agent.label).sort(),
    ["child-agent", "parent-agent"],
  );
  assert.equal(snapshot.assistantMessages, 2);
  assert.equal(snapshot.totals.input, 20);
  assert.equal(snapshot.totals.output, 10);
});

test("parent and sub-workflow agents share the run's concurrency cap", async () => {
  let active = 0;
  let max = 0;
  const createSession: CreateAgentSession = async () => ({
    session: createAgentRunnerSession({
      messages: [assistantTextMessage("ok")],
      async prompt() {
        active += 1;
        max = Math.max(max, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
      },
      subscribe: () => () => {},
      dispose: () => {},
      abort: async () => {},
    }),
  });

  const progress = createProgress();
  const rc = createRc(progress, new Semaphore(1), createSession);
  const child = workflowModule("child", async (api) => {
    await api.parallel([() => api.agent("c1"), () => api.agent("c2")]);
    return "child";
  });
  const parent = workflowModule("parent", async (api) => {
    await api.parallel([() => api.agent("p1"), () => api.workflow("child")]);
    return "done";
  });

  await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  // Semaphore(1) is shared across the parent and the sub-workflow, so no two agents run at once.
  assert.equal(max, 1);
});

test("parent and sub-workflow agents share the run's live-agent limit", async () => {
  const progress = createProgress();
  const limiter = new WorkflowAgentLimiter(1);
  const rc: WorkflowRunContext = {
    ...createRc(progress, new Semaphore(1), NOOP_SESSION),
    agentLimiter: limiter,
  };
  const child = workflowModule("child", async (api) => await api.agent("child"));
  const parent = workflowModule("parent", async (api) => {
    await api.agent("parent");
    return await api.workflow("child");
  });

  await assert.rejects(
    () => runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child)),
    /live-agent limit of 1/,
  );
});

function discoveryContext(cwd: string, trusted = true): WorkflowDiscoveryContext {
  return { cwd, isProjectTrusted: () => trusted };
}

test("resolveWorkflowRef resolves a registered workflow by name", async () => {
  const mod = await resolveWorkflowRef(discoveryContext(process.cwd()), "code-review");
  assert.equal(mod.meta.name, "code-review");
});

test("resolveWorkflowRef rejects an unknown name", async () => {
  await assert.rejects(() => resolveWorkflowRef(discoveryContext(process.cwd()), "does-not-exist"), /Unknown workflow/);
});

test("resolveWorkflowRef compiles a scriptPath relative to the cwd and rejects a missing one", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-sub-workflow-script-"));
  const project = discoveryContext(join(root, "project"));
  try {
    await mkdir(join(project.cwd, "scripts"), { recursive: true });
    const script = 'export const meta = { name: "child-script", description: "" };\nexport default async function run({ args }) { return `child:${args}`; }\n';
    await writeFile(join(project.cwd, "scripts", "child.js"), script);

    const child = await resolveWorkflowRef(project,{ scriptPath: "scripts/child.js" });
    assert.equal(child.meta.name, "child-script");
    assert.equal(child.source.kind, "fingerprint");

    const progress = createProgress();
    const parent = workflowModule("parent", async (api) => api.workflow({ scriptPath: "scripts/child.js" }, "payload"));
    const result = await runWorkflowWithContext(createRc(progress, new Semaphore(1)), progress, parent, "", contextOpts((ref) => resolveWorkflowRef(project,ref)));
    assert.equal(result, "child:payload");

    await assert.rejects(() => resolveWorkflowRef(project,{ scriptPath: "scripts/missing.js" }), /could not be read/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("api.workflow() maxAgents gives each child its own slice of the parent's agent limit", async () => {
  const progress = createProgress();
  const rc = createRunContext({
    cwd: process.cwd(),
    progress,
    semaphore: new Semaphore(4),
    createSession: NOOP_SESSION,
    agentLimiter: new WorkflowAgentLimiter(4),
  });
  const child = workflowModule("child", async (api) => {
    const remaining = api.agents.remaining();
    const results = await api.parallel([1, 2, 3].map((index) => () => api.agent(`work ${index}`, { label: `work:${index}`, resume: "off" })));
    return { remaining, results };
  });
  const parent = workflowModule("parent", async (api) => {
    // Without slices the first child could take the whole limit and starve its sibling.
    const children = await api.parallel([1, 2].map(() => () => api.workflow("child", undefined, { maxAgents: 2 })));
    return { children, left: api.agents.remaining() };
  });

  const result = await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  const sliced = { remaining: 2, results: ["ok", "ok", null] };
  assert.deepEqual(result, { children: [sliced, sliced], left: 0 });
  assert.deepEqual(progress.logs.filter((line) => line.includes("allotment")), [
    "sub-workflow agent allotment of 2 reached; refusing its further agents",
  ]);
  // The script's allotment refused them, not the run's maxAgents, so the host is not told to raise that.
  assert.equal(rc.diagnostics.snapshot().counts.refusedAllotment, 2);
  assert.equal(rc.diagnostics.snapshot().counts.refusedLimit, 0);
});

test("api.workflow() budget gives a child the smaller of its allotment and the parent's headroom, counting only its own spend", async () => {
  const progress = createProgress();
  const usage = createWorkflowUsageRecorder();
  const outputs = new Map([["parent", 100], ["child", 200], ["after", 50]]);
  const createSession: CreateAgentSession = async () => {
    const messages: AssistantMessage[] = [];
    return {
      session: createAgentRunnerSession({
        messages,
        getLastAssistantText: () => "ok",
        async prompt(text) {
          messages.push(usageMessage(10, outputs.get(text) ?? 0));
        },
      }),
    };
  };
  const rc = createRunContext({ cwd: process.cwd(), progress, semaphore: new Semaphore(1), createSession, usage, budget: createBudget(1000, usage) });
  const child = workflowModule("child", async (api) => {
    const total = api.budget.total;
    await api.agent("child", { resume: "off" });
    const spent = api.budget.spent();
    const refused = await api.agent("child", { label: "over", resume: "off" }).then(
      () => "ran",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    return { total, spent, refused };
  });
  const parent = workflowModule("parent", async (api) => {
    await api.agent("parent", { resume: "off" });
    const small = await api.workflow("child", undefined, { budget: 200 });
    const spentAfterChild = api.budget.spent();
    const after = await api.agent("after", { resume: "off" });
    // Asks for more than the parent has left, so it gets what is left: 1000 - 350.
    const wide = await api.workflow("child", undefined, { budget: 5000 });
    return { small, spentAfterChild, after, wide };
  });

  const result = await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  assert.deepEqual(result, {
    small: { total: 200, spent: 200, refused: "Sub-workflow budget allotment exhausted: spent 200 output tokens of 200." },
    spentAfterChild: 300,
    after: "ok",
    wide: { total: 650, spent: 200, refused: "ran" },
  });
  assert.deepEqual(progress.logs.filter((line) => line.includes("allotment")), [
    "sub-workflow budget allotment exhausted (spent 200 of 200); refusing its further agents",
  ]);
});

test("a malformed api.workflow() allotment rejects with a TypeError before the child is resolved", async () => {
  const progress = createProgress();
  let resolved = 0;
  const parent = workflowModule("parent", async (api) => {
    const errors: string[] = [];
    for (const options of [{ maxAgents: 0 }, { budget: 1.5 }, "lots" as unknown as SubWorkflowOptions]) {
      await api.workflow("child", undefined, options).catch((error: unknown) => {
        errors.push(error instanceof TypeError ? error.message : `not a TypeError: ${String(error)}`);
      });
    }
    return errors;
  });

  const result = await runWorkflowWithContext(createRc(progress, new Semaphore(1)), progress, parent, "", contextOpts(async () => {
    resolved++;
    return workflowModule("child", async () => "child");
  }));

  assert.deepEqual(result, [
    "workflow() maxAgents must be a positive integer; received 0",
    "workflow() budget must be a positive integer; received 1.5",
    "workflow() options must be an object such as { maxAgents: 4, budget: 50000 }; received lots",
  ]);
  assert.equal(resolved, 0);
});
