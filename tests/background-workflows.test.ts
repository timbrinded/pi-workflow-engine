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
  restoreTurnPool,
  retainedRunRecoveryLines,
  turnPoolSpent,
  type BackgroundRunTranscript,
  type DynamaxContinuation,
} from "../.pi/extensions/pi-workflow-engine/src/background-workflows.ts";
import { createSharedBudgetPool, type SharedBudgetPool } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { raceWithAbort } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import { isRecord } from "../.pi/extensions/pi-workflow-engine/src/guards.ts";
import { runWorkflow } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { compileInlineWorkflow } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { resolveWorkflowRunOptions, type ResolvedWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import { createProviderUsageLimitPauseRecord, WorkflowProviderUsageLimitError } from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import { emptyWorkflowUsageTotals } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import type { LoadedWorkflow, WorkflowBackgroundOrigin } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import {
  createWorkflowRunRecord,
  isWorkflowRunRecord,
  stopWorkflowRunRecord,
  transitionWorkflowRun,
  type WorkflowRunRecord,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import { ProjectWorkflowRunStore } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { persistWorkflowRunArgs, readSealedWorkflowRunArgs } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-args.ts";
import { sealWorkflowRunScript } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-seal.ts";
import {
  createPersistedWorkflowBackground,
  isPersistedWorkflowBackground,
  isWakeGroup,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-background.ts";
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

/**
 * Start a run that stays unsettled after its engine returns until `hold` resolves. The engine ends a stopped script
 * itself, so a run outlives its stop only when something outside the script holds it, which is what the coordinator's
 * forced records cover.
 */
async function startRunHeldOpen(
  coordinator: BackgroundWorkflowCoordinator,
  ctx: ExtensionContext,
  mod: LoadedWorkflow,
  runId: string,
  hold: Promise<void>,
): Promise<void> {
  await coordinator.start({
    ctx,
    runId,
    name: mod.meta.name,
    async run(signal, onStarted) {
      try {
        await runWorkflow({ ...ctx, signal }, mod, "", {
          runId,
          signal,
          background: backgroundOrigin(ctx, 1),
          onRunMetadata: () => onStarted(),
        });
      } finally {
        await hold;
      }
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
      transitionWorkflowRun(running, { state: "paused", progress: progress(running.runId), ...createProviderUsageLimitPauseRecord(limit, options, undefined), at: 3 })],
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
    // No agent call completed, so a resume would replay nothing: the call runs the fixed script again.
    assert.ok(
      content.endsWith(`Next: fix the script errors in ${scriptPath} (or the sub-workflow script they name), then call workflow { scriptPath: "${scriptPath}" } to run it again; a resume would replay nothing.`),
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
Next: the script was not persisted, so fix its script errors, then call workflow { script: <the fixed script> } to run it again; a resume would replay nothing.`),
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
    await startRunHeldOpen(
      coordinator,
      ctx,
      workflow("background-forced-stop", async () => {
        await gate;
        return { summary: "must remain stopped" };
      }),
      "background-forced-stop-run",
      gate,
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
    await startRunHeldOpen(coordinator, ctx, workflow("background-uncooperative", async () => {
      await gate;
      return { summary: "must not be completed" };
    }), "background-forced-pause-run", gate);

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
- parallel slot index 0 threw a script error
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
    assert.ok(unquoted.includes("- parallel slot index 0 threw a script error at script line 3\n"), unquoted);
    assert.doesNotMatch(unquoted, /throw new/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a delivery's resume call waits for a usage limit to lift, leaves out args only once they verify, and an unverifiable workflow gets none", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-recovery-"));
  const ctx = context(cwd, "session-recovery", { branch: [], idle: true });
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const limit = new WorkflowProviderUsageLimitError({ stopReason: "error", providerMessage: "HTTP 429", provider: "openai" });
  try {
    const options = resolveWorkflowRunOptions({ background: backgroundOrigin(ctx, 1) });
    const queued = createWorkflowRunRecord({ runId: "paused-run", workflow: workflow("paused-run", async () => undefined), options, progress: progress("paused-run") });
    const running = transitionWorkflowRun(queued, { state: "running", progress: progress("paused-run"), at: 2 });
    const pausedRecord = createProviderUsageLimitPauseRecord(limit, options, "its inline script was not retained", 10_000);
    const paused = transitionWorkflowRun(running, { state: "paused", progress: progress("paused-run"), ...pausedRecord, at: 3 });
    const eligible = new Date(pausedRecord.pause.nextEligibleAt).toISOString();
    assert.ok(
      formatBackgroundDelivery(paused, backgroundResultDetails(paused)).includes(
        `Next: after ${eligible}, when the provider usage limit lifts, the script was not persisted, so call workflow { script: <the same script>, resumeFromRunId: "paused-run" } to resume this run`,
      ),
    );

    // A run whose args this install sealed beside its record resumes without them; the call reuses them. A record
    // that only claims a seal, as a repository can ship one, gets the call that passes them again.
    const argsRun = async (runId: string, seal: (digest: string) => Promise<string>) => {
      const argsDigest = await persistWorkflowRunArgs(cwd, runId, { files: ["a.ts"] });
      return transitionWorkflowRun(
        transitionWorkflowRun(
          createWorkflowRunRecord({
            runId,
            workflow: workflow(runId, async () => undefined),
            options,
            progress: progress(runId),
            argumentsPresent: true,
            argsDigest,
            scriptSeal: await seal(argsDigest),
          }),
          { state: "running", progress: progress(runId), at: 2 },
        ),
        { state: "failed", progress: progress(runId), usage, error: new Error("args run failed"), at: 3 },
      );
    };
    const editedScript = "; without resumeEditedWorkflow: true an edited script's calls all run live, so add it only if the user accepts reusing unchanged calls after the edit.";
    const sealedArgs = await argsRun("args-run", (argsDigest) => sealWorkflowRunScript({ runId: "args-run", sourceFingerprint: "source:args-run", argsDigest }));
    assert.deepEqual(retainedRunRecoveryLines(sealedArgs, await readSealedWorkflowRunArgs(cwd, sealedArgs)), [
      `Next: the script was not persisted, so call workflow { script: <the same script>, resumeFromRunId: "args-run" } to resume this run${editedScript}`,
      "Leave out args: the resume reuses the args this run kept.",
    ]);
    const forgedArgs = await argsRun("forged-args-run", async () => "a".repeat(64));
    const passArgs = `Next: the script was not persisted, so call workflow { script: <the same script>, resumeFromRunId: "forged-args-run", args: <the same args> } to resume this run${editedScript}`;
    assert.deepEqual(retainedRunRecoveryLines(forgedArgs, await readSealedWorkflowRunArgs(cwd, forgedArgs)), [
      passArgs,
      "Pass the same args again: this run kept them, but this pi install did not seal them, and a call whose prompt changes misses the journal.",
    ]);
    // Unverified, even a genuine seal promises nothing.
    for (const record of [sealedArgs, forgedArgs]) {
      assert.match(formatBackgroundDelivery(record, backgroundResultDetails(record)), /\nPass the same args again: this run kept them, but they were not verified, and a call whose prompt changes misses the journal\./);
    }

    // A synchronous run a usage window stopped failed rather than paused; its record still knows the reset, so the
    // call /workflow:runs shows waits for it as the run's own result did, instead of saying the reset is unknown.
    const resetAt = Date.UTC(2026, 11, 10, 15);
    const windowed = transitionWorkflowRun(
      transitionWorkflowRun(createWorkflowRunRecord({ runId: "window-run", workflow: workflow("window-run", async () => undefined), options, progress: progress("window-run") }), { state: "running", progress: progress("window-run"), at: 2 }),
      {
        state: "failed",
        progress: progress("window-run"),
        usage,
        error: new Error("usage window"),
        health: { counts: { refusedUsageLimit: 2 }, warnings: {}, usageLimit: { provider: "anthropic", resetAt } },
        at: 3,
      },
    );
    assert.deepEqual(retainedRunRecoveryLines(windowed), [
      'Next: after 2026-12-10T15:00:00.000Z, when the provider usage limit lifts, the script was not persisted, so call workflow { script: <the same script>, resumeFromRunId: "window-run" } to resume this run; without resumeEditedWorkflow: true an edited script\'s calls all run live, so add it only if the user accepts reusing unchanged calls after the edit.',
    ]);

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

test("a delivery's details name the /workflow:runs relaunches its run offers, for the result's footer", () => {
  const options = resolveWorkflowRunOptions({});
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const registered: LoadedWorkflow = {
    ...workflow("registered-run", async () => undefined),
    source: { kind: "file", path: "/extension/workflows/registered-run.ts", root: "/extension", fingerprint: "registered-source" },
  };
  const settled = (mod: LoadedWorkflow, state: "completed" | "failed" | "stopped", sealed = true) => {
    const scriptSeal = sealed ? "a".repeat(64) : undefined;
    const running = transitionWorkflowRun(
      createWorkflowRunRecord({ runId: `${state}-run`, workflow: mod, options, progress: progress(`${state}-run`), scriptSeal }),
      { state: "running", progress: progress(`${state}-run`), at: 2 },
    );
    return state === "completed"
      ? transitionWorkflowRun(running, { state, progress: progress(`${state}-run`), usage, result: { summary: "done" }, at: 3 })
      : transitionWorkflowRun(running, { state, progress: progress(`${state}-run`), usage, error: new Error(`${state}`), at: 3 });
  };

  assert.deepEqual(backgroundResultDetails(settled(registered, "failed")).relaunchActions, ["resume", "restart"]);
  assert.deepEqual(backgroundResultDetails(settled(registered, "stopped")).relaunchActions, ["resume", "restart"]);
  assert.deepEqual(backgroundResultDetails(settled(registered, "completed")).relaunchActions, ["restart"]);
  // A record without this install's seal relaunches neither way, a registered workflow's included.
  assert.deepEqual(backgroundResultDetails(settled(registered, "failed", false)).relaunchActions, []);
  // An inline script that was not retained cannot be relaunched, so the footer names neither.
  assert.deepEqual(backgroundResultDetails(settled(workflow("inline-run", async () => undefined), "failed", false)).relaunchActions, []);
});

/** Every delivery in order, with whether it starts a turn and the continuation armed just before it. */
interface DeliveryLog {
  readonly sent: SentMessage[];
  readonly triggers: Array<boolean | undefined>;
  /** `arm <pool remaining>` and `send <runId>` in the order the coordinator made them. */
  readonly events: string[];
  /** The pool each continuation armed, in order; undefined for one with none. */
  readonly pools: Array<SharedBudgetPool | undefined>;
}

function loggingCoordinator(
  harness: SessionHarness,
  log: DeliveryLog,
  stillRunning?: (excluded: ReadonlySet<string>) => readonly string[],
): BackgroundWorkflowCoordinator {
  const pi = fakePi(harness, log.sent);
  const coordinator = new BackgroundWorkflowCoordinator(
    {
      sendMessage(message, options) {
        pi.sendMessage(message, options);
        log.triggers.push(options?.triggerTurn);
        log.events.push(`send ${isRecord(message.details) ? String(message.details.runId) : "?"}`);
      },
    },
    stillRunning === undefined ? {} : { stillRunning: (_ctx, excluded) => stillRunning(excluded) },
  );
  coordinator.onDynamaxContinuation((_ctx, continuation: DynamaxContinuation) => {
    log.events.push(`arm ${continuation.pool?.remaining() ?? "none"}`);
    log.pools.push(continuation.pool);
  });
  return coordinator;
}

function deliveryLog(): DeliveryLog {
  return { sent: [], triggers: [], events: [], pools: [] };
}

/** Start a background run of `body` under `origin`; `transcript` is the Health block it settles with in process. */
async function startOriginRun(
  coordinator: BackgroundWorkflowCoordinator,
  ctx: ExtensionContext,
  runId: string,
  origin: WorkflowBackgroundOrigin,
  body: LoadedWorkflow["default"],
  transcript?: BackgroundRunTranscript,
  turnPool?: SharedBudgetPool,
): Promise<void> {
  await coordinator.start({
    ctx,
    runId,
    name: runId,
    turnPool,
    async run(signal, onStarted) {
      await runWorkflow({ ...ctx, signal }, workflow(runId, body), "", {
        runId,
        signal,
        background: origin,
        turnPool,
        onRunMetadata: () => onStarted(),
      }).catch(() => undefined);
      if (transcript) coordinator.rememberTranscript(runId, transcript);
    },
  });
}

/** Lines naming what the delivery left out, so a test sees which runs counted as still running. */
function stillRunningStub(excluded: ReadonlySet<string>): readonly string[] {
  return ["Still running in this session:", `- every run but ${[...excluded].sort().join(", ")}`];
}

test("a woken delivery ends with the session's other runs still running; a silent one does not", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-still-running-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-still-running", harness);
  try {
    for (const [runId, wakeOnComplete] of [["still-running-woken", true], ["still-running-silent", false]] as const) {
      await runWorkflow(ctx, workflow(runId, async () => ({ summary: `${runId} done.` })), "", {
        runId,
        background: backgroundOrigin(ctx, 1, wakeOnComplete),
      });
    }
    const log = deliveryLog();
    await loggingCoordinator(harness, log, stillRunningStub).sessionStarted(ctx);
    const content = (runId: string) =>
      log.sent.find((message) => isRecord(message.details) && message.details.runId === runId)?.content ?? "";

    assert.ok(content("still-running-woken").endsWith("\n\nStill running in this session:\n- every run but still-running-woken"), content("still-running-woken"));
    assert.doesNotMatch(content("still-running-silent"), /Still running/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a wake group's members deliver silently until the last settles, whose delivery wakes once with every member's result", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-wake-group-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-wake-group", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  const log = deliveryLog();
  const coordinator = loggingCoordinator(harness, log, stillRunningStub);
  const origin = backgroundOrigin(ctx, 1, true, { wakeGroup: "reviews", dynamaxContinuation: true });
  // Every member draws on the request's one turn pool at once.
  const pool = createSharedBudgetPool(40_000);
  const gates = { a: Promise.withResolvers<void>(), b: Promise.withResolvers<void>(), c: Promise.withResolvers<void>() };
  const delivered = async (runId: string) => (await store.load(runId))?.background?.delivery.state === "delivered";
  try {
    await startOriginRun(coordinator, ctx, "group-a", origin, async () => {
      await gates.a.promise;
      return { summary: "A reviewed.", findings: ["a-finding in the pager"] };
    }, { health: ["Health: in-process block of group-a"] }, pool);
    await startOriginRun(coordinator, ctx, "group-b", origin, async () => {
      await gates.b.promise;
      throw new Error("group-b broke");
    }, undefined, pool);
    await startOriginRun(coordinator, ctx, "group-c", origin, async () => {
      await gates.c.promise;
      return { summary: "C reviewed." };
    }, undefined, pool);
    assert.equal(pool.running(), 3);

    gates.a.resolve();
    await waitFor(() => delivered("group-a"));
    assert.equal(log.sent.length, 1);
    assert.equal(log.triggers[0], false);
    // A silent member's notice is its headline only; the group's final delivery carries the rest once.
    assert.equal(log.sent[0]?.content, [
      "## Background workflow: group-a",
      "",
      "Run ID: group-a",
      "State: completed",
      "",
      "Health: in-process block of group-a",
      "A reviewed.",
      "Wake group reviews: 2 runs still to settle; the last to settle delivers every member's result together, with this run's full Health block and next steps (workflow_runs status group-a shows them now).",
      "",
      "Record: .pi/.workflow-runs/group-a.run.json",
    ].join("\n"));
    assert.doesNotMatch(log.sent[0]?.content ?? "", /a-finding|Still running/);

    // A failing member is still a member: it settles silently and the group waits on.
    gates.b.resolve();
    await waitFor(() => delivered("group-b"));
    assert.equal(log.sent.length, 2);
    assert.equal(log.triggers[1], false);
    assert.match(log.sent[1]?.content ?? "", /State: failed\n\nHealth: [^\n]*\nWorkflow failed: group-b broke\nWake group reviews: 1 run still to settle/);
    for (const member of log.sent.slice(0, 2)) {
      assert.doesNotMatch(member.content, /Next:|Recent log|Journal:|Script:|To diagnose/, member.content);
    }

    gates.c.resolve();
    await waitFor(() => delivered("group-c"));
    assert.equal(log.sent.length, 3);
    assert.equal(log.triggers[2], true);
    const final = log.sent[2]?.content ?? "";
    assert.match(final, /^# Background wake group: reviews\n\nAll 3 runs in this wake group have settled; each one's delivery follows\.\n\n## Background workflow: /);
    for (const runId of ["group-a", "group-b", "group-c"]) assert.ok(final.includes(`Run ID: ${runId}\nState: `), runId);
    // Each member's full result and Health block: the first member's kept from its process, not its record.
    assert.equal(final.match(/^Health: /gm)?.length, 3);
    assert.ok(final.includes("Health: in-process block of group-a"), final);
    assert.match(final, /a-finding in the pager/);
    assert.match(final, /Workflow failed: group-b broke/);
    // The woken turn continues on the request's pool, so the delivery ends by naming what it has left.
    assert.ok(final.endsWith("\n\nStill running in this session:\n- every run but group-a, group-b, group-c\nTurn budget: 40k of 40k output tokens left"), final);
    for (const member of log.sent.slice(0, 2)) assert.doesNotMatch(member.content, /Turn budget:/);
    const details = log.sent[2]?.details;
    assert.ok(isRecord(details) && isRecord(details.wakeGroup));
    assert.equal(details.wakeGroup.name, "reviews");
    assert.deepEqual([...(details.wakeGroup.runIds as string[])].sort(), ["group-a", "group-b", "group-c"]);
    // The group's one wake continues the Dynamax request on its own pool, armed just before its message.
    assert.deepEqual(log.events.filter((event) => event.startsWith("arm")), ["arm 40000"]);
    assert.equal(log.events.at(-2), "arm 40000");
    assert.deepEqual(log.pools, [pool]);
    assert.equal(pool.running(), 0);
  } finally {
    for (const gate of Object.values(gates)) gate.resolve();
    await coordinator.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a wake group survives a restart mid-group: the recovered last member wakes once with every member's result", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-wake-group-restart-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-wake-group-restart", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  const firstLog = deliveryLog();
  const first = loggingCoordinator(harness, firstLog);
  const origin = backgroundOrigin(ctx, 1, true, { wakeGroup: "batch" });
  try {
    await startOriginRun(first, ctx, "batch-b", origin, async (api) => await raceWithAbort(() => new Promise<never>(() => {}), api.signal));
    await startOriginRun(first, ctx, "batch-a", origin, async () => ({ summary: "Batch A done." }));
    await waitFor(async () => (await store.load("batch-a"))?.background?.delivery.state === "delivered");
    assert.equal(firstLog.triggers[0], false);
    assert.match(firstLog.sent[0]?.content ?? "", /Wake group batch: 1 run still to settle/);

    // The host process ends while batch-b still runs; the group lives on in the records and the session.
    await first.sessionShutdown(ctx);
    assert.equal((await store.load("batch-b"))?.state, "paused");
    assert.equal(firstLog.sent.length, 1);

    const recoveredLog = deliveryLog();
    const recovered = loggingCoordinator(harness, recoveredLog);
    await recovered.sessionStarted(ctx);
    await recovered.sessionStarted(ctx);

    assert.equal(recoveredLog.sent.length, 1);
    assert.deepEqual(recoveredLog.triggers, [true]);
    const final = recoveredLog.sent[0]?.content ?? "";
    assert.match(final, /^# Background wake group: batch\n\nAll 2 runs in this wake group have settled/);
    assert.match(final, /Run ID: batch-a\nState: completed/);
    assert.match(final, /Run ID: batch-b\nState: paused/);
    assert.match(final, /Batch A done\./);
    assert.equal((await store.load("batch-b"))?.background?.delivery.state, "delivered");
    // No member started under Dynamax, so the wake continues no request.
    assert.deepEqual(recoveredLog.events.filter((event) => event.startsWith("arm")), []);
  } finally {
    await first.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("wake group members that settled together deliver one final message, and the member it carried sends nothing more", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-wake-group-together-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-wake-group-together", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  try {
    for (const runId of ["together-a", "together-b"]) {
      await runWorkflow(ctx, workflow(runId, async () => ({ summary: `${runId} done.` })), "", {
        runId,
        background: backgroundOrigin(ctx, 1, true, { wakeGroup: "together" }),
      });
    }
    const log = deliveryLog();
    const coordinator = loggingCoordinator(harness, log);
    await coordinator.sessionStarted(ctx);
    await coordinator.sessionStarted(ctx);

    assert.equal(log.sent.length, 1);
    assert.deepEqual(log.triggers, [true]);
    assert.match(log.sent[0]?.content ?? "", /^# Background wake group: together\n\nAll 2 runs/);
    assert.match(log.sent[0]?.content ?? "", /together-a done\.[\s\S]*together-b done\.|together-b done\.[\s\S]*together-a done\./);
    for (const runId of ["together-a", "together-b"]) {
      assert.equal((await store.load(runId))?.background?.delivery.state, "delivered", runId);
    }

    // After a restart the session still shows which runs the final delivery carried.
    const recoveredLog = deliveryLog();
    for (const runId of ["together-a", "together-b"]) {
      const record = await store.load(runId);
      if (!record?.background) throw new Error(`expected ${runId}`);
      await store.save({ ...record, background: { ...record.background, delivery: { state: "pending" } } });
    }
    await loggingCoordinator(harness, recoveredLog).sessionStarted(ctx);
    assert.equal(recoveredLog.sent.length, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a wake group waiting on a member's scheduled resume delivers its final message once the user stops that member", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-wake-group-stopped-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-wake-group-stopped", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const limit = new WorkflowProviderUsageLimitError({ stopReason: "error", providerMessage: "HTTP 429", provider: "openai" });
  try {
    const options = resolveWorkflowRunOptions({ background: backgroundOrigin(ctx, 1, true, { wakeGroup: "held" }), autoResumeOnUsageLimit: true });
    for (const runId of ["held-done", "held-paused"]) {
      const queued = createWorkflowRunRecord({ runId, workflow: workflow(runId, async () => undefined), options, progress: progress(runId) });
      const running = transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: 2 });
      await store.save(runId === "held-done"
        ? transitionWorkflowRun(running, { state: "completed", progress: progress(runId), usage, result: { summary: "Held done." }, at: 3 })
        : transitionWorkflowRun(running, { state: "paused", progress: progress(runId), ...createProviderUsageLimitPauseRecord(limit, options, undefined), at: 3 }));
    }
    const log = deliveryLog();
    const coordinator = loggingCoordinator(harness, log);
    await coordinator.sessionStarted(ctx);

    // Both deliver silently: the group waits on the paused member's scheduled resume.
    assert.deepEqual(log.triggers, [false, false]);
    const paused = log.sent.find((message) => isRecord(message.details) && message.details.runId === "held-paused")?.content ?? "";
    assert.match(paused, /Wake group held: this run's scheduled resume still to settle;/);
    const done = log.sent.find((message) => isRecord(message.details) && message.details.runId === "held-done")?.content ?? "";
    assert.match(done, /Wake group held: 1 run still to settle;/);

    // The user stops the paused member instead, so no resume will settle in its place.
    const record = await store.load("held-paused");
    if (!record) throw new Error("expected the paused member");
    await store.save(stopWorkflowRunRecord(record));
    await coordinator.durableRunSettled(ctx, "held-paused");

    assert.equal(log.sent.length, 3);
    assert.equal(log.triggers[2], true, "the completed member still wakes the agent");
    const final = log.sent[2]?.content ?? "";
    assert.match(final, /^# Background wake group: held\n\nAll 2 runs in this wake group have settled/);
    assert.match(final, /Run ID: held-paused\nState: stopped/);
    assert.match(final, /Held done\./);
    assert.equal((await store.load("held-paused"))?.background?.delivery.state, "delivered");

    // Settling it again sends nothing more: the final delivery carried it.
    await coordinator.durableRunSettled(ctx, "held-paused");
    assert.equal(log.sent.length, 3);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a woken delivery of a run whose result the host already read lands silently with its summary", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-observed-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-observed", harness);
  try {
    for (const runId of ["observed-run", "unobserved-run"]) {
      await runWorkflow(ctx, workflow(runId, async () => ({ summary: `${runId} done.`, detail: `${runId} detail` })), "", {
        runId,
        background: backgroundOrigin(ctx, 1, true, { dynamaxContinuation: true }),
      });
    }
    const log = deliveryLog();
    const coordinator = loggingCoordinator(harness, log);
    // The host read observed-run's result in a workflow_runs wait during its turn.
    coordinator.resultObserved(ctx, "observed-run");
    await coordinator.sessionStarted(ctx);

    const sent = (runId: string) => {
      const index = log.sent.findIndex((message) => isRecord(message.details) && message.details.runId === runId);
      return { content: log.sent[index]?.content ?? "", trigger: log.triggers[index] };
    };
    assert.equal(sent("observed-run").trigger, false);
    assert.match(sent("observed-run").content, /observed-run done\./);
    assert.doesNotMatch(sent("observed-run").content, /observed-run detail/, "the silent delivery keeps the summary");
    assert.equal(sent("unobserved-run").trigger, true);
    assert.match(sent("unobserved-run").content, /unobserved-run detail/);
    // Only the waking delivery continues the Dynamax request.
    assert.deepEqual(log.events.filter((event) => event.startsWith("arm")), ["arm none"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a delivery of a run the host already resumed names that resume instead of a resume call, and wakes no one", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-resumed-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-resumed", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  try {
    for (const [runId, wakeGroup] of [["resumed-run", undefined], ["unresumed-run", undefined], ["group-resumed", "audit"]] as const) {
      await assert.rejects(runWorkflow(ctx, workflow(runId, async () => {
        throw new Error(`${runId} broke`);
      }), "", { runId, background: backgroundOrigin(ctx, 1, true, wakeGroup === undefined ? {} : { wakeGroup }) }), /broke/);
    }
    await runWorkflow(ctx, workflow("group-read", async () => ({ summary: "group-read done." })), "", {
      runId: "group-read",
      background: backgroundOrigin(ctx, 1, true, { wakeGroup: "audit" }),
    });
    // In its own turn the host resumed two of the failed runs, and both resumes completed.
    for (const [runId, source] of [["resume-1", "resumed-run"], ["resume-2", "group-resumed"]] as const) {
      const queued = createWorkflowRunRecord({ runId, workflow: workflow(runId, async () => undefined), options: resolveWorkflowRunOptions({ resumeFromRunId: source }), progress: progress(runId) });
      const running = transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: 2 });
      await store.save(transitionWorkflowRun(running, { state: "completed", progress: progress(runId), usage, result: { summary: `${runId} done.` }, at: 3 }));
    }
    const log = deliveryLog();
    const coordinator = loggingCoordinator(harness, log);
    // It also read group-read's outcome with workflow_runs.
    coordinator.resultObserved(ctx, "group-read");
    await coordinator.sessionStarted(ctx);

    const sent = (runId: string) => {
      const index = log.sent.findIndex((message) => isRecord(message.details) && message.details.runId === runId && message.details.wakeGroup === undefined);
      return { content: log.sent[index]?.content ?? "", trigger: log.triggers[index] };
    };
    assert.equal(sent("resumed-run").trigger, false);
    assert.ok(sent("resumed-run").content.endsWith("\nResumed as: resume-1; check that run instead."), sent("resumed-run").content);
    assert.doesNotMatch(sent("resumed-run").content, /Next:/);
    // A failed run nobody resumed still wakes the host with the call that resumes it.
    assert.equal(sent("unresumed-run").trigger, true);
    assert.match(sent("unresumed-run").content, /\nNext: /);

    // A wake group whose members the host resumed or already read delivers silently, naming the resume.
    const groupIndex = log.sent.findIndex((message) => isRecord(message.details) && isRecord(message.details.wakeGroup));
    const group = log.sent[groupIndex]?.content ?? "";
    assert.equal(log.triggers[groupIndex], false);
    assert.match(group, /^# Background wake group: audit\n\nAll 2 runs/);
    assert.match(group, /Run ID: group-resumed\nState: failed[\s\S]*\nResumed as: resume-2; check that run instead\./);
    assert.doesNotMatch(group, /Next:/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a waking delivery sent while the agent is busy is steered into the running turn, so it arms no continuation", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-busy-continuation-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-busy-continuation", harness);
  try {
    await runWorkflow(ctx, workflow("busy-run", async () => ({ summary: "Busy done." })), "", {
      runId: "busy-run",
      background: backgroundOrigin(ctx, 1, true, { dynamaxContinuation: true }),
    });
    const log = deliveryLog();
    // The user's prompt starts a turn while the delivery is being written.
    const coordinator = loggingCoordinator(harness, log, () => {
      harness.idle = false;
      return [];
    });
    await coordinator.sessionStarted(ctx);
    assert.deepEqual(log.events, ["send busy-run"]);
    assert.deepEqual(log.triggers, [true]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("after a restart, a waking delivery continues on its pool rebuilt from every run's own spend, overlapping runs included", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-continuation-"));
  const harness: SessionHarness = { branch: [], idle: true };
  const ctx = context(cwd, "session-continuation", harness);
  const store = new ProjectWorkflowRunStore(cwd);
  const usage = (output: number) => ({ agents: [], totals: { ...emptyWorkflowUsageTotals(), output }, assistantMessages: 0 });
  // One request's +100k pool: a sync run, then two background runs and another sync run that all ran at once.
  const pool = createSharedBudgetPool(100_000);
  const other = createSharedBudgetPool(20_000);
  const continuing = backgroundOrigin(ctx, 1, true, { dynamaxContinuation: true });
  const runs: Array<[string, WorkflowBackgroundOrigin | undefined, SharedBudgetPool | undefined, "completed" | "failed" | "stopped", number, number]> = [
    ["sync-before", undefined, pool, "completed", 10_000, 1],
    ["background-a", continuing, pool, "completed", 30_000, 2],
    ["sync-beside", undefined, pool, "completed", 20_000, 3],
    // A failed run's spend counts like any other.
    ["background-b", continuing, pool, "failed", 15_000, 4],
    ["other-request", continuing, other, "completed", 25_000, 5],
    ["unpooled-run", continuing, undefined, "completed", 3_000, 6],
    // The user stopped it, so it wakes nothing to continue; its spend still counts.
    ["stopped-run", continuing, pool, "stopped", 5_000, 7],
    ["silent-run", backgroundOrigin(ctx, 1, false), undefined, "completed", 0, 8],
  ];
  try {
    for (const [runId, origin, turnPool, state, output, startedAt] of runs) {
      const options = resolveWorkflowRunOptions({ ...(origin === undefined ? {} : { background: origin }), ...(turnPool === undefined ? {} : { turnPool }) });
      const queued = createWorkflowRunRecord({ runId, workflow: workflow(runId, async () => undefined), options, progress: { ...progress(runId), startedAt } });
      const running = transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: startedAt + 1 });
      await store.save(state === "completed"
        ? transitionWorkflowRun(running, { state, progress: progress(runId), usage: usage(output), result: { summary: "done" }, at: 20 })
        : transitionWorkflowRun(running, { state, progress: progress(runId), usage: usage(output), error: new Error(state), at: 20 }));
    }
    const records = await store.list();
    // Every run of the pool counts by its own spend: 10k + 30k + 20k + 15k + 5k, never a run's view of the others.
    assert.equal(turnPoolSpent(pool.id, records), 80_000);
    const restored = restoreTurnPool({ id: pool.id, total: 100_000 }, records);
    assert.equal(restored.id, pool.id);
    assert.equal(restored.remaining(), 20_000);
    assert.equal(restored.running(), 0);

    // A new process delivers the runs: each waking one of the pool continues on one rebuilt pool, which a run the
    // woken turn starts then adds to.
    const log = deliveryLog();
    await loggingCoordinator(harness, log).sessionStarted(ctx);
    const armedBefore = (runId: string) => {
      const index = log.events.indexOf(`send ${runId}`);
      assert.ok(index >= 0, runId);
      return index > 0 && log.events[index - 1]?.startsWith("arm") ? log.events[index - 1] : undefined;
    };
    assert.equal(armedBefore("background-a"), "arm 20000");
    assert.equal(armedBefore("background-b"), "arm 20000");
    assert.equal(armedBefore("other-request"), "arm 0");
    assert.equal(armedBefore("unpooled-run"), "arm none");
    assert.equal(armedBefore("stopped-run"), undefined);
    assert.equal(armedBefore("silent-run"), undefined);
    const armedPools = log.pools.filter((armed) => armed?.id === pool.id);
    assert.equal(armedPools.length, 2);
    assert.equal(armedPools[0], armedPools[1], "both wakes of the request share one rebuilt pool");

    // A record's pool is an opaque id and a positive total, never free text.
    const stored = records.find((record) => record.runId === "background-a");
    assert.deepEqual(stored?.turnPool, { id: pool.id, total: 100_000 });
    if (!stored) throw new Error("expected background-a");
    for (const turnPool of [{ id: "has space", total: 1 }, { id: pool.id, total: 0 }, { id: pool.id }, "pool"]) {
      assert.equal(isWorkflowRunRecord({ ...stored, turnPool }), false, JSON.stringify(turnPool));
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a background origin keeps its wake group and Dynamax continuation through its record; malformed ones are rejected", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-background-origin-fields-"));
  const ctx = context(cwd, "session-origin-fields", { branch: [], idle: false });
  try {
    const origin = backgroundOrigin(ctx, 1, true, { wakeGroup: "reviews:batch-1", dynamaxContinuation: true });
    assert.deepEqual(createPersistedWorkflowBackground(origin)?.origin, {
      sessionId: "session-origin-fields",
      requestedAt: 1,
      wakeOnComplete: true,
      wakeGroup: "reviews:batch-1",
      dynamaxContinuation: true,
    });
    await runWorkflow(ctx, workflow("origin-fields", async () => ({ summary: "kept" })), "", { runId: "origin-fields-run", background: origin });
    const stored = await new ProjectWorkflowRunStore(cwd).load("origin-fields-run");
    assert.equal(stored?.background?.origin.wakeGroup, "reviews:batch-1");
    assert.equal(stored?.background?.origin.dynamaxContinuation, true);

    // A wake group is a short label, never free text.
    for (const label of ["a", "reviews.v2_x:y-z", "9".repeat(64)]) assert.equal(isWakeGroup(label), true, label);
    for (const label of ["", "-lead", "has space", "x".repeat(65), "naïve", "line\nbreak"]) assert.equal(isWakeGroup(label), false, label);
    assert.equal(createPersistedWorkflowBackground({ sessionId: "s", requestedAt: 1, wakeGroup: "has space" })?.origin.wakeGroup, undefined);
    const valid = { origin: { sessionId: "s", requestedAt: 1 }, delivery: { state: "pending" } };
    assert.equal(isPersistedWorkflowBackground(valid), true);
    for (const origin of [{ wakeGroup: "has space" }, { wakeGroup: 7 }, { dynamaxContinuation: "yes" }]) {
      assert.equal(isPersistedWorkflowBackground({ ...valid, origin: { ...valid.origin, ...origin } }), false, JSON.stringify(origin));
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
