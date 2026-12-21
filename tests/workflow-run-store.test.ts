import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runWorkflow } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { resolveWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import type { LoadedWorkflow, WorkflowRunMetadata } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { createWorkflowUsageRecorder, emptyWorkflowUsageTotals, type WorkflowUsageSnapshot } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import {
  captureWorkflowRunResult,
  createWorkflowRunRecord,
  transitionWorkflowRun,
  type WorkflowRunRecord,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import {
  DurableWorkflowRun,
  ProjectWorkflowRunStore,
  isSealedByThisInstall,
  readSealedWorkflowRunScript,
  workflowRunRecordPath,
  workflowRunScriptPath,
  type WorkflowRunStore,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { compileInlineWorkflow } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { readSealedWorkflowRunArgs, workflowRunArgsPath } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-args.ts";
import { WorkflowProviderUsageLimitError } from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import { formatWorkflowRunDetails } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-history.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { RunDiagnostics } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import { createBudget } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import type { AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { ProviderCooldowns } from "../.pi/extensions/pi-workflow-engine/src/provider-cooldown.ts";
import type { RunDiagnosticsSnapshot } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import { workflowRunReport } from "../.pi/extensions/pi-workflow-engine/src/workflow-execution.ts";
import { assistantTextMessage, createAgentRunnerSession } from "./agent-runner-fixtures.ts";

const USAGE: WorkflowUsageSnapshot = {
  agents: [],
  totals: emptyWorkflowUsageTotals(),
  assistantMessages: 0,
};

function workflow(name = "durable-test"): LoadedWorkflow {
  return {
    meta: { name, description: "durable test" },
    default: async () => ({ summary: "done" }),
    source: { kind: "fingerprint", fingerprint: `source:${name}` },
  };
}

function progress(runId: string, overrides: Partial<WorkflowProgressSnapshot> = {}): WorkflowProgressSnapshot {
  return {
    runId,
    title: "durable-test",
    startedAt: 1,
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

function queuedRecord(runId: string): WorkflowRunRecord {
  return createWorkflowRunRecord({
    runId,
    workflow: workflow(),
    options: resolveWorkflowRunOptions({}, {}),
    progress: progress(runId),
  });
}

function completedRecord(runId: string, at = 3, finalProgress: Partial<WorkflowProgressSnapshot> = {}): WorkflowRunRecord {
  const running = transitionWorkflowRun(queuedRecord(runId), { state: "running", progress: progress(runId), at: 2 });
  return transitionWorkflowRun(running, {
    state: "completed",
    progress: progress(runId, { doneAt: at, ...finalProgress }),
    usage: USAGE,
    result: { summary: "done" },
    at,
  });
}

function fakeContext(cwd: string, signal?: AbortSignal): ExtensionContext {
  return {
    hasUI: false,
    cwd,
    model: undefined,
    modelRegistry: { find: () => undefined },
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionId: () => "workflow-run-store-test",
    },
    signal,
  } as unknown as ExtensionContext;
}

test("stored settled errors omit assistant text while keeping ordinary result fields and patch paths", () => {
  const schema = { code: "WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE", details: { excerpt: "failed answer", repairAttempts: 2 } };
  const skipped = { code: "WORKFLOW_AGENT_SKIPPED", details: { partialText: "interrupted", patchPath: "changes.patch" } };
  const article = { details: { excerpt: "public summary" } };
  const result = captureWorkflowRunResult([{ error: schema }, { error: skipped }, article]);
  assert.deepEqual(result, {
    kind: "value",
    value: [
      { error: { code: schema.code, details: { excerpt: "[redacted]", repairAttempts: 2 } } },
      { error: { code: skipped.code, details: { partialText: "[redacted]", patchPath: "changes.patch" } } },
      article,
    ],
  });
  assert.equal(schema.details.excerpt, "failed answer");
  assert.equal(skipped.details.partialText, "interrupted");
});

test("workflow run records enforce queued running paused and terminal transitions", () => {
  const queued = queuedRecord("lifecycle");
  const running = transitionWorkflowRun(queued, { state: "running", progress: progress("lifecycle"), at: 2 });
  const paused = transitionWorkflowRun(running, {
    state: "paused",
    progress: progress("lifecycle"),
    message: "provider limit",
    at: 3,
  });
  const resumed = transitionWorkflowRun(paused, { state: "running", progress: progress("lifecycle"), at: 4 });
  const stopped = transitionWorkflowRun(resumed, {
    state: "stopped",
    progress: progress("lifecycle", { doneAt: 5 }),
    usage: USAGE,
    error: new Error("stopped by user"),
    at: 5,
  });

  assert.equal(queued.state, "queued");
  assert.equal(running.state, "running");
  assert.equal(running.startedAt, 2);
  assert.equal(paused.state, "paused");
  assert.equal(paused.message, "provider limit");
  assert.equal(resumed.message, undefined);
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.endedAt, 5);
  assert.match(stopped.message ?? "", /stopped by user/);

  const completed = completedRecord("completed");
  assert.equal(completed.state, "completed");
  assert.deepEqual(completed.result, { kind: "value", value: { summary: "done" } });

  const failed = transitionWorkflowRun(
    transitionWorkflowRun(queuedRecord("failed"), { state: "running", progress: progress("failed"), at: 2 }),
    { state: "failed", progress: progress("failed", { doneAt: 3 }), usage: USAGE, error: new Error("boom"), at: 3 },
  );
  assert.equal(failed.state, "failed");
  assert.match(failed.message ?? "", /boom/);
  assert.throws(
    () => transitionWorkflowRun(completed, { state: "running", progress: progress("completed") }),
    /completed -> running/,
  );
});

test("run records persist the explicit edited-workflow resume policy", () => {
  const record = createWorkflowRunRecord({
    runId: "edited-resume-policy",
    workflow: workflow(),
    options: resolveWorkflowRunOptions({
      resumeFromRunId: "prior-run",
      resumeEditedWorkflow: true,
    }, {}),
    progress: progress("edited-resume-policy"),
  });
  assert.equal(record.options.resumeFromRunId, "prior-run");
  assert.equal(record.options.resumeEditedWorkflow, true);
});

test("background provider limits persist a bounded resumable pause record", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-provider-pause-"));
  const ctx = fakeContext(cwd);
  const resetAt = Date.now() + 120_000;
  const limited: LoadedWorkflow = {
    ...workflow("provider-pause"),
    source: {
      kind: "file",
      path: "/extension/workflows/provider-pause.ts",
      root: "/extension",
      fingerprint: "provider-pause-source",
    },
    default: async () => {
      throw new WorkflowProviderUsageLimitError({
        stopReason: "error",
        providerMessage: "HTTP 429 Too Many Requests; authorization: SECRET_TOKEN",
        provider: "openai",
        model: "gpt-test",
        api: "openai-responses",
        resetHint: "retry-after: 120",
        resetAt,
      });
    },
  };
  try {
    await assert.rejects(
      runWorkflow(ctx, limited, "", {
        runId: "provider-pause-run",
        background: { sessionId: "workflow-run-store-test", requestedAt: 1 },
        autoResumeOnUsageLimit: true,
        usageLimitMaxAttempts: 3,
        usageLimitMaxDelayMs: 30_000,
      }),
      WorkflowProviderUsageLimitError,
    );

    const record = await new ProjectWorkflowRunStore(cwd).load("provider-pause-run");
    assert.equal(record?.state, "paused");
    if (record?.state !== "paused") throw new Error("Expected provider pause record.");
    assert.equal(record.pause?.kind, "provider_usage_limit");
    assert.equal(record.pause?.reason, "provider_usage_limit");
    assert.equal(record.pause?.provider, "openai");
    assert.equal(record.pause?.attempt, 1);
    assert.equal(record.pause?.maxAttempts, 3);
    assert.equal(record.pause?.autoResume, true);
    assert.ok((record.pause?.nextEligibleAt ?? 0) <= Date.now() + 30_000);
    assert.ok((record.pause?.nextEligibleAt ?? 0) >= Date.now() + 29_000);
    assert.doesNotMatch(record.pause?.providerMessage ?? "", /SECRET_TOKEN/);
    assert.equal(record.options.usageLimitAttempt, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("provider-limit auto resume needs the run's args kept and sealed beside its record, and says why it is refused", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-provider-args-"));
  const ctx = fakeContext(cwd);
  const limited: LoadedWorkflow = {
    ...workflow("provider-args"),
    source: {
      kind: "file",
      path: "/extension/workflows/provider-args.ts",
      root: "/extension",
      fingerprint: "provider-args-source",
    },
    default: async () => {
      throw new WorkflowProviderUsageLimitError({
        stopReason: "error",
        providerMessage: "rate_limit_error",
      });
    },
  };
  const store = new ProjectWorkflowRunStore(cwd);
  const pausedRun = async (runId: string) => {
    await assert.rejects(runWorkflow(ctx, limited, "private invocation args", {
      runId,
      background: { sessionId: "workflow-run-store-test", requestedAt: 1 },
      autoResumeOnUsageLimit: true,
    }), WorkflowProviderUsageLimitError);
    const record = await store.load(runId);
    if (record?.state !== "paused") throw new Error("Expected provider pause record.");
    assert.equal(record.options.argumentsPresent, true);
    return record;
  };
  try {
    const sealed = await pausedRun("provider-args-run");
    assert.equal(sealed.pause?.autoResume, true);
    assert.match(sealed.argsDigest ?? "", /^[0-9a-f]{64}$/);
    assert.equal(await readFile(workflowRunArgsPath(cwd, "provider-args-run"), "utf8"), JSON.stringify("private invocation args"));
    assert.doesNotMatch(await readFile(workflowRunRecordPath(cwd, "provider-args-run"), "utf8"), /private invocation args/);

    // A directory where the args file goes makes the write fail: the run pauses without its args, and says so.
    await mkdir(workflowRunArgsPath(cwd, "provider-unkept-run"), { recursive: true });
    const unkept = await pausedRun("provider-unkept-run");
    assert.equal(unkept.argsDigest, undefined);
    assert.equal(unkept.pause?.autoResume, false);
    assert.match(unkept.message, /; it can resume from \S+\. No automatic resume: its arguments were not retained\.$/);
    assert.equal(unkept.health?.warnings.args_persist_failed, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("project run store atomically reloads records and isolates corrupt or future files", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-store-"));
  try {
    const store = new ProjectWorkflowRunStore(cwd);
    const agents = [
      { id: 1, label: "finder", status: "done" as const, toolUses: 1, startedAt: 2, doneAt: 3 },
      { id: 2, label: "slow", status: "skipped" as const, toolUses: 0, startedAt: 2, doneAt: 3 },
    ];
    await store.save(completedRecord("kept", 3, { phases: [{ title: "Find", agents }] }));
    const reloaded = await new ProjectWorkflowRunStore(cwd).load("kept");
    assert.equal(reloaded?.state, "completed");
    assert.equal(reloaded?.runId, "kept");
    assert.deepEqual(reloaded?.progress.phases[0]?.agents.map((agent) => agent.status), ["done", "skipped"]);
    assert.equal((await stat(workflowRunRecordPath(cwd, "kept"))).mode & 0o777, 0o600);

    const futureFields = { ...completedRecord("future-fields"), futureField: { nested: true } };
    await writeFile(workflowRunRecordPath(cwd, "future-fields"), `${JSON.stringify(futureFields)}\n`, "utf8");
    await writeFile(workflowRunRecordPath(cwd, "corrupt"), "{broken\n", "utf8");
    await writeFile(
      workflowRunRecordPath(cwd, "future-version"),
      `${JSON.stringify({ ...completedRecord("future-version"), version: 2 })}\n`,
      "utf8",
    );
    await writeFile(
      workflowRunRecordPath(cwd, "wrong-path"),
      `${JSON.stringify(completedRecord("different-id"))}\n`,
      "utf8",
    );
    await writeFile(
      workflowRunRecordPath(cwd, "invalid-state-fields"),
      `${JSON.stringify({ ...queuedRecord("invalid-state-fields"), message: "not valid while queued" })}\n`,
      "utf8",
    );
    await writeFile(`${workflowRunRecordPath(cwd, "interrupted")}.partial.tmp`, "partial", "utf8");

    assert.equal((await store.load("future-fields"))?.state, "completed");
    assert.equal(await store.load("corrupt"), undefined);
    assert.equal(await store.load("future-version"), undefined);
    assert.equal(await store.load("wrong-path"), undefined);
    assert.equal(await store.load("invalid-state-fields"), undefined);
    assert.deepEqual((await store.list()).map((record) => record.runId).sort(), ["future-fields", "kept"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("persisted run records exclude raw prompts transcripts logs details and credentials", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-privacy-"));
  try {
    const runId = "privacy";
    const sensitiveProgress = progress(runId, {
      phases: [{
        title: "Find",
        agents: [{ id: 1, label: "finder", status: "failed", toolUses: 1, error: "SECRET_AGENT_ERROR" }],
      }],
      lanes: [["Findings", [{
        lane: "Findings",
        title: "Visible finding",
        status: "warning",
        details: "SECRET_TOOL_OUTPUT",
        createdAt: 2,
      }]]],
      logs: ["SECRET_PROMPT_TEXT"],
    });
    const queued = createWorkflowRunRecord({
      runId,
      workflow: workflow(),
      options: resolveWorkflowRunOptions({
        onUsageSnapshot() {
          throw new Error("must never be serialized");
        },
      }, {}),
      progress: sensitiveProgress,
    });
    const completed = transitionWorkflowRun(
      transitionWorkflowRun(queued, { state: "running", progress: sensitiveProgress, at: 2 }),
      {
        state: "completed",
        progress: { ...sensitiveProgress, doneAt: 3 },
        usage: USAGE,
        result: {
          summary: "Visible result",
          prompt: "SECRET_RESULT_PROMPT",
          messages: ["SECRET_TRANSCRIPT"],
          nested: { apiKey: "SECRET_API_KEY", environment: { TOKEN: "SECRET_ENV" } },
        },
        at: 3,
      },
    );
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(completed);

    const content = await readFile(workflowRunRecordPath(cwd, runId), "utf8");
    assert.match(content, /Visible result/);
    assert.match(content, /Visible finding/);
    assert.doesNotMatch(content, /SECRET_/);
    assert.doesNotMatch(content, /onUsageSnapshot/);
    assert.deepEqual(completed.progress.logs, []);
    assert.equal(completed.progress.lanes[0]?.[1][0]?.details, undefined);
    assert.equal(completed.progress.phases[0]?.agents[0]?.error, undefined);

    const credentialFailure = transitionWorkflowRun(
      transitionWorkflowRun(queuedRecord("credential-failure"), {
        state: "running",
        progress: progress("credential-failure"),
        at: 2,
      }),
      {
        state: "failed",
        progress: progress("credential-failure", { doneAt: 3 }),
        usage: USAGE,
        error: new Error("authorization: Bearer SECRET_CREDENTIAL sk-proj-abcdefgh12345678"),
        at: 3,
      },
    );
    assert.doesNotMatch(credentialFailure.message ?? "", /SECRET_CREDENTIAL|sk-proj/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run record keeps which agents fell back to the host model, for the usage line's model mix", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-fallback-"));
  try {
    const recorder = createWorkflowUsageRecorder();
    const message = { role: "assistant", provider: "openai", model: "gpt-5.5", usage: { input: 1, output: 1, cost: { total: 0.01 } } };
    recorder.recordAgentSession({ label: "unrouted", hostFallback: true, messages: [message] });
    recorder.recordAgentSession({ label: "routed", messages: [message] });
    const runId = "fallback-record";
    const running = transitionWorkflowRun(queuedRecord(runId), { state: "running", progress: progress(runId), at: 2 });
    const completed = transitionWorkflowRun(running, {
      state: "completed",
      progress: progress(runId, { doneAt: 3 }),
      usage: recorder.snapshot(),
      result: { summary: "done" },
      at: 3,
    });
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(completed);

    assert.deepEqual((await store.load(runId))?.usage?.agents.map((agent) => [agent.label, agent.hostFallback]), [["unrouted", true], ["routed", undefined]]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run record keeps its health counts, row error codes and script error sites, never script errors or messages", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-health-"));
  try {
    const runId = "health-record";
    const failedProgress = progress(runId, {
      doneAt: 3,
      phases: [{
        title: "Verify",
        agents: [{ id: 1, label: "verify:db", status: "failed", toolUses: 0, error: "SECRET_AGENT_ERROR", errorCode: "WORKFLOW_AGENT_TIMEOUT" }],
      }],
      logs: ["SECRET_LOG_LINE"],
    });
    const timing = {
      wallMs: 10,
      agentMs: 5,
      peakConcurrency: 1,
      concurrencyCap: 4,
      queueWaitP95Ms: 0,
      queueWaitMs: 3,
      slowestAgents: [{ label: "verify:db", durationMs: 5 }],
    };
    const running = transitionWorkflowRun(queuedRecord(runId), { state: "running", progress: progress(runId), at: 2 });
    const failed = transitionWorkflowRun(running, {
      state: "failed",
      progress: failedProgress,
      usage: USAGE,
      error: new Error("boom"),
      health: {
        counts: { scriptErrors: 1, nullSlots: 1, journaledCalls: 2, unjournaledCalls: 1 },
        warnings: { schema_reprompt: 2 },
        authoring: { default_tools: 3 },
        timing,
        scriptErrors: [{
          kind: "pipeline",
          indexes: [0, 2, 5, 7],
          count: 4,
          stage: 2,
          line: 12,
          name: "SECRET_NAME",
          message: "SECRET_SCRIPT_ERROR",
          excerpt: "at script line 12: SECRET_SCRIPT_LINE",
        }],
        authoringExamples: { default_tools: ["SECRET_LABEL"] },
        failureLine: 30,
      },
      at: 3,
    });
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(failed);

    assert.doesNotMatch(await readFile(workflowRunRecordPath(cwd, runId), "utf8"), /SECRET_/);
    const loaded = await store.load(runId);
    assert.deepEqual(loaded?.health, {
      counts: { scriptErrors: 1, nullSlots: 1, journaledCalls: 2, unjournaledCalls: 1 },
      warnings: { schema_reprompt: 2 },
      authoring: { default_tools: 3 },
      scriptErrors: [{ kind: "pipeline", indexes: [0, 2, 5], count: 4, stage: 2, line: 12 }],
      failureLine: 30,
      timing,
    });
    assert.equal(loaded?.progress.phases[0]?.agents[0]?.errorCode, "WORKFLOW_AGENT_TIMEOUT");
    assert.equal(loaded?.progress.phases[0]?.agents[0]?.error, undefined);
    if (!loaded) throw new Error("expected the health record to load");
    assert.match(formatWorkflowRunDetails(loaded, { activeRunIds: new Set(), resumedAs: new Map() }), /^- Verify \/ verify:db: failed \(WORKFLOW_AGENT_TIMEOUT\)$/m);

    // A record written before health and row codes existed still loads.
    await store.save({
      ...failed,
      health: undefined,
      progress: {
        ...failed.progress,
        phases: failed.progress.phases.map((phase) => ({ ...phase, agents: phase.agents.map((agent) => ({ ...agent, errorCode: undefined })) })),
      },
    });
    const legacy = await readFile(workflowRunRecordPath(cwd, runId), "utf8");
    assert.doesNotMatch(legacy, /"health"|"errorCode"/);
    assert.equal((await store.load(runId))?.state, "failed");
    // So does one a later version wrote: a row code or script error site this version cannot read is dropped.
    await writeFile(
      workflowRunRecordPath(cwd, runId),
      legacy
        .replace('"status":"failed"', '"status":"failed","errorCode":"WORKFLOW_FROM_A_LATER_VERSION"')
        .replace('"progress":', '"health":{"counts":{},"warnings":{},"scriptErrors":[{"kind":"map","indexes":[0],"count":1},{"kind":"parallel","indexes":[1],"count":1}]},"progress":'),
    );
    const later = await store.load(runId);
    assert.equal(later?.state, "failed");
    assert.equal(later?.progress.phases[0]?.agents[0]?.status, "failed");
    assert.equal(later?.progress.phases[0]?.agents[0]?.errorCode, undefined);
    assert.deepEqual(later?.health?.scriptErrors, [{ kind: "parallel", indexes: [1], count: 1 }]);
    await store.save({ ...failed, health: { counts: {}, warnings: {}, authoring: { default_tools: 1 } } });
    const withAuthoring = await readFile(workflowRunRecordPath(cwd, runId), "utf8");
    await writeFile(workflowRunRecordPath(cwd, runId), withAuthoring.replace('"default_tools":1', '"default_tools":"SECRET_LABEL"'));
    assert.equal(await store.load(runId), undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run record keeps its end-of-run workspace fingerprint and resume trust outcome, dropping an outcome it does not know", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-trust-"));
  try {
    const runId = "trust-record";
    const fingerprint = "a".repeat(64);
    const running = transitionWorkflowRun(queuedRecord(runId), { state: "running", progress: progress(runId), at: 2 });
    const failed = transitionWorkflowRun(running, {
      state: "failed",
      progress: progress(runId, { doneAt: 3 }),
      usage: USAGE,
      error: new Error("boom"),
      health: { counts: { unjournaledCalls: 1, unverifiedCalls: 1 }, warnings: {}, resumeTrust: "workspace-changed" },
      workspaceFingerprintAtEnd: fingerprint,
      at: 3,
    });
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(failed);

    const loaded = await store.load(runId);
    assert.equal(loaded?.workspaceFingerprintAtEnd, fingerprint);
    assert.deepEqual(loaded?.health?.counts, { unjournaledCalls: 1, unverifiedCalls: 1 });
    assert.equal(loaded?.health?.resumeTrust, "workspace-changed");

    const path = workflowRunRecordPath(cwd, runId);
    const saved = await readFile(path, "utf8");
    await writeFile(path, saved.replace('"resumeTrust":"workspace-changed"', '"resumeTrust":"from-a-later-version"'));
    const later = await store.load(runId);
    assert.equal(later?.state, "failed");
    assert.equal(later?.health?.resumeTrust, undefined);

    await writeFile(path, saved.replace(fingerprint, "not-a-hash"));
    assert.equal(await store.load(runId), undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run record names its salvaged patches by file name, refuses a path, and pruning it removes only its own patches", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-patches-"));
  try {
    const runId = "patch-run";
    const running = transitionWorkflowRun(queuedRecord(runId), { state: "running", progress: progress(runId), at: 2 });
    const failed = transitionWorkflowRun(running, {
      state: "failed",
      progress: progress(runId, { doneAt: 3 }),
      usage: USAGE,
      error: new Error("boom"),
      health: { counts: {}, warnings: {}, salvagedPatches: { count: 1, files: ["patch-run.fix-auth.patch"] } },
      at: 3,
    });
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(failed);
    await store.save(completedRecord("patch-run.b", 4));
    const dir = join(cwd, ".pi", ".workflow-runs");
    for (const file of ["patch-run.fix-auth.patch", "patch-run.b.fix-db.patch", "patch-run.notes.txt"]) await writeFile(join(dir, file), "diff\n");

    assert.deepEqual((await store.load(runId))?.health?.salvagedPatches, { count: 1, files: ["patch-run.fix-auth.patch"] });
    const path = workflowRunRecordPath(cwd, runId);
    const saved = await readFile(path, "utf8");
    await writeFile(path, saved.replace('"patch-run.fix-auth.patch"', '"../../outside.patch"'));
    assert.equal(await store.load(runId), undefined, "a record naming a path outside the runs directory does not load");
    await writeFile(path, saved);

    // Keep the newer record only: the older run's patch goes, the other run's patch and unrelated files stay.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save(completedRecord("patch-run.b", 5));
    await store.prune(1);
    await assert.rejects(() => stat(join(dir, "patch-run.fix-auth.patch")));
    await stat(join(dir, "patch-run.b.fix-db.patch"));
    await stat(join(dir, "patch-run.notes.txt"));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a resumed run's record keeps its resume accounting by fixed key only, dropping a key it does not know", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-resume-accounting-"));
  try {
    const runId = "accounting-record";
    const diagnostics = new RunDiagnostics({ semaphore: new Semaphore(1), resuming: true });
    diagnostics.recordResumeOutcome("SECRET_LABEL", { kind: "invalidated", reason: "repository replay does not support tracked symbolic links: SECRET_PATH" });
    diagnostics.recordResumeOutcome("find:1", { kind: "disabled", reason: "git unstaged diff capture failed (exit 128: fatal: SECRET_OUTPUT)" });
    diagnostics.recordResumeOutcome("find:2", { kind: "replayed" });
    diagnostics.recordUnpoliciedCall("SECRET_UNPOLICIED");
    const health = diagnostics.snapshot();
    assert.ok(health.resumeExamples !== undefined && health.unpolicied !== undefined, "the transcript has the reason text and labels");

    const running = transitionWorkflowRun(queuedRecord(runId), { state: "running", progress: progress(runId), at: 2 });
    const failed = transitionWorkflowRun(running, { state: "failed", progress: progress(runId, { doneAt: 3 }), usage: USAGE, error: new Error("boom"), health, at: 3 });
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(failed);

    const path = workflowRunRecordPath(cwd, runId);
    const saved = await readFile(path, "utf8");
    assert.doesNotMatch(saved, /SECRET_/);
    const expected = { replayed: 1, "invalidated:unsupported-repository": 1, "disabled:unverifiable": 1 };
    assert.deepEqual((await store.load(runId))?.health?.resume, expected);

    // A key a later version added is dropped as the record loads; the rest of the record still reads.
    await writeFile(path, saved.replace('"replayed":1', '"replayed":1,"invalidated:from-a-later-version":2'));
    const later = await store.load(runId);
    assert.equal(later?.state, "failed");
    assert.deepEqual(later?.health?.resume, expected);
    // A record written before resume accounting existed has none.
    await store.save({ ...failed, health: { counts: {}, warnings: {} } });
    assert.equal((await store.load(runId))?.health?.resume, undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run record keeps what the script reserved of its budget, and still loads records written before it", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-budget-reserve-"));
  try {
    const runId = "reserve-record";
    const usage = createWorkflowUsageRecorder();
    const budget = createBudget(100_000, usage);
    const diagnostics = new RunDiagnostics({ semaphore: new Semaphore(1), budget });
    assert.equal(diagnostics.snapshot().budget, undefined, "nothing reserved, nothing to show");
    budget.reserve(20_000);
    const health = diagnostics.snapshot();
    assert.deepEqual(health.budget, { total: 100_000, reserved: 20_000 });

    const running = transitionWorkflowRun(queuedRecord(runId), { state: "running", progress: progress(runId), at: 2 });
    const failed = transitionWorkflowRun(running, { state: "failed", progress: progress(runId, { doneAt: 3 }), usage: USAGE, error: new Error("boom"), health, at: 3 });
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(failed);
    assert.deepEqual((await store.load(runId))?.health?.budget, { total: 100_000, reserved: 20_000 });

    await store.save({ ...failed, health: { counts: {}, warnings: {} } });
    const older = await store.load(runId);
    assert.equal(older?.state, "failed");
    assert.equal(older?.health?.budget, undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run record keeps the provider cooldowns and usage window its run met, bounded, and still loads records written before them", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-provider-limits-"));
  try {
    const runId = "provider-limits-record";
    const resetAt = Date.UTC(2026, 11, 10, 15);
    const longProvider = "p".repeat(300);
    const running = transitionWorkflowRun(queuedRecord(runId), { state: "running", progress: progress(runId), at: 2 });
    const completed = transitionWorkflowRun(running, {
      state: "completed",
      progress: progress(runId, { doneAt: 3 }),
      usage: USAGE,
      result: null,
      health: {
        counts: { refusedUsageLimit: 2 },
        warnings: {},
        providerCooldowns: [
          { provider: "anthropic", throttles: 2, waitMs: 45_000 },
          { provider: longProvider, throttles: 1, waitMs: 0 },
        ],
        usageLimit: { provider: "anthropic", resetAt },
      },
      at: 3,
    });
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(completed);
    const loaded = (await store.load(runId))?.health;
    assert.equal(loaded?.counts.refusedUsageLimit, 2);
    assert.deepEqual(loaded?.usageLimit, { provider: "anthropic", resetAt });
    assert.equal(loaded?.providerCooldowns?.length, 2);
    assert.deepEqual(loaded?.providerCooldowns?.[0], { provider: "anthropic", throttles: 2, waitMs: 45_000 });
    assert.ok((loaded?.providerCooldowns?.[1]?.provider.length ?? 0) <= 128);

    await store.save({ ...completed, health: { counts: {}, warnings: {} } });
    const older = await store.load(runId);
    assert.equal(older?.state, "completed");
    assert.equal(older?.health?.providerCooldowns, undefined);
    assert.equal(older?.health?.usageLimit, undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a synchronous run that reaches a usage window completes unpaused, and its report times the resume call for the reset", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-usage-window-"));
  try {
    const now = Date.UTC(2026, 11, 10, 12);
    const message = {
      ...assistantTextMessage(""),
      provider: "anthropic",
      stopReason: "error" as const,
      errorMessage: "429 rate_limit_error: anthropic-ratelimit-unified-reset: 2026-12-10T15:00:00Z",
    };
    let sessions = 0;
    const createSession: CreateAgentSession = async () => {
      sessions++;
      const listeners = new Set<AgentSessionEventListener>();
      return {
        session: createAgentRunnerSession({
          messages: [message],
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          async prompt() {
            for (const listener of listeners) listener({ type: "message_end", message });
          },
        }),
      };
    };
    const mod: LoadedWorkflow = {
      ...workflow("usage-window"),
      default: async (api) => await api.parallel([
        () => api.agent("first", { label: "limited" }),
        () => api.agent("second", { label: "queued" }),
      ]),
    };
    let diagnostics: RunDiagnosticsSnapshot | undefined;
    let finalProgress: WorkflowProgressSnapshot | undefined;
    let metadata: WorkflowRunMetadata | undefined;

    const result = await runWorkflow(fakeContext(cwd), mod, "", {
      runId: "usage-window-run",
      concurrency: 1,
      onDiagnosticsSnapshot(value) {
        diagnostics = value;
      },
      onProgressSnapshot(value) {
        finalProgress = value;
      },
      onRunMetadata(value) {
        metadata = value;
      },
    }, {
      createSession,
      retryScheduler: { async sleep() {}, now: () => now },
      providerCooldowns: new ProviderCooldowns(),
    });
    const record = await new ProjectWorkflowRunStore(cwd).load("usage-window-run");

    assert.deepEqual(result, [null, null]);
    assert.equal(sessions, 1, "the queued agent was refused without a session");
    // Completed, not paused: a synchronous run is never resumed in the background.
    assert.equal(record?.state, "completed");
    assert.equal(record?.health?.counts.refusedUsageLimit, 2);
    assert.deepEqual(record?.health?.usageLimit, { provider: "anthropic", resetAt: Date.UTC(2026, 11, 10, 15) });

    const report = workflowRunReport({ name: "usage-window", mod, args: "", progress: finalProgress, diagnostics, run: metadata });
    assert.ok(report.health?.includes(
      "Provider usage limit: anthropic reached a usage window, so the run started no new agents after it (resets 2026-12-10T15:00:00.000Z)",
    ));
    assert.match(report.recovery?.at(-1) ?? "", /^Next: after 2026-12-10T15:00:00\.000Z, when the provider usage limit lifts, call workflow \{ name: "usage-window"/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("result capture is bounded and never executes accessors", () => {
  let accessed = false;
  const value = Object.defineProperty({ summary: "ok" }, "computed", {
    enumerable: true,
    get() {
      accessed = true;
      return "secret";
    },
  });
  assert.deepEqual(captureWorkflowRunResult(value), {
    kind: "value",
    value: { summary: "ok", computed: "[redacted]" },
  });
  assert.equal(accessed, false);

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.deepEqual(captureWorkflowRunResult(cyclic), {
    kind: "unavailable",
    reason: "result contains a cycle",
  });

  const sparse = new Array(20_000);
  assert.deepEqual(captureWorkflowRunResult(sparse), {
    kind: "unavailable",
    reason: "result exceeded 16384 values",
  });
});

test("run record snapshots cap repeated progress and usage collections", () => {
  const runId = "bounded-snapshot";
  const counters = Array.from({ length: 205 }, (_value, index) => ({
    key: `counter-${index}`,
    label: `Counter ${index}`,
    value: index,
  }));
  const usage: WorkflowUsageSnapshot = {
    agents: Array.from({ length: 1_005 }, (_value, index) => ({
      label: `agent-${index}`,
      assistantMessages: 1,
      usage: emptyWorkflowUsageTotals(),
    })),
    totals: emptyWorkflowUsageTotals(),
    assistantMessages: 1_005,
  };
  const record = createWorkflowRunRecord({
    runId,
    workflow: workflow(),
    options: resolveWorkflowRunOptions({}, {}),
    progress: progress(runId, {
      phases: Array.from({ length: 205 }, (_value, index) => ({ title: `phase-${index}`, agents: [] })),
      counters,
      summary: counters.map((counter) => [counter.key, counter.value]),
      lanes: Array.from({ length: 55 }, (_value, laneIndex) => [
        `lane-${laneIndex}`,
        Array.from({ length: 205 }, (_item, itemIndex) => ({
          lane: `lane-${laneIndex}`,
          title: `item-${itemIndex}`,
          status: "pending" as const,
          createdAt: itemIndex,
        })),
      ]),
      laneOverflow: Array.from({ length: 55 }, (_value, index) => [`lane-${index}`, index]),
      usage,
    }),
  });

  assert.equal(record.progress.phases.length, 200);
  assert.equal(record.progress.counters.length, 200);
  assert.equal(record.progress.summary.length, 200);
  assert.equal(record.progress.lanes.length, 50);
  assert.equal(record.progress.lanes[0]?.[1].length, 200);
  assert.equal(record.progress.laneOverflow.length, 50);
  assert.equal(record.progress.usage?.agents.length, 1_000);
  assert.equal(record.progress.usage?.agents[0]?.label, "agent-5");
});

test("durable writer coalesces progress while preserving the terminal record", async () => {
  let releaseFirstSave: (() => void) | undefined;
  const firstSave = new Promise<void>((resolve) => {
    releaseFirstSave = resolve;
  });
  const saved: WorkflowRunRecord[] = [];
  let saves = 0;
  const store: WorkflowRunStore = {
    async save(record) {
      saves++;
      if (saves === 1) await firstSave;
      saved.push(record);
    },
    async load() {
      return undefined;
    },
    async list() {
      return [];
    },
    async prune() {},
  };
  const durable = new DurableWorkflowRun(store, queuedRecord("coalesced"));
  durable.transition({ state: "running", progress: progress("coalesced"), at: 2 });
  durable.updateProgress(progress("coalesced", { currentPhase: "Find" }), 3);
  durable.transition({
    state: "completed",
    progress: progress("coalesced", { currentPhase: "Done", doneAt: 4 }),
    usage: USAGE,
    result: "done",
    at: 4,
  });
  releaseFirstSave?.();
  await durable.flush();

  assert.equal(saved[0]?.state, "queued");
  assert.equal(saved.at(-1)?.state, "completed");
  assert.equal(saved.at(-1)?.progress.currentPhase, "Done");
  assert.ok(saved.length < 4);

  // Code a stopped script left behind may still log; the ended record is no longer this run's to write.
  const settled = saved.length;
  durable.updateProgress(progress("coalesced", { currentPhase: "Late" }), 5);
  await durable.flush();
  assert.equal(saved.length, settled);
});

test("run record retention keeps only the newest configured records", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-prune-"));
  try {
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(completedRecord("old", 2));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save(completedRecord("middle", 3));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save(completedRecord("new", 4));

    await store.prune(1);
    assert.deepEqual((await store.list()).map((record) => record.runId), ["new"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the runs directory ignores its own files without replacing an existing ignore file", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-gitignore-"));
  try {
    await new ProjectWorkflowRunStore(cwd).save(completedRecord("ignored-run"));
    const ignorePath = join(cwd, ".pi", ".workflow-runs", ".gitignore");
    assert.equal(await readFile(ignorePath, "utf8"), "*\n");

    await writeFile(ignorePath, "# kept by the user\n*\n");
    await new ProjectWorkflowRunStore(cwd).save(completedRecord("second-run"));
    assert.equal(await readFile(ignorePath, "utf8"), "# kept by the user\n*\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run's args persist beside its record only when present, and pruning the record removes them", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-args-"));
  try {
    let metadata: WorkflowRunMetadata | undefined;
    await runWorkflow(fakeContext(cwd), workflow("args-shape"), { files: ["a.ts"] }, {
      runId: "args-run",
      onRunMetadata(value) {
        metadata = value;
      },
    });
    await runWorkflow(fakeContext(cwd), workflow("args-shape"), "", { runId: "no-args-run" });
    const store = new ProjectWorkflowRunStore(cwd);

    const record = await store.load("args-run");
    assert.equal(await readFile(workflowRunArgsPath(cwd, "args-run"), "utf8"), '{"files":["a.ts"]}');
    assert.equal(metadata?.argsSealed, true);
    assert.deepEqual(record && await readSealedWorkflowRunArgs(cwd, record), { kind: "sealed", input: { files: ["a.ts"] } });
    const bare = await store.load("no-args-run");
    assert.equal(bare?.argsDigest, undefined);
    assert.equal(bare?.scriptSeal, undefined, "an inline run with neither its script nor args kept has nothing to seal");
    await assert.rejects(() => stat(workflowRunArgsPath(cwd, "no-args-run")));
    // A registered workflow's run is sealed without args too, so the workflow tool resumes it from a later session.
    const registered: LoadedWorkflow = { ...workflow("registered"), source: { kind: "file", path: "/workflows/registered.ts", root: "/workflows", fingerprint: "source:registered" } };
    await runWorkflow(fakeContext(cwd), registered, "", { runId: "registered-run" });
    const sealed = await store.load("registered-run");
    assert.equal(sealed?.argsDigest, undefined);
    assert.equal(sealed && await isSealedByThisInstall(sealed), true);
    assert.equal(bare && await isSealedByThisInstall(bare), false);

    await store.prune(0);
    await assert.rejects(() => stat(workflowRunArgsPath(cwd, "args-run")));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an inline run persists its script beside the record, and pruning the record removes it", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-script-"));
  try {
    const source = 'export const meta = { name: "persisted-inline", description: "" };\nexport default async function run() { return "ok"; }\n';
    let metadata: WorkflowRunMetadata | undefined;
    await runWorkflow(fakeContext(cwd), compileInlineWorkflow(source), "", {
      runId: "inline-script-run",
      onRunMetadata(value) {
        metadata = value;
      },
    });
    await runWorkflow(fakeContext(cwd), workflow("registered-shape"), "", { runId: "no-script-run" });
    const store = new ProjectWorkflowRunStore(cwd);

    assert.equal((await store.load("inline-script-run"))?.scriptFile, "inline-script-run.script.js");
    assert.equal(metadata?.scriptPath, workflowRunScriptPath(cwd, "inline-script-run"));
    assert.equal(await readFile(workflowRunScriptPath(cwd, "inline-script-run"), "utf8"), source);
    assert.equal((await store.load("no-script-run"))?.scriptFile, undefined);

    await store.prune(0);
    await assert.rejects(() => stat(workflowRunScriptPath(cwd, "inline-script-run")));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an inline run's persisted script is read only under this install's seal, and only while it still matches", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-sealed-script-"));
  try {
    const source = 'export const meta = { name: "sealed-read", description: "" };\nexport default async function run() { return "ok"; }\n';
    await runWorkflow(fakeContext(cwd), compileInlineWorkflow(source), "", { runId: "sealed-read-run" });
    const record = await new ProjectWorkflowRunStore(cwd).load("sealed-read-run");
    if (record?.workflow.sourceFingerprint === undefined) throw new Error("expected a sealed inline run record");
    const path = workflowRunScriptPath(cwd, "sealed-read-run");

    assert.deepEqual(await readSealedWorkflowRunScript(cwd, record), { kind: "sealed", source, fingerprint: record.workflow.sourceFingerprint });
    // A record without this install's seal is refused before its script is read, even when the script is gone.
    await rm(path);
    assert.deepEqual(await readSealedWorkflowRunScript(cwd, { ...record, scriptSeal: undefined }), { kind: "unsealed" });
    assert.deepEqual(await readSealedWorkflowRunScript(cwd, { ...record, scriptSeal: "0".repeat(64) }), { kind: "unsealed" });
    assert.deepEqual(await readSealedWorkflowRunScript(cwd, { ...record, argsDigest: "d".repeat(64) }), { kind: "unsealed" }, "the seal covers the args digest too");
    assert.equal((await readSealedWorkflowRunScript(cwd, record)).kind, "unavailable");
    await writeFile(path, source.replace('"ok"', '"edited"'));
    assert.deepEqual(await readSealedWorkflowRunScript(cwd, record), { kind: "changed" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("runWorkflow persists one stable identity across metadata progress journal and result", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-integration-"));
  try {
    let metadata: WorkflowRunMetadata | undefined;
    let finalProgress: WorkflowProgressSnapshot | undefined;
    const mod = workflow("integrated");
    const result = await runWorkflow(fakeContext(cwd), mod, "SECRET_RAW_ARGS", {
      runId: "integrated-run",
      concurrency: 3,
      onRunMetadata(value) {
        metadata = value;
      },
      onProgressSnapshot(value) {
        finalProgress = value;
      },
    });
    const record = await new ProjectWorkflowRunStore(cwd).load("integrated-run");
    const content = await readFile(workflowRunRecordPath(cwd, "integrated-run"), "utf8");

    assert.deepEqual(result, { summary: "done" });
    assert.equal(metadata?.runId, "integrated-run");
    assert.equal(finalProgress?.runId, "integrated-run");
    assert.equal(record?.runId, "integrated-run");
    assert.equal(record?.journalFile, "integrated-run.jsonl");
    assert.equal(record?.state, "completed");
    assert.equal(record?.options.concurrency, 3);
    assert.equal(record?.options.argumentsPresent, true);
    assert.deepEqual(record?.result, { kind: "value", value: { summary: "done" } });
    assert.doesNotMatch(content, /SECRET_RAW_ARGS/);
    assert.equal(metadata?.recordPath, workflowRunRecordPath(cwd, "integrated-run"));
    assert.equal((await stat(metadata?.journalPath ?? "")).isFile(), true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("runWorkflow persists failed outcomes without a stack or transcript", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-failed-"));
  try {
    const mod: LoadedWorkflow = {
      ...workflow("failed-integration"),
      default: async () => {
        throw new Error("expected failure");
      },
    };
    await assert.rejects(() => runWorkflow(fakeContext(cwd), mod, "", { runId: "failed-run" }), /expected failure/);
    const record = await new ProjectWorkflowRunStore(cwd).load("failed-run");

    assert.equal(record?.state, "failed");
    assert.equal(record?.result, undefined);
    assert.equal(record?.message, "expected failure");
    assert.equal(typeof record?.endedAt, "number");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("runWorkflow persists an undefined rejection as a failed outcome", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-undefined-failure-"));
  try {
    const mod: LoadedWorkflow = {
      ...workflow("undefined-failure"),
      default: async () => await Promise.reject(undefined),
    };
    let rejected = false;
    try {
      await runWorkflow(fakeContext(cwd), mod, "", { runId: "undefined-failure-run" });
    } catch (error) {
      rejected = true;
      assert.equal(error, undefined);
    }
    const record = await new ProjectWorkflowRunStore(cwd).load("undefined-failure-run");

    assert.equal(rejected, true);
    assert.equal(record?.state, "failed");
    assert.equal(record?.message, "undefined");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
