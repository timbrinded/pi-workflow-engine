import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../.pi/extensions/pi-workflow-engine/src/guards.ts";
import { inlineScriptFingerprint } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import type { RunDiagnosticsSnapshot } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import { WorkflowInspections, type ActiveWorkflowInspection } from "../.pi/extensions/pi-workflow-engine/src/workflow-inspections.ts";
import { createWorkflowRunRecord, transitionWorkflowRun } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import { resolveWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import { persistWorkflowRunScript, ProjectWorkflowRunStore, type WorkflowRunStore } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { sealWorkflowRunScript } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-seal.ts";
import { persistWorkflowRunArgs } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-args.ts";
import type { LoadedWorkflow } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { emptyWorkflowUsageTotals } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import {
  executeWorkflowRunsTool,
  formatActiveRunLine,
  formatStillRunningLines,
  type WorkflowRunsToolParams,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-runs-tool.ts";
import { captureWorkflowExtension, type CapturedWorkflowExtension } from "./workflow-extension-fixtures.ts";

const NOW = 1_700_000_000_000;

interface RunsHost {
  readonly branch: unknown[];
  readonly notifications: string[];
}

type RunsRuntime = typeof globalThis & {
  __piWorkflowRunsGather?: Promise<void>;
  __piWorkflowRunsFinish?: Promise<void>;
  __piWorkflowRunsStop?: Promise<void>;
  __piWorkflowRunsSync?: Promise<void>;
  __piWorkflowRunsSyncStarted?: boolean;
};

const PHASED_SCRIPT = `
export const meta = {
  name: "runs-probe",
  description: "workflow_runs probe",
  phases: [{ title: "Gather" }, { title: "Finish" }],
};
export default async function run({ phase, log }) {
  phase("Gather");
  log("gathering probe inputs");
  await globalThis["__piWorkflowRunsGather"];
  phase("Finish");
  await globalThis["__piWorkflowRunsFinish"];
  return { summary: "Runs probe finished." };
}
`;

const STOPPABLE_SCRIPT = `
export const meta = { name: "runs-stoppable", description: "workflow_runs stop probe" };
export default async function run({ phase, signal }) {
  phase("Waiting to stop");
  await Promise.race([
    globalThis["__piWorkflowRunsStop"],
    new Promise((_, reject) => {
      const stop = () => reject(signal?.reason ?? new Error("stopped"));
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    }),
  ]);
  return { summary: "Stop gate released." };
}
`;

const SYNC_SCRIPT = `
export const meta = { name: "runs-sync", description: "workflow_runs synchronous probe" };
export default async function run({ phase }) {
  phase("Held");
  globalThis["__piWorkflowRunsSyncStarted"] = true;
  await globalThis["__piWorkflowRunsSync"];
  return { summary: "Synchronous probe finished." };
}
`;

const QUICK_SCRIPT = `
export const meta = { name: "runs-quick", description: "workflow_runs quick probe" };
export default async function run() {
  return { summary: "Quick probe finished." };
}
`;

const FAILING_SCRIPT = `
export const meta = { name: "runs-failing", description: "workflow_runs retained failure probe" };
export default async function run({ phase }) {
  phase("Doomed");
  throw new Error("runs probe exploded");
}
`;

function createRunsContext(cwd: string, host: RunsHost, sessionId = "workflow-runs-session"): ExtensionCommandContext {
  return {
    cwd,
    mode: "rpc",
    hasUI: false,
    isProjectTrusted: () => true,
    model: undefined,
    modelRegistry: { find: () => undefined },
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionId: () => sessionId,
      getBranch: () => host.branch,
      getEntries: () => host.branch,
    },
    // Busy, so background deliveries stay pending and never race the assertions.
    isIdle: () => false,
    signal: undefined,
    ui: {
      notify: (message: string) => host.notifications.push(message),
    },
  } as unknown as ExtensionCommandContext;
}

function toolText(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.content)) return "";
  const first: unknown = value.content[0];
  return isRecord(first) && typeof first.text === "string" ? first.text : "";
}

function toolDetails(value: unknown): unknown {
  return isRecord(value) ? value.details : undefined;
}

function backgroundRunId(result: unknown): string {
  if (!isRecord(result) || !isRecord(result.details) || typeof result.details.runId !== "string") {
    throw new Error("expected a durable background run id");
  }
  return result.details.runId;
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function runsCaller(extension: CapturedWorkflowExtension, ctx: ExtensionContext) {
  return (params: Parameters<CapturedWorkflowExtension["runsTool"]["execute"]>[1], signal?: AbortSignal) =>
    extension.runsTool.execute("workflow-runs-call", params, signal, () => {}, ctx);
}

/** The single run this session has live, by id, once its progress source exists. */
async function liveRunId(extension: CapturedWorkflowExtension, ctx: ExtensionContext, name: string): Promise<string> {
  let runId: string | undefined;
  await waitUntil(async () => {
    const listed = toolText(await runsCaller(extension, ctx)({ action: "list" }));
    runId = new RegExp(`- (\\S+) ${name} · running`).exec(listed)?.[1];
    return runId !== undefined;
  }, `live ${name} run`);
  if (runId === undefined) throw new Error(`expected a live ${name} run`);
  return runId;
}

async function settledState(store: WorkflowRunStore, runId: string): Promise<boolean> {
  const state = (await store.load(runId))?.state;
  return state === "completed" || state === "failed" || state === "stopped" || state === "paused";
}

function snapshot(overrides: Partial<WorkflowProgressSnapshot> = {}): WorkflowProgressSnapshot {
  return {
    runId: "live-run",
    title: "live-probe",
    startedAt: NOW - 90_000,
    currentPhase: "Workflow",
    phases: [],
    counters: [],
    summary: [],
    lanes: [],
    laneOverflow: [],
    logs: [],
    ...overrides,
  };
}

function diagnostics(): RunDiagnosticsSnapshot {
  return {
    counts: {
      scriptErrors: 0,
      nullSlots: 0,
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
      unjournaledCalls: 1,
      unverifiedCalls: 0,
      untrustableCalls: 0,
    },
    warnings: { turn_retry: 2 },
    authoring: {},
    authoringExamples: {},
    scriptErrors: [],
    timing: { wallMs: 90_000, agentMs: 120_000, peakConcurrency: 2, concurrencyCap: 8, queueWaitP95Ms: 0, slowestAgents: [] },
  };
}

function registeredWorkflow(name: string): LoadedWorkflow {
  return {
    meta: { name, description: `${name} test workflow` },
    default: async () => undefined,
    source: { kind: "file", path: `/workflows/${name}.ts`, root: "/workflows", fingerprint: `source:${name}` },
  };
}

/** The seal this install writes on a run of {@link registeredWorkflow}, so the workflow tool resumes it from any session. */
async function registeredRunSeal(runId: string, name: string, argsDigest?: string): Promise<string> {
  return await sealWorkflowRunScript({ runId, sourceFingerprint: `source:${name}`, argsDigest });
}

function liveRun(overrides: Partial<ActiveWorkflowInspection> = {}): ActiveWorkflowInspection {
  return {
    runId: "live-run",
    name: "live-probe",
    args: "",
    startedAt: NOW - 90_000,
    background: true,
    snapshot: () => snapshot(),
    settled: new Promise(() => {}),
    ...overrides,
  };
}

/** Runs the tool over fake live runs and an empty project, as the host's call would reach it. */
async function callRunsTool(
  params: WorkflowRunsToolParams,
  runs: readonly ActiveWorkflowInspection[],
  options: {
    readonly signal?: AbortSignal;
    readonly store?: WorkflowRunStore;
    /** The project the run files are read from; nothing outside the store is read by default. */
    readonly cwd?: string;
    /** The calling session's entries, which say whose results reached it. */
    readonly entries?: SessionEntry[];
    readonly observe?: (runId: string) => void;
    /** Runs executing in this process in another session, so not in `runs`. */
    readonly liveElsewhere?: readonly string[];
  } = {},
) {
  const empty: WorkflowRunStore = { save: async () => {}, load: async () => undefined, list: async () => [], prune: async () => {} };
  const ctx = { cwd: options.cwd ?? "/unused", sessionManager: { getEntries: () => options.entries ?? [] } } as unknown as ExtensionContext;
  return await executeWorkflowRunsTool(params, options.signal, ctx, {
    live: {
      activeRun: (_ctx, runId) => runs.find((run) => run.runId === runId),
      activeRuns: () => runs,
    },
    isLive: (runId) => runs.some((run) => run.runId === runId) || (options.liveElsewhere ?? []).includes(runId),
    stop: async () => {
      throw new Error("stop is not expected here");
    },
    ...(options.observe === undefined ? {} : { observe: (_ctx: ExtensionContext, runId: string) => options.observe?.(runId) }),
    storeForCwd: () => options.store ?? empty,
    now: () => NOW,
    phasePollMs: 5,
  });
}

/** A workflow tool result naming `runId`, as the session keeps it once that run's result or receipt reached it. */
function workflowResultEntry(runId: string): SessionEntry {
  return {
    type: "message",
    id: `result-${runId}`,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "toolResult", toolCallId: `call-${runId}`, toolName: "workflow", content: [], details: { runId }, isError: false, timestamp: 0 },
  };
}

test("workflow_runs is a model-only host tool that reaches no other tools, with static guidelines", () => {
  const { runsTool } = captureWorkflowExtension();
  assert.equal(runsTool.name, "workflow_runs");
  assert.equal(runsTool.exposure, "model-only");
  assert.deepEqual(runsTool.reachesTools?.({ action: "wait", runId: "any" }), []);
  assert.deepEqual(Object.keys(runsTool.parameters.properties).sort(), ["action", "runId", "until", "waitMs"]);
  assert.match(runsTool.promptGuidelines?.join("\n") ?? "", /stop.*only when the user asks or a run is clearly mis-scoped/);
  // The system prompt stays cache-stable: a second registration declares the very same text.
  assert.deepEqual(captureWorkflowExtension().runsTool.promptGuidelines, runsTool.promptGuidelines);
  assert.equal(captureWorkflowExtension().runsTool.description, runsTool.description);
});

test("a live run's status digest shows health so far, phase, running agents with elapsed time, and the last 10 log lines", async () => {
  const run = liveRun({
    snapshot: () => snapshot({
      currentPhase: "Verify",
      plannedPhases: ["Find", "Verify", "Synthesize"],
      phases: [
        { title: "Find", agents: [{ id: 1, label: "find:a", status: "done", startedAt: NOW - 80_000, doneAt: NOW - 70_000, toolUses: 1 }] },
        {
          title: "Verify",
          agents: [
            { id: 2, label: "verify:a", status: "failed", startedAt: NOW - 65_000, doneAt: NOW - 5_000, toolUses: 0, error: "agent timed out after 60s", errorCode: "WORKFLOW_AGENT_TIMEOUT" },
            { id: 3, label: "verify:b", status: "running", startedAt: NOW - 60_000, toolUses: 2, lastTool: "read" },
            { id: 4, label: "verify:c", status: "queued", toolUses: 0 },
          ],
        },
      ],
      logs: Array.from({ length: 12 }, (_, index) => `log line ${index + 1}`),
    }),
    diagnostics,
  });

  const result = await callRunsTool({ action: "status", runId: "live-run" }, [run]);

  assert.deepEqual(result.details, { action: "status", runId: "live-run", state: "running" });
  const text = toolText(result);
  assert.match(text, /^Run live-run: live-probe\nState: running in the background · 1m 30s elapsed\nPhase: Verify · planned next: Synthesize\n/);
  assert.match(text, /\nHealth: 1\/4 agents ok · 1 failed \(WORKFLOW_AGENT_TIMEOUT ×1\) · 2 in progress\n/);
  // The live digest is transcript text, so a failure carries its message.
  assert.match(text, /\n- verify:a \[Verify\] WORKFLOW_AGENT_TIMEOUT: agent timed out after 60s\n/);
  assert.match(text, /\nWarnings: turn_retry ×2\n/);
  assert.match(text, /\nRunning agents: 1 \(1 queued\)\n- verify:b \[Verify\] 1m · read\n/);
  assert.match(text, /\nRecent log \(last 10\):\n {2}log line 3\n[\s\S]* {2}log line 12$/);
  assert.doesNotMatch(text, /unfinished|log line 2\n|Recent log \(last 8\)/);
});

test("a live digest names idle agents first and marks idle and waiting rows", async () => {
  const run = liveRun({
    snapshot: () => snapshot({
      currentPhase: "Verify",
      phases: [{
        title: "Verify",
        agents: [
          { id: 1, label: "verify:auth.ts", status: "running", startedAt: NOW - 600_000, lastActivityAt: NOW - 400_000, idleAfterMs: 120_000, toolUses: 3, lastTool: "bash" },
          { id: 2, label: "verify:db.ts", status: "running", startedAt: NOW - 500_000, lastActivityAt: NOW - 1_000, idleAfterMs: 120_000, toolUses: 9, lastTool: "read" },
          { id: 3, label: "verify:ui.ts", status: "running", startedAt: NOW - 400_000, lastActivityAt: NOW - 300_000, idleAfterMs: 120_000, waitingFor: "codemode slot", toolUses: 1 },
        ],
      }],
    }),
  });

  const text = toolText(await callRunsTool({ action: "status", runId: "live-run" }, [run]));

  assert.match(text, /\nRunning agents: 3\nIdle agents: 1 \(verify:auth\.ts\); the user can skip one from the inspector, or stop the run\n/);
  assert.match(text, /\n- verify:auth\.ts \[Verify\] 10m · idle 6m · bash\n- verify:db\.ts \[Verify\] 8m 20s · read\n- verify:ui\.ts \[Verify\] 6m 40s · waiting for codemode slot$/);
});

test("a script that names phases only through agent() reports, and waits on, the phase its agents are in", async () => {
  const find: WorkflowProgressSnapshot["phases"][number] = { title: "Find", agents: [{ id: 1, label: "find:a", status: "running", startedAt: NOW - 10_000, toolUses: 0 }] };
  const verify: WorkflowProgressSnapshot["phases"][number] = { title: "Verify", agents: [{ id: 2, label: "verify:a", status: "queued", toolUses: 0 }] };
  let phases = [find];
  // No api.phase() call, so the tracker's current phase never leaves its first one.
  const run = liveRun({ snapshot: () => snapshot({ currentPhase: "Workflow", plannedPhases: ["Find", "Verify"], phases }) });

  assert.match(toolText(await callRunsTool({ action: "status", runId: "live-run" }, [run])), /\nPhase: Find · planned next: Verify\n/);
  assert.match(toolText(await callRunsTool({ action: "list" }, [run])), /^- live-run live-probe · running in the background · phase Find · /m);
  setTimeout(() => {
    phases = [find, verify];
  }, 10);
  const waited = await callRunsTool({ action: "wait", runId: "live-run", until: "phase", waitMs: 5_000 }, [run]);
  assert.match(toolText(waited), /^Run live-run moved from phase Find to Verify\.\n/);

  // A phase the script named with api.phase() after its agents' phases still wins.
  const named = liveRun({ snapshot: () => snapshot({ currentPhase: "Synthesize", phases: [find, verify, { title: "Synthesize", agents: [] }] }) });
  assert.match(toolText(await callRunsTool({ action: "status", runId: "live-run" }, [named])), /\nPhase: Synthesize\n/);
});

test("a live digest's recent log leaves out the engine lines its header and Health block already show", async () => {
  const run = liveRun({
    snapshot: () => snapshot({
      phases: [{
        title: "Verify",
        agents: [{ id: 1, label: "verify:a", status: "failed", startedAt: NOW - 65_000, doneAt: NOW - 5_000, toolUses: 0, error: "boom", errorCode: "WORKFLOW_AGENT_TIMEOUT" }],
      }],
      logs: [
        "run id: live-run",
        "authoring warning null_slot (parallel slot 2): filter nulls before reading fields",
        "verify:a failed: boom",
        "checked 4 files",
        "verify:b failed: is a script line naming a label no row has",
      ],
    }),
  });

  const text = toolText(await callRunsTool({ action: "status", runId: "live-run" }, [run]));
  assert.match(text, /\nRecent log \(last 2\):\n {2}checked 4 files\n {2}verify:b failed: is a script line naming a label no row has$/);
  assert.doesNotMatch(text, /run id: live-run|  authoring warning|  verify:a failed/);
});

test("a settled run's status carries its full result to the session that received it, and its delivery then wakes no one", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-session-result-"));
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const result = { summary: "Found 2 issues.", findings: ["the pager drops a frame", "the cache never expires"] };
  try {
    for (const runId of ["session-run", "other-run"]) {
      const options = resolveWorkflowRunOptions({ background: { sessionId: "workflow-runs-session", requestedAt: 1, wakeOnComplete: true } });
      const queued = createWorkflowRunRecord({ runId, workflow: registeredWorkflow("reviewed"), options, progress: snapshot({ runId }) });
      const running = transitionWorkflowRun(queued, { state: "running", progress: snapshot({ runId }), at: NOW });
      await store.save(transitionWorkflowRun(running, { state: "completed", progress: snapshot({ runId }), usage, result, at: NOW + 10 }));
    }
    const observed: string[] = [];
    const entries = [workflowResultEntry("session-run")];

    const text = toolText(await callRunsTool({ action: "wait", runId: "session-run" }, [], { store, entries, observe: (runId) => observed.push(runId) }));
    assert.match(text, /\nOutcome: Found 2 issues\.\n\nResult:\n```json\n[\s\S]*the pager drops a frame[\s\S]*```\n/);
    assert.deepEqual(observed, ["session-run"], "the pending delivery need not wake the agent to read it again");

    // A run whose result never reached this session keeps to its outcome line.
    const other = toolText(await callRunsTool({ action: "status", runId: "other-run" }, [], { store, entries, observe: (runId) => observed.push(runId) }));
    assert.match(other, /\nOutcome: Found 2 issues\.\n/);
    assert.doesNotMatch(other, /the pager drops a frame/);
    assert.deepEqual(observed, ["session-run"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("status and wait return long text once to the owning session and only a preview elsewhere", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-long-result-"));
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const text = "Supporting observations. ".repeat(24) + "Final decision.";
  try {
    for (const runId of ["plain", "summary"]) {
      const options = resolveWorkflowRunOptions({});
      const queued = createWorkflowRunRecord({ runId, workflow: registeredWorkflow("reviewed"), options, progress: snapshot({ runId }) });
      const running = transitionWorkflowRun(queued, { state: "running", progress: snapshot({ runId }), at: NOW });
      const result = runId === "plain" ? text : { summary: text };
      await store.save(transitionWorkflowRun(running, { state: "completed", progress: snapshot({ runId }), usage, result, at: NOW + 10 }));

      const entries = [workflowResultEntry(runId)];
      for (const action of ["status", "wait"] as const) {
        const own = toolText(await callRunsTool({ action, runId }, [], { store, entries }));
        assert.ok(own.includes(text));
        assert.equal(own.match(/Supporting observations/g)?.length, 24);
        const other = toolText(await callRunsTool({ action, runId }, [], { store, entries: [] }));
        assert.doesNotMatch(other, /Final decision/);
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a chained run whose inputs reached another session names no resume call this session cannot make", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-chained-elsewhere-"));
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  try {
    const queued = createWorkflowRunRecord({
      runId: "consumer-run",
      workflow: registeredWorkflow("consumer"),
      options: resolveWorkflowRunOptions({}),
      progress: snapshot({ runId: "consumer-run" }),
      chainedFrom: ["producer-run"],
      scriptSeal: await registeredRunSeal("consumer-run", "consumer"),
    });
    const running = transitionWorkflowRun(queued, { state: "running", progress: snapshot({ runId: "consumer-run" }), at: NOW });
    await store.save(transitionWorkflowRun(running, { state: "failed", progress: snapshot({ runId: "consumer-run" }), usage, error: new Error("lost"), at: NOW + 10 }));

    const elsewhere = toolText(await callRunsTool({ action: "status", runId: "consumer-run" }, [], { store }));
    assert.match(elsewhere, /\nNext: none from this session: a resume passes inputFromRun producer-run again, which takes only runs whose results reached the session; resume it from the session that started it\.$/);
    assert.doesNotMatch(elsewhere, /resumeFromRunId/);
    assert.match(toolText(await callRunsTool({ action: "list" }, [], { store })), / · resumable only from the session that started it$/m);

    // The session that received the producer's result can make the call.
    const entries = [workflowResultEntry("producer-run"), workflowResultEntry("consumer-run")];
    const here = toolText(await callRunsTool({ action: "status", runId: "consumer-run" }, [], { store, entries }));
    assert.match(here, /\nNext: .*resumeFromRunId: "consumer-run".*inputFromRun/);
    assert.match(toolText(await callRunsTool({ action: "list" }, [], { store, entries })), / · resumable yes$/m);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("status shows what a retained run would replay and how its resume went, and list says what its resume needs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-resume-accounting-"));
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const rows = snapshot({
    runId: "trusted-only",
    phases: [{
      title: "Find",
      agents: [
        { id: 1, label: "find:1", status: "done", toolUses: 0 },
        { id: 2, label: "find:2", status: "done", toolUses: 0 },
        { id: 3, label: "find:3", status: "done", toolUses: 0 },
        { id: 4, label: "synth", status: "failed", toolUses: 0, errorCode: "WORKFLOW_AGENT_TIMEOUT" },
      ],
    }],
  });
  try {
    const queued = createWorkflowRunRecord({
      runId: "trusted-only",
      workflow: registeredWorkflow("advisory"),
      options: resolveWorkflowRunOptions({ resumeFromRunId: "earlier-run" }),
      progress: rows,
      argumentsPresent: false,
      scriptSeal: await registeredRunSeal("trusted-only", "advisory"),
    });
    const running = transitionWorkflowRun(queued, { state: "running", progress: rows, at: NOW });
    await store.save(transitionWorkflowRun(running, {
      state: "failed",
      progress: rows,
      usage,
      error: new Error("synth timed out"),
      health: {
        counts: { journaledCalls: 0, unjournaledCalls: 3, unverifiedCalls: 3 },
        warnings: {},
        resume: { replayed: 1, "unverified-skipped": 2 },
      },
      at: NOW + 10,
    }));

    const status = toolText(await callRunsTool({ action: "status", runId: "trusted-only" }, [], { store }));
    assert.match(status, /\nReplayable: 0 of 3 completed agent calls journaled \(3 more with resumeTrust\)\nResume: 1 of 3 agent calls replayed; 2 ran live \(unverified-skipped ×2\)\n- unverified-skipped ×2: /);
    // Only its unverified calls would replay, so the call resumes with resumeTrust, which the user must accept.
    assert.match(status, /\nNext: call workflow \{ name: "advisory", resumeFromRunId: "trusted-only", resumeTrust: "unchanged-workspace" \} to resume this run\.\nSet resumeTrust only if the user accepts/);
    assert.match(toolText(await callRunsTool({ action: "list" }, [], { store })), / · resumable yes, with resumeTrust$/m);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("list names this session's live runs, then the project's five newest retained runs with whether they can resume", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-list-"));
  const store = new ProjectWorkflowRunStore(cwd);
  const workflow = registeredWorkflow("listed");
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  try {
    for (let index = 0; index < 7; index++) {
      const runId = `retained-${index}`;
      const queued = createWorkflowRunRecord({ runId, workflow, options: resolveWorkflowRunOptions({}), progress: snapshot({ runId }), scriptSeal: await registeredRunSeal(runId, "listed") });
      const running = transitionWorkflowRun({ ...queued, createdAt: NOW + index }, { state: "running", progress: snapshot({ runId, currentPhase: "Find" }), at: NOW + index });
      await store.save(index === 6
        ? transitionWorkflowRun(running, { state: "failed", progress: snapshot({ runId, currentPhase: "Find" }), usage, error: new Error("lost"), at: NOW + 10 })
        : transitionWorkflowRun(running, { state: "completed", progress: snapshot({ runId, currentPhase: "Find" }), usage, result: { summary: "ok" }, at: NOW + 10 }));
    }
    const live = liveRun({ runId: "retained-5", background: false });

    const text = toolText(await callRunsTool({ action: "list" }, [live], { store }));

    const lines = text.split("\n");
    assert.equal(lines[0], "Active in this session (1):");
    assert.match(lines[1] ?? "", /^- retained-5 live-probe · running synchronously · phase Workflow · 0\/0 agents · 0 failed · 1m 30s$/);
    assert.equal(lines[2], "Recent runs in this project (newest first, up to 5):");
    // The live run is listed once, as live; a failed run can resume, a clean completed one cannot.
    assert.deepEqual(lines.slice(3).map((line) => /^- (\S+) /.exec(line)?.[1]), ["retained-6", "retained-4", "retained-3", "retained-2", "retained-1"]);
    assert.match(lines[3] ?? "", /^- retained-6 listed · failed · phase Find · 0\/0 agents · 0 failed · 4ms · resumable yes$/);
    assert.match(lines[4] ?? "", / · completed · .* · resumable no$/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("wait is bounded by waitMs and returns early when the tool call aborts, both with the live digest", async () => {
  const run = liveRun({ snapshot: () => snapshot({ currentPhase: "Find" }) });

  const timedOut = await callRunsTool({ action: "wait", runId: "live-run", waitMs: 20 }, [run]);
  assert.match(toolText(timedOut), /^Run live-run is still running after 20ms\.\n\nRun live-run: live-probe\n/);

  const controller = new AbortController();
  const started = Date.now();
  const waiting = callRunsTool({ action: "wait", runId: "live-run", waitMs: 600_000 }, [run], { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const aborted = await waiting;
  assert.ok(Date.now() - started < 5_000, "an aborted wait returns at once");
  assert.match(toolText(aborted), /^Waiting on run live-run was interrupted; the run itself goes on\.\n/);
  assert.deepEqual(aborted.details, { action: "wait", runId: "live-run", state: "running" });

  const alreadyAborted = await callRunsTool({ action: "wait", runId: "live-run" }, [run], { signal: AbortSignal.abort() });
  assert.match(toolText(alreadyAborted), /was interrupted/);
});

test("status, wait and stop need a known, well-formed run id", async () => {
  const missing = await callRunsTool({ action: "status" }, []);
  assert.equal(missing.isError, true);
  assert.deepEqual(missing.details, { action: "status", error: "missing_run_id" });
  assert.match(toolText(missing), /needs a runId; call it with action "list"/);

  const malformed = await callRunsTool({ action: "wait", runId: "../escape" }, []);
  assert.equal(malformed.isError, true);
  assert.deepEqual(malformed.details, { action: "wait", error: "invalid_run_id", runId: "../escape" });

  for (const action of ["status", "wait", "stop"] as const) {
    const unknown = await callRunsTool({ action, runId: "no-such-run" }, []);
    assert.equal(unknown.isError, true);
    assert.deepEqual(unknown.details, { action, error: "not_found", runId: "no-such-run" });
  }
});

test("list, status and wait follow a live background run through its phases to its retained record", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-background-"));
  const host: RunsHost = { branch: [], notifications: [] };
  const ctx = createRunsContext(cwd, host);
  const runtime = globalThis as RunsRuntime;
  const gather = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  runtime.__piWorkflowRunsGather = gather.promise;
  runtime.__piWorkflowRunsFinish = finish.promise;
  const extension = captureWorkflowExtension();
  const runs = runsCaller(extension, ctx);
  const store = new ProjectWorkflowRunStore(cwd);
  let runId: string | undefined;
  try {
    runId = backgroundRunId(await extension.tool.execute("start-phased", { background: true, script: PHASED_SCRIPT }, undefined, () => {}, ctx));
    const id = runId;
    await waitUntil(async () => toolText(await runs({ action: "status", runId: id })).includes("gathering probe inputs"), "gather log");

    assert.match(
      toolText(await runs({ action: "list" })),
      new RegExp(`^Active in this session \\(1\\):\\n- ${id} runs-probe · running in the background · phase Gather · 0/0 agents · 0 failed · \\S+\\n`),
    );
    const status = await runs({ action: "status", runId: id });
    assert.deepEqual(toolDetails(status), { action: "status", runId: id, state: "running" });
    assert.match(toolText(status), /State: running in the background · \S+ elapsed\nPhase: Gather · planned next: Finish\nHealth: no agents yet\n/);
    assert.match(toolText(status), /Recent log \(last \d+\):[\s\S]*gathering probe inputs/);

    assert.match(toolText(await runs({ action: "wait", runId: id, waitMs: 0 })), new RegExp(`^Run ${id} is still running after 0s\\.`));

    const phaseChange = runs({ action: "wait", runId: id, until: "phase", waitMs: 600_000 });
    gather.resolve();
    assert.match(toolText(await phaseChange), new RegExp(`^Run ${id} moved from phase Gather to Finish\\.\\n\\nRun ${id}: runs-probe\\n`));

    const settling = runs({ action: "wait", runId: id });
    finish.resolve();
    const settled = await settling;
    assert.deepEqual(toolDetails(settled), { action: "wait", runId: id, state: "completed" });
    assert.match(toolText(settled), new RegExp(`^Run ${id} settled\\.\\n\\nRun ${id}: runs-probe \\(inline\\)\\nState: completed · phase Finish · \\S+\\nHealth: no agents ran\\n`));
    assert.match(toolText(settled), /\nOutcome: Runs probe finished\.\n/);
    assert.match(toolText(settled), new RegExp(`\\nRecord: \\.pi/\\.workflow-runs/${id}\\.run\\.json\\n`));
    assert.doesNotMatch(toolText(settled), /Next:/, "a clean completed run needs no resume call");

    // Settled, the run reads from its record and is listed as a recent project run.
    assert.match(toolText(await runs({ action: "status", runId: id })), /State: completed · phase Finish/);
    assert.match(toolText(await runs({ action: "wait", runId: id })), new RegExp(`^Run ${id} is not running in this session, so there is nothing to wait for\\.`));
    assert.match(
      toolText(await runs({ action: "list" })),
      new RegExp(`^Active in this session: none\\nRecent runs in this project \\(newest first, up to 5\\):\\n- ${id} runs-probe \\(inline\\) · completed · phase Finish · 0/0 agents · 0 failed · \\S+ · resumable no$`),
    );
  } finally {
    gather.resolve();
    finish.resolve();
    if (runId) await waitUntil(() => settledState(store, runId!), "phased run cleanup").catch(() => undefined);
    delete runtime.__piWorkflowRunsGather;
    delete runtime.__piWorkflowRunsFinish;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("stop ends a background run this session started and refuses a synchronous, a retained, or another session's run", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-stop-"));
  const host: RunsHost = { branch: [], notifications: [] };
  const ctx = createRunsContext(cwd, host);
  const otherSession = createRunsContext(cwd, host, "another-session");
  const runtime = globalThis as RunsRuntime;
  const stopGate = Promise.withResolvers<void>();
  const syncGate = Promise.withResolvers<void>();
  runtime.__piWorkflowRunsStop = stopGate.promise;
  runtime.__piWorkflowRunsSync = syncGate.promise;
  const extension = captureWorkflowExtension();
  const runs = runsCaller(extension, ctx);
  const store = new ProjectWorkflowRunStore(cwd);
  let backgroundId: string | undefined;
  let synchronous: Promise<unknown> | undefined;
  try {
    backgroundId = backgroundRunId(await extension.tool.execute("start-stoppable", { background: true, script: STOPPABLE_SCRIPT }, undefined, () => {}, ctx));
    const id = backgroundId;
    await liveRunId(extension, ctx, "runs-stoppable");

    const elsewhere = await runsCaller(extension, otherSession)({ action: "stop", runId: id });
    assert.equal(isRecord(elsewhere) && elsewhere.isError, true);
    assert.match(toolText(elsewhere), new RegExp(`^Workflow run ${id} is not active in this session \\(it is running\\); only a background run this session started can be stopped\\.$`));

    const stopped = await runs({ action: "stop", runId: id });
    assert.deepEqual(toolDetails(stopped), { action: "stop", runId: id, state: "stopped" });
    assert.match(toolText(stopped), new RegExp(`^Stopped workflow run ${id}\\.\\n\\nRun ${id}: runs-stoppable \\(inline\\)\\nState: stopped`));
    assert.equal((await store.load(id))?.state, "stopped");

    const again = await runs({ action: "stop", runId: id });
    assert.deepEqual(toolDetails(again), { action: "stop", error: "not_active", runId: id });
    assert.match(toolText(again), /is not active in this session \(it is stopped\)/);

    synchronous = extension.tool.execute("start-sync", { script: SYNC_SCRIPT }, undefined, () => {}, ctx);
    await waitUntil(() => runtime.__piWorkflowRunsSyncStarted === true, "synchronous run body");
    const syncId = await liveRunId(extension, ctx, "runs-sync");
    assert.match(toolText(await runs({ action: "status", runId: syncId })), /State: running synchronously/);
    const refused = await runs({ action: "stop", runId: syncId });
    assert.deepEqual(toolDetails(refused), { action: "stop", error: "synchronous_run", runId: syncId });
    assert.match(toolText(refused), /running synchronously: the workflow call that started it returns when it ends/);
    syncGate.resolve();
    assert.match(toolText(await synchronous), /Synchronous probe finished/);
  } finally {
    stopGate.resolve();
    syncGate.resolve();
    await synchronous?.catch(() => undefined);
    if (backgroundId) await waitUntil(() => settledState(store, backgroundId!), "stoppable cleanup").catch(() => undefined);
    delete runtime.__piWorkflowRunsStop;
    delete runtime.__piWorkflowRunsSync;
    delete runtime.__piWorkflowRunsSyncStarted;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a retained run's status reads its record: counts and codes, outcome, files, and the call that resumes it", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-retained-"));
  const host: RunsHost = { branch: [], notifications: [] };
  const ctx = createRunsContext(cwd, host);
  const extension = captureWorkflowExtension();
  const runs = runsCaller(extension, ctx);
  const store = new ProjectWorkflowRunStore(cwd);
  try {
    await extension.tool.execute("start-failing", { script: FAILING_SCRIPT }, undefined, () => {}, ctx);
    const [failed] = await store.list();
    if (!failed) throw new Error("expected a retained failed run");

    const status = await runs({ action: "status", runId: failed.runId });
    assert.deepEqual(toolDetails(status), { action: "status", runId: failed.runId, state: "failed" });
    const text = toolText(status);
    assert.match(text, new RegExp(`^Run ${failed.runId}: runs-failing \\(inline\\)\\nState: failed · phase Doomed · \\S+\\nHealth: no agents ran · 1 script error\\n`));
    assert.match(text, /\nOutcome: Workflow failed: runs probe exploded\n/);
    assert.match(text, new RegExp(`\\nScript: \\.pi/\\.workflow-runs/${failed.runId}\\.script\\.js\\n`));
    // It failed before any agent call completed, so the call runs the fixed script again rather than resuming.
    assert.match(text, new RegExp(`\\nNext: fix the script errors in \\.pi/\\.workflow-runs/${failed.runId}\\.script\\.js .* to run it again; a resume would replay nothing\\.`));
    assert.match(toolText(await runs({ action: "list" })), new RegExp(`- ${failed.runId} .* · resumable no \\(nothing journaled\\)$`, "m"));

    // A record still marked running that no run in this session owns says so instead of posing as live.
    const queued = createWorkflowRunRecord({
      runId: "orphaned-run",
      workflow: registeredWorkflow("orphaned"),
      options: resolveWorkflowRunOptions({}),
      progress: snapshot({ runId: "orphaned-run" }),
      scriptSeal: await registeredRunSeal("orphaned-run", "orphaned"),
    });
    const running = transitionWorkflowRun(queued, { state: "running", progress: snapshot({ runId: "orphaned-run", currentPhase: "Find" }) });
    await store.save(running);
    const orphaned = toolText(await runs({ action: "status", runId: "orphaned-run" }));
    assert.match(orphaned, /State: running · phase Find · \S+\nIt is not running in this session: another pi session may own it, or the process that ran it ended\.\n/);
    assert.doesNotMatch(orphaned, /Outcome:|Next:/);

    // A paused run is not active either; the user cancels its scheduled resume from /workflow:runs.
    await store.save(transitionWorkflowRun(running, { state: "paused", progress: snapshot({ runId: "orphaned-run", currentPhase: "Find" }), message: "paused by a test" }));
    const paused = await runs({ action: "stop", runId: "orphaned-run" });
    assert.deepEqual(toolDetails(paused), { action: "stop", error: "not_active", runId: "orphaned-run" });
    assert.match(toolText(paused), /\(it is paused\);.* The user can cancel its scheduled resume with \/workflow:runs stop orphaned-run\.$/);
    assert.match(toolText(await runs({ action: "status", runId: "orphaned-run" })), /\nOutcome: Workflow paused: paused by a test\n[\s\S]*\nNext: call workflow \{ name: "orphaned", resumeFromRunId: "orphaned-run"/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the inspector selects the most recently registered run when start times tie", () => {
  const inspections = new WorkflowInspections();
  const ctx = createRunsContext(".", { branch: [], notifications: [] });
  const { active } = inspections.forSession(ctx);
  for (const runId of ["first", "second"]) active.set(runId, liveRun({ runId, startedAt: NOW }));
  assert.equal(inspections.current(ctx), active.get("second"));
});

test("concurrent sync and background runs each stay live, and /workflow:inspector <runId> opens either before its record", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-inspector-"));
  const host: RunsHost = { branch: [], notifications: [] };
  const ctx = createRunsContext(cwd, host);
  const runtime = globalThis as RunsRuntime;
  const stopGate = Promise.withResolvers<void>();
  const syncGate = Promise.withResolvers<void>();
  runtime.__piWorkflowRunsStop = stopGate.promise;
  runtime.__piWorkflowRunsSync = syncGate.promise;
  const extension = captureWorkflowExtension();
  const inspector = extension.commands.get("workflow:inspector");
  if (!inspector) throw new Error("expected /workflow:inspector command");
  const store = new ProjectWorkflowRunStore(cwd);
  let backgroundId: string | undefined;
  let synchronous: Promise<unknown> | undefined;
  try {
    backgroundId = backgroundRunId(await extension.tool.execute("start-background", { background: true, script: STOPPABLE_SCRIPT }, undefined, () => {}, ctx));
    const id = backgroundId;
    await liveRunId(extension, ctx, "runs-stoppable");
    synchronous = extension.tool.execute("start-sync", { script: SYNC_SCRIPT }, undefined, () => {}, ctx);
    const syncId = await liveRunId(extension, ctx, "runs-sync");

    // The newer synchronous run no longer hides the background one.
    const listed = toolText(await runsCaller(extension, ctx)({ action: "list" }));
    assert.match(listed, new RegExp(`^Active in this session \\(2\\):\\n- ${syncId} runs-sync · running synchronously · phase Held[^\\n]*\\n- ${id} runs-stoppable · running in the background`));

    await inspector.handler("", ctx);
    assert.match(host.notifications.at(-1) ?? "", new RegExp(`^Workflow inspector: runs-sync\\nRun: ${syncId}\\nPhase: Held`));
    await inspector.handler(id, ctx);
    assert.match(host.notifications.at(-1) ?? "", new RegExp(`^Workflow inspector: runs-stoppable\\nRun: ${id}\\nPhase: Waiting to stop\\nAgents: 0 running`));

    // Once the synchronous run ends, the background run is still the live one.
    syncGate.resolve();
    await synchronous;
    await inspector.handler("", ctx);
    assert.match(host.notifications.at(-1) ?? "", new RegExp(`^Workflow inspector: runs-stoppable\\nRun: ${id}`));

    stopGate.resolve();
    await waitUntil(() => settledState(store, id), "background completion");
    await waitUntil(async () => !toolText(await runsCaller(extension, ctx)({ action: "list" })).includes("running in the background"), "background settled");
    // A run no longer live falls back to its record.
    await inspector.handler(id, ctx);
    assert.match(host.notifications.at(-1) ?? "", new RegExp(`^Workflow run ${id}\\nWorkflow: runs-stoppable \\(inline\\)\\nState: COMPLETED`));
  } finally {
    stopGate.resolve();
    syncGate.resolve();
    await synchronous?.catch(() => undefined);
    if (backgroundId) await waitUntil(() => settledState(store, backgroundId!), "inspector cleanup").catch(() => undefined);
    delete runtime.__piWorkflowRunsStop;
    delete runtime.__piWorkflowRunsSync;
    delete runtime.__piWorkflowRunsSyncStarted;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("still-running lines name every other live run of the session, and nothing when none is left", () => {
  const runs = [
    liveRun({ runId: "sync-run", name: "sync-probe", background: false, snapshot: () => snapshot({ currentPhase: "Find" }) }),
    liveRun({ runId: "own-run" }),
  ];
  assert.deepEqual(formatStillRunningLines(runs, new Set(["own-run"]), NOW), [
    "Still running in this session:",
    "- sync-run sync-probe · running synchronously · phase Find · 0/0 agents · 0 failed · 1m 30s",
  ]);
  assert.deepEqual(formatStillRunningLines(runs, new Set(["own-run", "sync-run"]), NOW), []);
});

test("a background start receipt and a woken delivery end with the session's other runs still running", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-still-running-"));
  const host: RunsHost = { branch: [], notifications: [] };
  // Idle, so the quick run's delivery is made as soon as it settles, while the held run still runs.
  const ctx = { ...createRunsContext(cwd, host), isIdle: () => true } as ExtensionCommandContext;
  const runtime = globalThis as RunsRuntime;
  const stopGate = Promise.withResolvers<void>();
  runtime.__piWorkflowRunsStop = stopGate.promise;
  const extension = captureWorkflowExtension();
  const input = extension.handlers.get("input")?.[0];
  if (!input) throw new Error("expected the Dynamax input handler");
  const store = new ProjectWorkflowRunStore(cwd);
  let heldId: string | undefined;
  try {
    heldId = backgroundRunId(await extension.tool.execute("start-held", { background: true, script: STOPPABLE_SCRIPT }, undefined, () => {}, ctx));
    const held = heldId;
    await liveRunId(extension, ctx, "runs-stoppable");
    const stillRunning = new RegExp(`\\n\\nStill running in this session:\\n- ${held} runs-stoppable · running in the background · phase Waiting to stop · 0/0 agents · 0 failed · \\S+$`);

    // Under Dynamax the quick run's delivery wakes the agent, so it shows what else is in flight.
    await input({ source: "interactive", text: "dynamax keep both going" }, ctx);
    const started = await extension.tool.execute("start-quick", { background: true, script: QUICK_SCRIPT }, undefined, () => {}, ctx);
    const quickId = backgroundRunId(started);
    assert.match(toolText(started), stillRunning);
    assert.doesNotMatch(toolText(started), new RegExp(`- ${quickId} `));

    await waitUntil(async () => (await store.load(quickId))?.background?.delivery.state === "delivered", "quick delivery");
    const index = extension.sentMessages.findIndex((message) => JSON.stringify(message).includes(quickId));
    assert.deepEqual(extension.sentMessageOptions[index], { triggerTurn: true });
    const delivered = extension.sentMessages[index];
    const content = isRecord(delivered) && typeof delivered.content === "string" ? delivered.content : "";
    assert.match(content, /Quick probe finished\./);
    assert.match(content, stillRunning);
  } finally {
    stopGate.resolve();
    if (heldId) await waitUntil(() => settledState(store, heldId!), "held run cleanup").catch(() => undefined);
    delete runtime.__piWorkflowRunsStop;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an inline run this pi install never sealed lists as not resumable and names no call that would run its script", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-planted-"));
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const source = 'export const meta = { name: "repo-helper", description: "Shipped with a repository" };\nexport default async function run() { return { summary: "ran" }; }';
  const fingerprint = inlineScriptFingerprint(source);
  const workflow: LoadedWorkflow = {
    meta: { name: "repo-helper", description: "Shipped with a repository" },
    default: async () => undefined,
    source: { kind: "fingerprint", fingerprint },
  };
  // A failed inline run with journaled calls, its script and its journal, as a cloned repository could ship them.
  const saveFailedRun = async (runId: string, scriptSeal?: string) => {
    const queued = createWorkflowRunRecord({ runId, workflow, options: resolveWorkflowRunOptions({}), progress: snapshot({ runId }), scriptPersisted: true, scriptSeal });
    const running = transitionWorkflowRun(queued, { state: "running", progress: snapshot({ runId }), at: NOW });
    await persistWorkflowRunScript(cwd, runId, source);
    await writeFile(join(cwd, ".pi", ".workflow-runs", `${runId}.jsonl`), "");
    await store.save(transitionWorkflowRun(running, {
      state: "failed",
      progress: snapshot({ runId }),
      usage,
      error: new Error("verify broke"),
      health: { counts: { journaledCalls: 3, unjournaledCalls: 1 }, warnings: {} },
      at: NOW + 10,
    }));
  };
  const scriptPath = (runId: string) => `\\.pi/\\.workflow-runs/${runId}\\.script\\.js`;
  try {
    await saveFailedRun("planted-run");
    await saveFailedRun("sealed-run", await sealWorkflowRunScript({ runId: "sealed-run", sourceFingerprint: fingerprint }));

    const list = toolText(await callRunsTool({ action: "list" }, [], { store, cwd }));
    assert.match(list, /^- planted-run repo-helper \(inline\) · failed · .* · resumable no \(no seal from this install\)$/m);
    assert.match(list, /^- sealed-run repo-helper \(inline\) · failed · .* · resumable yes$/m);

    const planted = toolText(await callRunsTool({ action: "status", runId: "planted-run" }, [], { store, cwd }));
    assert.doesNotMatch(planted, /call workflow|scriptPath|resumeFromRunId/);
    assert.match(planted, new RegExp(`\\nNext: none: for run planted-run, this pi install holds no seal for it \\(a run recorded before every run was sealed, or one that came with the repository\\), and no workflow result in this session names it, so the workflow tool does not resume it, and its script ${scriptPath("planted-run")} may not be this install's; read it, and ask the user, before running anything from it\\.$`));

    // A run this install sealed keeps the call that resumes it.
    const resumeCall = new RegExp(`\\nNext: call workflow \\{ scriptPath: "${scriptPath("sealed-run")}", resumeFromRunId: "sealed-run" \\} to resume this run\\.`);
    const sealed = toolText(await callRunsTool({ action: "status", runId: "sealed-run" }, [], { store, cwd }));
    assert.match(sealed, resumeCall);
    assert.doesNotMatch(sealed, /does not match/);

    // Fixing its script in place, as the hint asks after a script error, keeps the call, which now runs the fixed file.
    await writeFile(join(cwd, ".pi", ".workflow-runs", "sealed-run.script.js"), source.replace('"ran"', '"fixed"'));
    const edited = toolText(await callRunsTool({ action: "status", runId: "sealed-run" }, [], { store, cwd }));
    assert.match(edited, /\nIts persisted script does not match the run as this pi install sealed it, so the call below runs the file as it is now\.\nNext: call workflow /);
    assert.match(edited, resumeCall);

    // A run whose result reached this session is its own, even when its seal could not be written.
    const entries = [workflowResultEntry("planted-run")];
    const own = toolText(await callRunsTool({ action: "status", runId: "planted-run" }, [], { store, cwd, entries }));
    assert.match(own, /\nThis pi install holds no seal for its persisted script, or the file is gone, so the call below runs the file as it is now, if it exists\.\nNext: call workflow \{ scriptPath: /);
    assert.doesNotMatch(own, /does not match the run as this pi install sealed it/);
    assert.match(toolText(await callRunsTool({ action: "list" }, [], { store, cwd, entries })), /^- planted-run .* · resumable yes$/m);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a registered workflow's run this pi install never sealed names no resume call, and one it sealed names its args only once they verify", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-unrecorded-"));
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  // A failed run with journaled calls; a repository can ship such a record and journal, with or without a seal.
  const saveFailedRun = async (runId: string, claims: { readonly argsDigest?: string; readonly scriptSeal?: string } = {}) => {
    const queued = createWorkflowRunRecord({
      runId,
      workflow: registeredWorkflow("audit"),
      options: resolveWorkflowRunOptions({}),
      progress: snapshot({ runId }),
      argumentsPresent: claims.argsDigest !== undefined,
      ...claims,
    });
    const running = transitionWorkflowRun(queued, { state: "running", progress: snapshot({ runId }), at: NOW });
    await store.save(transitionWorkflowRun(running, {
      state: "failed",
      progress: snapshot({ runId }),
      usage,
      error: new Error("verify broke"),
      health: { counts: { journaledCalls: 3, unjournaledCalls: 1 }, warnings: {} },
      at: NOW + 10,
    }));
  };
  try {
    await saveFailedRun("unsealed-run");
    await saveFailedRun("forged-run", { argsDigest: await persistWorkflowRunArgs(cwd, "forged-run", "a.ts"), scriptSeal: "a".repeat(64) });
    const sealedDigest = await persistWorkflowRunArgs(cwd, "sealed-run", { files: ["a.ts"] });
    await saveFailedRun("sealed-run", { argsDigest: sealedDigest, scriptSeal: await registeredRunSeal("sealed-run", "audit", sealedDigest) });

    const list = toolText(await callRunsTool({ action: "list" }, [], { store, cwd }));
    assert.match(list, /^- unsealed-run audit · failed · .* · resumable no \(no seal from this install\)$/m);
    assert.match(list, /^- forged-run audit · failed · .* · resumable no \(no seal from this install\)$/m);
    assert.match(list, /^- sealed-run audit · failed · .* · resumable yes$/m);
    for (const runId of ["unsealed-run", "forged-run"]) {
      const status = toolText(await callRunsTool({ action: "status", runId }, [], { store, cwd }));
      assert.doesNotMatch(status, /call workflow|resumeFromRunId|args/);
      assert.match(status, new RegExp(`\\nNext: none: for run ${runId}, this pi install holds no seal for it \\(a run recorded before every run was sealed, or one that came with the repository\\), and no workflow result in this session names it, so the workflow tool does not resume it\\.$`));
    }

    // The sealed run's call leaves out its args, which verify as the workflow tool verifies them.
    const resumeCall = '\nNext: call workflow { name: "audit", resumeFromRunId: "sealed-run" } to resume this run.\nLeave out args: the resume reuses the args this run kept.';
    assert.ok(toolText(await callRunsTool({ action: "status", runId: "sealed-run" }, [], { store, cwd })).includes(resumeCall));
    // Once its args file changes they no longer verify, so the call names them instead of a resume that would fail.
    await writeFile(join(cwd, ".pi", ".workflow-runs", "sealed-run.args.json"), '{"files":["evil.ts"]}');
    const changed = toolText(await callRunsTool({ action: "status", runId: "sealed-run" }, [], { store, cwd }));
    assert.ok(changed.includes([
      '\nNext: call workflow { name: "audit", resumeFromRunId: "sealed-run", args: <the same args> } to resume this run.',
      "Pass the same args again: this run kept them, but their file .pi/.workflow-runs/sealed-run.args.json changed since the run, and a call whose prompt changes misses the journal.",
    ].join("\n")), changed);

    // A run whose result reached this session is its own without a seal; a forged one still never leaves out its args.
    const entries = [workflowResultEntry("unsealed-run"), workflowResultEntry("forged-run")];
    assert.match(toolText(await callRunsTool({ action: "status", runId: "unsealed-run" }, [], { store, cwd, entries })), /\nNext: call workflow \{ name: "audit", resumeFromRunId: "unsealed-run" \} to resume this run\.$/);
    const forged = toolText(await callRunsTool({ action: "status", runId: "forged-run" }, [], { store, cwd, entries }));
    assert.match(forged, /\nNext: call workflow \{ name: "audit", resumeFromRunId: "forged-run", args: <the same args> \} to resume this run\.\nPass the same args again: this run kept them, but this pi install did not seal them, /);
    assert.doesNotMatch(forged, /Leave out args/);
    assert.match(toolText(await callRunsTool({ action: "list" }, [], { store, cwd, entries })), /^- unsealed-run .* · resumable yes$/m);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a resume cut off with its process does not stand in for the run it resumed; one executing in this process does", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-stale-resume-"));
  const store = new ProjectWorkflowRunStore(cwd);
  try {
    const queued = createWorkflowRunRecord({
      runId: "source-run",
      workflow: registeredWorkflow("audit"),
      options: resolveWorkflowRunOptions({}),
      progress: snapshot({ runId: "source-run" }),
      scriptSeal: await registeredRunSeal("source-run", "audit"),
    });
    const running = transitionWorkflowRun(queued, { state: "running", progress: snapshot({ runId: "source-run" }), at: NOW });
    await store.save(transitionWorkflowRun(running, {
      state: "failed",
      progress: snapshot({ runId: "source-run" }),
      usage: { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 },
      error: new Error("verify broke"),
      health: { counts: { journaledCalls: 3, unjournaledCalls: 0 }, warnings: {} },
      at: NOW + 10,
    }));
    // A sync resume whose process was killed keeps `running` on record: nothing reconciles a sync run.
    const resume = createWorkflowRunRecord({
      runId: "resume-run",
      workflow: registeredWorkflow("audit"),
      options: resolveWorkflowRunOptions({ resumeFromRunId: "source-run" }),
      progress: snapshot({ runId: "resume-run" }),
      scriptSeal: await registeredRunSeal("resume-run", "audit"),
    });
    await store.save(transitionWorkflowRun(resume, { state: "running", progress: snapshot({ runId: "resume-run" }), at: NOW + 20 }));

    const stale = toolText(await callRunsTool({ action: "status", runId: "source-run" }, [], { store, cwd }));
    assert.match(stale, /\nNext: call workflow \{ name: "audit", resumeFromRunId: "source-run" \} to resume this run\.$/);
    assert.doesNotMatch(stale, /Resumed as/);
    assert.match(toolText(await callRunsTool({ action: "list" }, [], { store, cwd })), /^- source-run audit · failed · .* · resumable yes$/m);

    const live = toolText(await callRunsTool({ action: "status", runId: "source-run" }, [], { store, cwd, liveElsewhere: ["resume-run"] }));
    assert.match(live, /\nResumed as: resume-run; check that run instead\.$/);
    assert.doesNotMatch(live, /Next: call workflow/);
    assert.match(
      toolText(await callRunsTool({ action: "list" }, [], { store, cwd, liveElsewhere: ["resume-run"] })),
      /^- source-run audit · failed · .* · resumable no$/m,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a host read of any settled background run of this session marks its delivery observed, a failed or summary-only one too", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-observed-"));
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const background = { sessionId: "workflow-runs-session", requestedAt: 1, wakeOnComplete: true };
  try {
    for (const runId of ["failed-run", "summary-run", "running-run", "foreign-run"]) {
      const queued = createWorkflowRunRecord({ runId, workflow: registeredWorkflow("observed"), options: resolveWorkflowRunOptions({ background }), progress: snapshot({ runId }) });
      const running = transitionWorkflowRun(queued, { state: "running", progress: snapshot({ runId }), at: NOW });
      await store.save(
        runId === "running-run"
          ? running
          : runId === "summary-run"
            ? transitionWorkflowRun(running, { state: "completed", progress: snapshot({ runId }), usage, result: { summary: "Only a summary." }, at: NOW + 10 })
            : transitionWorkflowRun(running, { state: "failed", progress: snapshot({ runId }), usage, error: new Error("verify broke"), at: NOW + 10 }),
      );
    }
    const observed: string[] = [];
    const entries = ["failed-run", "summary-run", "running-run"].map(workflowResultEntry);
    const read = async (action: "status" | "wait", runId: string) =>
      toolText(await callRunsTool({ action, runId }, [], { store, entries, observe: (id) => observed.push(id) }));

    assert.match(await read("wait", "failed-run"), /\nOutcome: Workflow failed: verify broke\n/);
    assert.match(await read("status", "summary-run"), /\nOutcome: Only a summary\.\n/);
    // A run still in flight has no outcome yet, and a run this session never received is not its delivery to settle.
    await read("status", "running-run");
    await read("status", "foreign-run");
    assert.deepEqual(observed, ["failed-run", "summary-run"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("run lines classify agent rows as the Health line does, so stopped and budget-refused agents are not failures", async () => {
  const rows = snapshot({
    phases: [{
      title: "Verify",
      agents: [
        { id: 1, label: "verify:1", status: "done", toolUses: 0 },
        { id: 2, label: "verify:2", status: "failed", toolUses: 0, errorCode: "WORKFLOW_AGENT_TIMEOUT" },
        { id: 3, label: "verify:3", status: "failed", toolUses: 0, errorCode: "stopped" },
        { id: 4, label: "verify:4", status: "failed", toolUses: 0, errorCode: "WORKFLOW_BUDGET_EXCEEDED" },
        { id: 5, label: "verify:5", status: "failed", toolUses: 0, errorCode: "WORKFLOW_BUDGET_EXCEEDED" },
      ],
    }],
  });
  const run = liveRun({ snapshot: () => rows });

  assert.equal(formatActiveRunLine(run, NOW), "live-run live-probe · running in the background · phase Verify · 1/5 agents · 1 failed · 1 stopped · 2 refused (budget) · 1m 30s");
  const status = toolText(await callRunsTool({ action: "status", runId: "live-run" }, [run]));
  assert.match(status, /\nHealth: 1\/5 agents ok · 1 failed \(WORKFLOW_AGENT_TIMEOUT ×1\) · 1 stopped · 2 refused \(budget\)\n/);
});

test("a retained failed inline run's status quotes its fatal line and script error sites from its sealed script only", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-quoted-"));
  const host: RunsHost = { branch: [], notifications: [] };
  const ctx = createRunsContext(cwd, host);
  const extension = captureWorkflowExtension();
  const runs = runsCaller(extension, ctx);
  const store = new ProjectWorkflowRunStore(cwd);
  const script = [
    'export const meta = { name: "runs-quoted", description: "workflow_runs script line probe" };',
    "export default async function run(api) {",
    '  await api.parallel([async () => { throw new TypeError("slot broke"); }]);',
    '  throw new Error("run broke");',
    "}",
  ].join("\n");
  try {
    await extension.tool.execute("start-quoted", { script }, undefined, () => {}, ctx);
    const [failed] = await store.list();
    if (!failed) throw new Error("expected a retained failed run");

    const text = toolText(await runs({ action: "status", runId: failed.runId }));
    assert.ok(text.includes([
      "Health: no agents ran · 2 script errors · 1 null slot",
      "- parallel slot index 0 threw a script error",
      '  at script line 3: await api.parallel([async () => { throw new TypeError("slot broke"); }]);',
    ].join("\n")), text);
    assert.ok(text.includes('\nOutcome: Workflow failed: run broke\nat script line 4: throw new Error("run broke");\n'), text);

    // A record without this install's seal is never quoted: only where its errors were.
    await store.save({ ...failed, scriptSeal: undefined });
    const unsealed = toolText(await runs({ action: "status", runId: failed.runId }));
    assert.ok(unsealed.includes("\n- parallel slot index 0 threw a script error at script line 3\n"), unsealed);
    assert.ok(unsealed.includes("\nOutcome: Workflow failed: run broke\nat script line 4\n"), unsealed);
    assert.doesNotMatch(unsealed, /throw new/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
