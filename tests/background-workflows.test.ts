import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  BackgroundWorkflowCoordinator,
  backgroundOrigin,
  backgroundResultDetails,
  formatBackgroundDelivery,
  readSealedRunScript,
} from "../.pi/extensions/pi-workflow-engine/src/background-workflows.ts";
import { raceWithAbort } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import { isRecord } from "../.pi/extensions/pi-workflow-engine/src/guards.ts";
import { runWorkflow } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { compileInlineWorkflow } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { resolveWorkflowRunOptions, type ResolvedWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import { createProviderUsageLimitPauseRecord, WorkflowProviderUsageLimitError } from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import { emptyWorkflowUsageTotals } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import type { LoadedWorkflow } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import {
  createWorkflowRunRecord,
  transitionWorkflowRun,
  type WorkflowRunRecord,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import { ProjectWorkflowRunStore } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { WORKFLOW_DIAGNOSIS_GUIDANCE } from "../.pi/extensions/pi-workflow-engine/src/workflow-result-context.ts";
import { createTestTheme, plain } from "./fixtures/theme.ts";

interface SessionHarness {
  readonly branch: unknown[];
  readonly activeBranch?: unknown[];
  idle: boolean;
}

interface SentMessage {
  readonly customType: string;
  readonly content: string;
  readonly details?: unknown;
}

function workflow(name: string, run: LoadedWorkflow["default"]): LoadedWorkflow {
  return {
    meta: { name, description: `${name} test workflow` },
    default: run,
    source: { kind: "fingerprint", fingerprint: `source:${name}` },
  };
}

function progress(runId: string): WorkflowProgressSnapshot {
  return {
    runId,
    title: "background test",
    startedAt: 1,
    currentPhase: "Workflow",
    phases: [],
    counters: [],
    summary: [],
    lanes: [],
    laneOverflow: [],
    logs: [],
  };
}

function context(cwd: string, sessionId: string, harness: SessionHarness): ExtensionContext {
  return {
    cwd,
    mode: "tui",
    hasUI: false,
    model: undefined,
    modelRegistry: { find: () => undefined },
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionId: () => sessionId,
      getBranch: () => harness.activeBranch ?? harness.branch,
      getEntries: () => harness.branch,
    },
    isIdle: () => harness.idle,
    signal: undefined,
  } as unknown as ExtensionContext;
}

function fakePi(harness: SessionHarness, sent: SentMessage[]): Pick<ExtensionAPI, "sendMessage"> {
  return {
    sendMessage(message) {
      sent.push(message as SentMessage);
      harness.branch.push({
        type: "message",
        message: {
          role: "custom",
          customType: message.customType,
          content: message.content,
          display: message.display,
          details: message.details,
        },
      });
    },
  };
}

async function startRun(
  coordinator: BackgroundWorkflowCoordinator,
  ctx: ExtensionContext,
  mod: LoadedWorkflow,
  runId: string,
): Promise<void> {
  await coordinator.start({
    ctx,
    runId,
    name: mod.meta.name,
    async run(signal, onStarted) {
      await runWorkflow(
        { ...ctx, signal },
        mod,
        "",
        {
          runId,
          signal,
          background: backgroundOrigin(ctx, 1),
          onRunMetadata: () => onStarted(),
        },
      );
    },
  });
}

test("background start returns after durable metadata and delivers success once the session is idle", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-success-"));
  const harness: SessionHarness = { branch: [], idle: false };
  const sent: SentMessage[] = [];
  const ctx = context(cwd, "session-success", harness);
  const coordinator = new BackgroundWorkflowCoordinator(fakePi(harness, sent));
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await startRun(coordinator, ctx, workflow("background-success", async () => {
      await gate;
      return { summary: "Background success.", areas: ["engine"] };
    }), "background-success-run");

    assert.equal((await new ProjectWorkflowRunStore(cwd).load("background-success-run"))?.state, "running");
    assert.equal(sent.length, 0);
    release?.();
    await waitFor(async () => (await new ProjectWorkflowRunStore(cwd).load("background-success-run"))?.state === "completed");
    assert.equal(sent.length, 0);

    harness.idle = true;
    // The run settles after its record says "completed"; idle events may arrive before or after it is queued.
    await coordinator.agentSettled(ctx);
    await waitFor(async () => {
      await coordinator.agentSettled(ctx);
      return sent.length > 0;
    });
    await coordinator.agentSettled(ctx);
    const record = await new ProjectWorkflowRunStore(cwd).load("background-success-run");
    assert.equal(sent.length, 1);
    assert.match(sent[0]?.content ?? "", /Run ID: background-success-run/);
    assert.match(sent[0]?.content ?? "", /Background success/);
    // The delivery carries the full result so it renders like a foreground run.
    const details = sent[0]?.details;
    assert.ok(isRecord(details));
    assert.deepEqual(details.result, { summary: "Background success.", areas: ["engine"] });
    assert.equal(record?.background?.delivery.state, "delivered");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

function recordingPi(harness: SessionHarness, deliveries: Array<{ runId: unknown; triggerTurn: boolean | undefined }>): Pick<ExtensionAPI, "sendMessage"> {
  const sent: SentMessage[] = [];
  const pi = fakePi(harness, sent);
  return {
    sendMessage(message, options) {
      pi.sendMessage(message, options);
      deliveries.push({ runId: isRecord(message.details) ? message.details.runId : undefined, triggerTurn: options?.triggerTurn });
    },
  };
}

test("a run started under Dynamax wakes the agent unless the user stopped it or its resume is already scheduled", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-wake-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-wake", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const limit = new WorkflowProviderUsageLimitError({ stopReason: "error", providerMessage: "HTTP 429", provider: "openai" });
  const finished: Array<[string, boolean, (running: WorkflowRunRecord, options: ResolvedWorkflowRunOptions) => WorkflowRunRecord]> = [
    ["woken-completed", true, (running) => transitionWorkflowRun(running, { state: "completed", progress: progress(running.runId), usage, result: { summary: "done" }, at: 3 })],
    ["silent-completed", false, (running) => transitionWorkflowRun(running, { state: "completed", progress: progress(running.runId), usage, result: { summary: "done" }, at: 3 })],
    ["woken-stopped", true, (running) => transitionWorkflowRun(running, { state: "stopped", progress: progress(running.runId), usage, error: new Error("stopped"), at: 3 })],
    ["woken-paused-resuming", true, (running, options) =>
      transitionWorkflowRun(running, { state: "paused", progress: progress(running.runId), ...createProviderUsageLimitPauseRecord(limit, options, true), at: 3 })],
  ];
  const deliveries: Array<{ runId: unknown; triggerTurn: boolean | undefined }> = [];
  try {
    for (const [runId, wakeOnComplete, finish] of finished) {
      const options = resolveWorkflowRunOptions({ background: backgroundOrigin(ctx, 1, wakeOnComplete), autoResumeOnUsageLimit: true });
      const queued = createWorkflowRunRecord({ runId, workflow: workflow(runId, async () => undefined), options, progress: progress(runId) });
      await store.save(finish(transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: 2 }), options));
    }
    await new BackgroundWorkflowCoordinator(recordingPi(harness, deliveries)).sessionStarted(ctx);

    assert.deepEqual(
      [...deliveries].sort((left, right) => String(left.runId).localeCompare(String(right.runId))),
      [
        { runId: "silent-completed", triggerTurn: false },
        { runId: "woken-completed", triggerTurn: true },
        // The scheduled resume's own completion wakes the agent instead.
        { runId: "woken-paused-resuming", triggerTurn: false },
        { runId: "woken-stopped", triggerTurn: false },
      ],
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

/** The run file lines a delivery names, relative to the workflow cwd. */
function runFileLines(runId: string): string[] {
  const dir = join(".pi", ".workflow-runs");
  return [
    `Record: ${join(dir, `${runId}.run.json`)}`,
    `Script: ${join(dir, `${runId}.script.js`)}`,
    `Journal: ${join(dir, `${runId}.jsonl`)}`,
    WORKFLOW_DIAGNOSIS_GUIDANCE,
  ];
}

function inlineWorkflow(name: string, run: LoadedWorkflow["default"]): LoadedWorkflow {
  return { ...workflow(name, run), inlineScript: `export const meta = { name: "${name}", description: "inline" };` };
}

test("a woken delivery carries the full result and run files, while a silent one keeps the summary", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-content-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-content", harness);
  const result = { summary: "Review done.", findings: [{ id: "F1", detail: "off-by-one in the pager" }] };
  try {
    for (const [runId, wakeOnComplete] of [["background-woken-content", true], ["background-silent-content", false]] as const) {
      await runWorkflow(ctx, inlineWorkflow(runId, async () => result), "", {
        runId,
        background: backgroundOrigin(ctx, 1, wakeOnComplete),
      });
    }
    const sent: SentMessage[] = [];
    await new BackgroundWorkflowCoordinator(fakePi(harness, sent)).sessionStarted(ctx);
    const content = (runId: string) =>
      sent.find((message) => isRecord(message.details) && message.details.runId === runId)?.content ?? "";

    // pi hands the model only a custom message's content, so a woken agent needs the result there.
    const woken = content("background-woken-content");
    assert.match(woken, /"detail": "off-by-one in the pager"/);
    for (const line of runFileLines("background-woken-content")) assert.ok(woken.includes(line), line);

    const silent = content("background-silent-content");
    assert.match(silent, /Review done\./);
    assert.doesNotMatch(silent, /off-by-one/);
    for (const line of runFileLines("background-silent-content")) assert.ok(silent.includes(line), line);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a woken delivery of a failed inline run carries its whole error and run files", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-failed-inline-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-failed-inline", harness);
  const runId = "background-failed-inline";
  // Longer than the silent summary's bound, so the woken agent must not get a truncated error.
  const error = `inline script broke: ${"step failed; ".repeat(60)}end of error`;
  try {
    await assert.rejects(
      runWorkflow(ctx, inlineWorkflow(runId, async () => {
        throw new Error(error);
      }), "", { runId, background: backgroundOrigin(ctx, 1, true) }),
      /inline script broke/,
    );
    const sent: SentMessage[] = [];
    await new BackgroundWorkflowCoordinator(fakePi(harness, sent)).sessionStarted(ctx);

    assert.equal(sent.length, 1);
    const content = sent[0]?.content ?? "";
    assert.match(content, /State: failed/);
    assert.ok(content.includes(`Workflow failed: ${error}`));
    for (const line of runFileLines(runId)) assert.ok(content.includes(line), line);
    // A delivery after a restart has only the record's counts and codes, never its log lines.
    assert.match(content, /State: failed\n\nHealth: no agents ran · 1 script error\nTime: \S+ wall\n\nWorkflow failed/);
    assert.doesNotMatch(content, /Recent log/);
    const scriptPath = join(".pi", ".workflow-runs", `${runId}.script.js`);
    assert.ok(
      content.includes(`Next: fix the script errors in ${scriptPath} (or the sub-workflow script they name), then call workflow { scriptPath: "${scriptPath}", resumeFromRunId: "${runId}" } to resume this run.
Replay: no agent call completed, so a resume runs every call.`),
      content,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a delivery prefers the run's in-process transcript, and names a resume call only for a run that needs one", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-transcript-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-transcript", harness);
  const sent: SentMessage[] = [];
  const coordinator = new BackgroundWorkflowCoordinator(fakePi(harness, sent));
  const content = (runId: string) =>
    sent.find((message) => isRecord(message.details) && message.details.runId === runId)?.content ?? "";
  try {
    await coordinator.start({
      ctx,
      runId: "background-transcript-run",
      name: "background-transcript",
      async run(signal, onStarted) {
        await runWorkflow({ ...ctx, signal }, workflow("background-transcript", async () => {
          throw new Error("transcript failure");
        }), "", {
          runId: "background-transcript-run",
          signal,
          background: backgroundOrigin(ctx, 1),
          onRunMetadata: () => onStarted(),
        }).catch(() => undefined);
        coordinator.rememberTranscript("background-transcript-run", {
          health: ["Health: in-process block"],
          excerpt: "at script line 7: throw new Error(\"transcript failure\");",
        });
      },
    });
    const store = new ProjectWorkflowRunStore(cwd);
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await store.load("background-transcript-run"))?.background?.delivery.state === "delivered") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const delivered = content("background-transcript-run");
    assert.match(delivered, /State: failed\n\nHealth: in-process block\n\nWorkflow failed: transcript failure\nat script line 7: /);
    // This run's script was never persisted, and it took no args, so the call names the script and passes no args.
    // The error escaped the script's own code, so the script needs a fix first.
    assert.ok(
      delivered.endsWith(`
Next: the script was not persisted, so fix its script errors, then call workflow { script: <the fixed script>, resumeFromRunId: "background-transcript-run", resumeEditedWorkflow: true } to resume this run.
Replay: no agent call completed, so a resume runs every call.`),
      delivered,
    );

    // A clean completion and a stopped run need no resume call.
    await runWorkflow(ctx, workflow("background-clean", async () => ({ summary: "clean" })), "", {
      runId: "background-clean-run",
      background: backgroundOrigin(ctx, 1),
    });
    await coordinator.durableRunSettled(ctx, "background-clean-run");
    assert.match(content("background-clean-run"), /State: completed\n\nHealth: no agents ran\n/);
    assert.doesNotMatch(content("background-clean-run"), /Next: /);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the wake request survives a restart, so recovery delivery still starts a turn", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-wake-restart-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-wake-restart", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  const runId = "background-wake-restart-run";
  const queued = createWorkflowRunRecord({
    runId,
    workflow: workflow("background-wake-restart", async () => undefined),
    options: resolveWorkflowRunOptions({ background: backgroundOrigin(ctx, 1, true) }),
    progress: progress(runId),
  });
  await store.save(transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: 2 }));
  const deliveries: Array<{ runId: unknown; triggerTurn: boolean | undefined }> = [];
  try {
    await new BackgroundWorkflowCoordinator(recordingPi(harness, deliveries)).sessionStarted(ctx);

    assert.equal((await store.load(runId))?.state, "paused");
    assert.deepEqual(deliveries, [{ runId, triggerTurn: true }]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("RPC background activity is one pre-rendered line per run, cleared when the run settles", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-rpc-widget-"));
  const harness: SessionHarness = { branch: [], idle: false };
  const widgets = new Map<string, string[]>();
  const base = context(cwd, "session-rpc-widget", harness);
  const ctx = {
    ...base,
    mode: "rpc",
    hasUI: true,
    ui: {
      theme: createTestTheme(),
      setStatus() {},
      setWidget(key: string, content: string[] | undefined) {
        if (content === undefined) widgets.delete(key);
        else {
          assert.ok(Array.isArray(content));
          widgets.set(key, content);
        }
      },
    },
  } as unknown as ExtensionContext;
  const coordinator = new BackgroundWorkflowCoordinator(fakePi(harness, []));
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await startRun(coordinator, ctx, workflow("background-rpc-widget", async () => {
      await gate;
      return { summary: "done" };
    }), "background-rpc-widget-run");

    const lines = widgets.get("workflow:background-rpc-widget-run") ?? [];
    assert.equal(lines.length, 1);
    assert.match(plain(lines[0] ?? ""), /◆ background · background-rpc-widget backgrou · Workflow/);
    release?.();
    await waitFor(async () => (await new ProjectWorkflowRunStore(cwd).load("background-rpc-widget-run"))?.state === "completed");
    assert.equal(widgets.has("workflow:background-rpc-widget-run"), false);
  } finally {
    release?.();
    await coordinator.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("background start rejects a run whose running state was not durably recorded", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-not-running-"));
  const harness: SessionHarness = { branch: [], idle: false };
  const ctx = context(cwd, "session-not-running", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  const coordinator = new BackgroundWorkflowCoordinator(fakePi(harness, []));
  const runId = "background-not-running-run";
  try {
    await store.save(createWorkflowRunRecord({
      runId,
      workflow: workflow("background-not-running", async () => undefined),
      options: resolveWorkflowRunOptions({ background: backgroundOrigin(ctx, 1) }),
      progress: progress(runId),
    }));

    let signal: AbortSignal | undefined;
    await assert.rejects(
      coordinator.start({
        ctx,
        runId,
        name: "background-not-running",
        run: async (backgroundSignal, onStarted) => {
          signal = backgroundSignal;
          onStarted();
          await new Promise<void>((resolve) => backgroundSignal.addEventListener("abort", () => resolve(), { once: true }));
        },
      }),
      /did not create a durable run record/,
    );
    assert.equal(signal?.aborted, true);
  } finally {
    await coordinator.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("background failures are delivered without rejecting unrelated host work", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-failure-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const sent: SentMessage[] = [];
  const ctx = context(cwd, "session-failure", harness);
  const coordinator = new BackgroundWorkflowCoordinator(fakePi(harness, sent));
  try {
    await startRun(coordinator, ctx, workflow("background-failure", async () => {
      throw new Error("expected background failure");
    }), "background-failure-run");
    await waitFor(() => sent.length === 1);
    // The delivered marker is saved just after the message is sent.
    await waitFor(async () => (await new ProjectWorkflowRunStore(cwd).load("background-failure-run"))?.background?.delivery.state === "delivered");

    const record = await new ProjectWorkflowRunStore(cwd).load("background-failure-run");
    assert.equal(record?.state, "failed");
    assert.equal(record?.background?.delivery.state, "delivered");
    assert.match(sent[0]?.content ?? "", /expected background failure/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an active background run can be stopped without affecting unrelated host work", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-stop-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const sent: SentMessage[] = [];
  const ctx = context(cwd, "session-stop", harness);
  const coordinator = new BackgroundWorkflowCoordinator(fakePi(harness, sent));
  try {
    await startRun(
      coordinator,
      ctx,
      workflow("background-stop", async (api) =>
        await raceWithAbort(() => new Promise<never>(() => {}), api.signal)),
      "background-stop-run",
    );
    assert.deepEqual([...coordinator.activeRunIds(ctx)], ["background-stop-run"]);

    const stopped = await coordinator.stop(ctx, "background-stop-run");
    assert.equal(stopped.state, "stopped");
    assert.equal(coordinator.activeRunIds(ctx).size, 0);
    await waitFor(async () =>
      (await new ProjectWorkflowRunStore(cwd).load("background-stop-run"))?.background?.delivery.state === "delivered"
    );
    assert.equal(sent.length, 1);
    assert.match(sent[0]?.content ?? "", /State: stopped/);
    // The user stopped it, so the delivery suggests no resume.
    assert.doesNotMatch(sent[0]?.content ?? "", /Next: /);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("stop is bounded for an uncooperative workflow and cannot later become successful", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-forced-stop-"));
  const harness: SessionHarness = { branch: [], idle: false };
  const logs: string[] = [];
  const ctx = context(cwd, "session-forced-stop", harness);
  const coordinator = new BackgroundWorkflowCoordinator(fakePi(harness, []), {
    shutdownWaitMs: 1,
    log: (message) => logs.push(message),
  });
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await startRun(
      coordinator,
      ctx,
      workflow("background-forced-stop", async () => {
        await gate;
        return { summary: "must remain stopped" };
      }),
      "background-forced-stop-run",
    );

    const stopped = await coordinator.stop(ctx, "background-forced-stop-run");
    assert.equal(stopped.state, "stopped");
    assert.match(logs.join("\n"), /forced to stopped/);

    release?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await new ProjectWorkflowRunStore(cwd).load("background-forced-stop-run"))?.state, "stopped");
  } finally {
    release?.();
    await coordinator.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("restart recovery marks an interrupted run from the same session paused before delivery", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-hard-restart-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-hard-restart", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  const runId = "background-hard-restart-run";
  const queued = createWorkflowRunRecord({
    runId,
    workflow: workflow("background-hard-restart", async () => undefined),
    options: resolveWorkflowRunOptions({ background: backgroundOrigin(ctx, 1) }),
    progress: progress(runId),
  });
  await store.save(transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: 2 }));
  const sent: SentMessage[] = [];
  try {
    const recovered = new BackgroundWorkflowCoordinator(fakePi(harness, sent));
    await recovered.sessionStarted(ctx);

    const record = await store.load(runId);
    assert.equal(record?.state, "paused");
    assert.equal(record?.background?.delivery.state, "delivered");
    assert.match(sent[0]?.content ?? "", /host process ended/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("session shutdown pauses an active run and restart recovery delivers the interruption once", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-shutdown-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const firstMessages: SentMessage[] = [];
  const ctx = context(cwd, "session-restart", harness);
  const first = new BackgroundWorkflowCoordinator(fakePi(harness, firstMessages));
  try {
    await first.start({
      ctx,
      runId: "background-paused-run",
      name: "background-paused",
      async run(signal, onStarted) {
        await runWorkflow(
          { ...ctx, signal },
          workflow("background-paused", async () => await raceWithAbort(() => new Promise<never>(() => {}), signal)),
          "",
          {
            runId: "background-paused-run",
            signal,
            background: backgroundOrigin(ctx, 1),
            onRunMetadata: () => onStarted(),
          },
        );
      },
    });
    await first.sessionShutdown(ctx);

    const paused = await new ProjectWorkflowRunStore(cwd).load("background-paused-run");
    assert.equal(paused?.state, "paused");
    assert.equal(paused?.background?.delivery.state, "pending");
    assert.equal(firstMessages.length, 0);

    const recoveredMessages: SentMessage[] = [];
    const recovered = new BackgroundWorkflowCoordinator(fakePi(harness, recoveredMessages));
    await recovered.sessionStarted(ctx);
    await recovered.sessionStarted(ctx);
    assert.equal(recoveredMessages.length, 1);
    assert.match(recoveredMessages[0]?.content ?? "", /State: paused/);
    assert.equal((await new ProjectWorkflowRunStore(cwd).load("background-paused-run"))?.background?.delivery.state, "delivered");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("shutdown forces an uncooperative workflow checkpoint to paused and it cannot later report success", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-forced-pause-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const sent: SentMessage[] = [];
  const logs: string[] = [];
  const ctx = context(cwd, "session-forced-pause", harness);
  const coordinator = new BackgroundWorkflowCoordinator(fakePi(harness, sent), {
    shutdownWaitMs: 1,
    log: (message) => logs.push(message),
  });
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await startRun(coordinator, ctx, workflow("background-uncooperative", async () => {
      await gate;
      return { summary: "must not be completed" };
    }), "background-forced-pause-run");

    await coordinator.sessionShutdown(ctx);
    assert.equal((await new ProjectWorkflowRunStore(cwd).load("background-forced-pause-run"))?.state, "paused");
    assert.match(logs.join("\n"), /forced to paused/);

    release?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await new ProjectWorkflowRunStore(cwd).load("background-forced-pause-run"))?.state, "paused");
    assert.equal(sent.length, 0);
  } finally {
    release?.();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("restart recovery suppresses a duplicate already present in the originating session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-duplicate-"));
  const harness: SessionHarness = { branch: [], activeBranch: [], idle: true };
  const ctx = context(cwd, "session-duplicate", harness);
  try {
    await runWorkflow(ctx, workflow("background-duplicate", async () => ({ summary: "done" })), "", {
      runId: "background-duplicate-run",
      background: backgroundOrigin(ctx, 1),
    });
    harness.branch.push({
      type: "message",
      message: {
        role: "custom",
        customType: "workflow-result",
        details: { background: true, runId: "background-duplicate-run" },
      },
    });

    const sent: SentMessage[] = [];
    const recovered = new BackgroundWorkflowCoordinator(fakePi(harness, sent));
    await recovered.sessionStarted(ctx);
    assert.equal(sent.length, 0);
    assert.equal((await new ProjectWorkflowRunStore(cwd).load("background-duplicate-run"))?.background?.delivery.state, "delivered");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("delivery retry uses the session ledger to avoid a duplicate after persistence fails", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-retry-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-retry", harness);
  const durableStore = new ProjectWorkflowRunStore(cwd);
  try {
    await runWorkflow(ctx, workflow("background-retry", async () => ({ summary: "retry once" })), "", {
      runId: "background-retry-run",
      background: backgroundOrigin(ctx, 1),
    });

    let rejectDeliverySave = true;
    const flakyStore = {
      save: async (record: WorkflowRunRecord) => {
        if (record.background?.delivery.state === "delivered" && rejectDeliverySave) {
          rejectDeliverySave = false;
          throw new Error("simulated delivery save failure");
        }
        await durableStore.save(record);
      },
      load: (runId: string) => durableStore.load(runId),
      list: () => durableStore.list(),
      prune: (keep?: number) => durableStore.prune(keep),
    };
    const sent: SentMessage[] = [];
    const logs: string[] = [];
    const recovered = new BackgroundWorkflowCoordinator(fakePi(harness, sent), {
      storeForCwd: () => flakyStore,
      log: (message) => logs.push(message),
    });

    await recovered.sessionStarted(ctx);
    assert.equal(sent.length, 1);
    assert.equal((await durableStore.load("background-retry-run"))?.background?.delivery.state, "pending");
    await recovered.agentSettled(ctx);

    assert.equal(sent.length, 1);
    assert.equal((await durableStore.load("background-retry-run"))?.background?.delivery.state, "delivered");
    assert.match(logs.join("\n"), /simulated delivery save failure/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("missing originating sessions leave results in history and record a logged fallback", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-missing-"));
  const originHarness: SessionHarness = { branch: [], idle: true };
  const origin = context(cwd, "missing-session", originHarness);
  try {
    await runWorkflow(origin, workflow("background-missing", async () => ({ summary: "retained" })), "", {
      runId: "background-missing-run",
      background: backgroundOrigin(origin, 1),
    });

    const currentHarness: SessionHarness = { branch: [], idle: true };
    const current = context(cwd, "different-session", currentHarness);
    const sent: SentMessage[] = [];
    const logs: string[] = [];
    const recovered = new BackgroundWorkflowCoordinator(fakePi(currentHarness, sent), {
      sessionAvailability: async () => "missing",
      log: (message) => logs.push(message),
    });
    await recovered.sessionStarted(current);

    const record = await new ProjectWorkflowRunStore(cwd).load("background-missing-run");
    assert.equal(sent.length, 0);
    assert.equal(record?.background?.delivery.state, "unavailable");
    assert.match(logs.join("\n"), /result remains in workflow run history/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for background workflow state.");
}

test("a delivery after a restart quotes the run's own lines from its sealed script, and never from an edited one", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-sealed-quote-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-sealed-quote", harness);
  const runId = "background-sealed-quote";
  const source = [
    'export const meta = { name: "sealed-quote", description: "Sealed quote probe" };',
    "export default async function run(api) {",
    '  await api.parallel([async () => { throw new TypeError("slot broke"); }]);',
    '  throw new Error("run broke");',
    "}",
  ].join("\n");
  try {
    await assert.rejects(runWorkflow(ctx, compileInlineWorkflow(source), "", { runId, background: backgroundOrigin(ctx, 1) }), /run broke/);
    const sent: SentMessage[] = [];
    await new BackgroundWorkflowCoordinator(fakePi(harness, sent)).sessionStarted(ctx);

    const content = sent[0]?.content ?? "";
    assert.ok(content.includes(`Health: no agents ran · 2 script errors · 1 null slot
- parallel slot 0 threw a script error
  at script line 3: await api.parallel([async () => { throw new TypeError("slot broke"); }]);
`), content);
    assert.ok(content.includes('\nat script line 4: throw new Error("run broke");\n'), content);
    // The record itself keeps only where the errors were, never the lines or messages.
    const record = await new ProjectWorkflowRunStore(cwd).load(runId);
    if (record === undefined) throw new Error("expected the run record");
    assert.doesNotMatch(JSON.stringify(record), /slot broke|throw new/);
    assert.equal(await readSealedRunScript(cwd, record), source);

    // An edited script no longer matches the sealed fingerprint, and a record without a seal is not trusted.
    await writeFile(join(cwd, ".pi", ".workflow-runs", `${runId}.script.js`), source.replace("run broke", "edited"));
    assert.equal(await readSealedRunScript(cwd, record), undefined);
    await writeFile(join(cwd, ".pi", ".workflow-runs", `${runId}.script.js`), source);
    assert.equal(await readSealedRunScript(cwd, { ...record, scriptSeal: undefined }), undefined);
    const unquoted = formatBackgroundDelivery(record, backgroundResultDetails(record));
    assert.ok(unquoted.includes("- parallel slot 0 threw a script error at script line 3\n"), unquoted);
    assert.doesNotMatch(unquoted, /throw new/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a delivery's resume call waits for a usage limit to lift, and an unverifiable workflow gets none", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-recovery-"));
  const ctx = context(cwd, "session-recovery", { branch: [], idle: true });
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const limit = new WorkflowProviderUsageLimitError({ stopReason: "error", providerMessage: "HTTP 429", provider: "openai" });
  try {
    const options = resolveWorkflowRunOptions({ background: backgroundOrigin(ctx, 1) });
    const queued = createWorkflowRunRecord({ runId: "paused-run", workflow: workflow("paused-run", async () => undefined), options, progress: progress("paused-run") });
    const running = transitionWorkflowRun(queued, { state: "running", progress: progress("paused-run"), at: 2 });
    const pausedRecord = createProviderUsageLimitPauseRecord(limit, options, false, 10_000);
    const paused = transitionWorkflowRun(running, { state: "paused", progress: progress("paused-run"), ...pausedRecord, at: 3 });
    const eligible = new Date(pausedRecord.pause.nextEligibleAt).toISOString();
    assert.ok(
      formatBackgroundDelivery(paused, backgroundResultDetails(paused)).includes(
        `Next: after ${eligible}, when the provider usage limit lifts, the script was not persisted, so call workflow { script: <the same script>, resumeFromRunId: "paused-run" } to resume this run`,
      ),
    );

    const internal: LoadedWorkflow = { ...workflow("internal-run", async () => undefined), source: { kind: "unverifiable", reason: "internal follow-up" } };
    const failed = transitionWorkflowRun(
      transitionWorkflowRun(createWorkflowRunRecord({ runId: "internal-run", workflow: internal, options, progress: progress("internal-run") }), { state: "running", progress: progress("internal-run"), at: 2 }),
      { state: "failed", progress: progress("internal-run"), usage, error: new Error("follow-up failed"), at: 3 },
    );
    assert.doesNotMatch(formatBackgroundDelivery(failed, backgroundResultDetails(failed)), /Next: /);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
