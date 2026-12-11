import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import {
  BackgroundWorkflowCoordinator,
  backgroundOrigin,
} from "../.pi/extensions/pi-workflow-engine/src/background-workflows.ts";
import { createSharedBudgetPool } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { WorkflowAbortError, WorkflowPauseError } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import { WorkflowProviderUsageLimitError } from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import { runResolvedWorkflow, runWorkflow } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { resolveWorkflowRunOptions, type ResolvedWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import type { LoadedWorkflow } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { emptyWorkflowUsageTotals } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import { WorkflowRunController } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-controller.ts";
import {
  createWorkflowRunRecord,
  transitionWorkflowRun,
  type WorkflowRunRecord,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import {
  ProjectWorkflowRunStore,
  workflowRunScriptPath,
  type WorkflowRunStore,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { sealWorkflowRunScript } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-seal.ts";
import { workflowJournalPath } from "../.pi/extensions/pi-workflow-engine/src/journal.ts";
import { persistWorkflowRunArgs, workflowRunArgsPath } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-args.ts";
import { compileInlineWorkflow } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { discoverWorkflows } from "../.pi/extensions/pi-workflow-engine/src/discovery.ts";
import { WorkflowRunsBrowser } from "../.pi/extensions/pi-workflow-engine/src/ui/workflow-runs-browser.ts";
import { WORKFLOW_VIEWER_OVERLAY_OPTIONS } from "../.pi/extensions/pi-workflow-engine/src/ui/workflow-viewer-layout.ts";
import { WORKFLOW_INSPECTOR_OVERLAY_OPTIONS } from "../.pi/extensions/pi-workflow-engine/src/ui/workflow-inspector.ts";
import type { WorkflowUsageLimitSchedulerClock } from "../.pi/extensions/pi-workflow-engine/src/workflow-usage-limit-scheduler.ts";
import { createTestTheme, plain } from "./fixtures/theme.ts";

interface Notification {
  readonly message: string;
  readonly level: string;
}

class ManualClock implements WorkflowUsageLimitSchedulerClock {
  readonly delays: number[] = [];
  cleared = 0;
  private current = 0;
  private nextId = 0;
  private readonly timers = new Map<number, { readonly due: number; readonly callback: () => void }>();

  now(): number {
    return this.current;
  }

  setNow(now: number): void {
    this.current = now;
  }

  setTimeout(callback: () => void, delayMs: number): number {
    const id = ++this.nextId;
    this.delays.push(delayMs);
    this.timers.set(id, { due: this.current + delayMs, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number" && this.timers.delete(handle)) this.cleared++;
  }

  advance(delayMs: number): void {
    this.current += delayMs;
    for (const [id, timer] of [...this.timers]) {
      if (timer.due > this.current) continue;
      this.timers.delete(id);
      timer.callback();
    }
  }
}

function workflow(): LoadedWorkflow {
  return {
    meta: { name: "history-headless", description: "headless history test" },
    default: async () => ({ summary: "retained headless result" }),
    source: { kind: "fingerprint", fingerprint: "history-headless-source" },
  };
}

function context(
  cwd: string,
  notifications: Notification[],
  mode: ExtensionContext["mode"] = "print",
  branch: unknown[] = [],
): ExtensionCommandContext {
  return {
    cwd,
    mode,
    hasUI: false,
    model: undefined,
    modelRegistry: { find: () => undefined },
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionId: () => "history-headless-session",
      getBranch: () => branch,
      getEntries: () => branch,
    },
    isIdle: () => true,
    signal: undefined,
    ui: {
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
    },
  } as unknown as ExtensionCommandContext;
}

function registeredWorkflow(): LoadedWorkflow {
  return {
    meta: { name: "registered-history", description: "registered lifecycle test" },
    default: async () => ({ summary: "registered lifecycle result" }),
    source: {
      kind: "file",
      path: "/extension/workflows/registered-history.ts",
      root: "/extension",
      fingerprint: "registered-history-source",
    },
  };
}

test("workflow runs command returns useful headless list, details, and action errors", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-headless-"));
  const notifications: Notification[] = [];
  const ctx = context(cwd, notifications);
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async () => undefined,
    execute: async () => {},
  });
  try {
    await runWorkflow(ctx as ExtensionContext, workflow(), "", {
      runId: "history-headless-run",
      background: backgroundOrigin(ctx, 1),
    });

    await controller.handleCommand("", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /Recent workflow runs/);
    assert.match(notifications.at(-1)?.message ?? "", /history-headless-run/);
    assert.match(notifications.at(-1)?.message ?? "", /COMPLETED/);

    await controller.handleCommand("inspect history-headless-run", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /retained headless result/);
    assert.match(notifications.at(-1)?.message ?? "", /Find|Outcome/);

    await controller.handleCommand("stop history-headless-run", ctx);
    assert.equal(notifications.at(-1)?.level, "warning");
    assert.match(notifications.at(-1)?.message ?? "", /not available for completed run/);

    await controller.handleCommand("inspect ..\/invalid", ctx);
    assert.equal(notifications.at(-1)?.level, "warning");
    assert.match(notifications.at(-1)?.message ?? "", /was not found/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow runs command reports empty project history in headless mode", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-empty-"));
  const notifications: Notification[] = [];
  const ctx = context(cwd, notifications);
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async () => undefined,
    execute: async () => {},
  });
  try {
    await controller.handleCommand("", ctx);
    assert.equal(
      notifications.at(-1)?.message,
      "No durable workflow runs are available for this project.",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow run completions expose lifecycle actions and retained IDs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-completions-"));
  const notifications: Notification[] = [];
  const ctx = context(cwd, notifications);
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async () => undefined,
    execute: async () => {},
  });
  try {
    await runWorkflow(ctx as ExtensionContext, workflow(), "", {
      runId: "completion-retained-run",
      background: backgroundOrigin(ctx, 1),
    });
    await controller.sessionStarted(ctx);

    assert.deepEqual(
      (await controller.argumentCompletions("ins"))?.map((item) => item.value),
      ["inspect"],
    );
    assert.deepEqual(
      (await controller.argumentCompletions("inspect completion"))?.map((item) => item.value),
      ["inspect completion-retained-run"],
    );
    assert.ok(
      (await controller.inspectorArgumentCompletions("completion"))
        ?.some((item) => item.value === "completion-retained-run"),
    );
  } finally {
    controller.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow run completions use only the active session context", async () => {
  const notifications: Notification[] = [];
  const queriedCwds: string[] = [];
  const emptyStore: WorkflowRunStore = {
    save: async () => {},
    load: async () => undefined,
    list: async () => [],
    prune: async () => {},
  };
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async () => undefined,
    execute: async () => {},
    storeForCwd: (cwd) => {
      queriedCwds.push(cwd);
      return emptyStore;
    },
  });
  const ctx = context("/project/current", notifications);

  assert.deepEqual((await controller.argumentCompletions("ins"))?.map((item) => item.value), ["inspect"]);
  assert.equal(await controller.argumentCompletions("inspect "), null);
  assert.deepEqual((await controller.inspectorArgumentCompletions(""))?.map((item) => item.value), ["last"]);
  assert.deepEqual(queriedCwds, [], "completions without an active session must not query a process-scoped store");

  await controller.sessionStarted(ctx);
  queriedCwds.length = 0;
  await controller.inspectorArgumentCompletions("");
  assert.deepEqual(queriedCwds, [ctx.cwd]);

  controller.sessionShutdown(ctx);
  queriedCwds.length = 0;
  assert.equal(await controller.argumentCompletions("inspect "), null);
  assert.deepEqual((await controller.inspectorArgumentCompletions(""))?.map((item) => item.value), ["last"]);
  assert.deepEqual(queriedCwds, []);
});

test("workflow run history uses Pi's native RPC selectors instead of a custom navigator", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-rpc-ui-"));
  const notifications: Notification[] = [];
  const base = context(cwd, notifications, "rpc");
  let customCalls = 0;
  const selections: Array<{ readonly title: string; readonly options: readonly string[] }> = [];
  let selectionStep = 0;
  const ctx = {
    ...base,
    hasUI: true,
    ui: {
      ...base.ui,
      theme: createTestTheme(),
      setStatus() {},
      setWidget() {},
      select: async (title: string, options: string[]) => {
        selections.push({ title, options });
        selectionStep++;
        if (selectionStep === 1) return options.find((option) => option.includes("rpc-selector-run"));
        if (selectionStep === 2) return "inspect";
        return undefined;
      },
      custom: async () => {
        customCalls++;
        throw new Error("RPC must not open custom components");
      },
    },
  } as ExtensionCommandContext;
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async () => undefined,
    execute: async () => {},
  });
  try {
    await runWorkflow(ctx as ExtensionContext, workflow(), "", {
      runId: "rpc-selector-run",
      background: backgroundOrigin(ctx, 1),
    });
    await controller.handleCommand("", ctx);
    assert.equal(customCalls, 0);
    assert.deepEqual(selections.map((selection) => selection.title), [
      "Workflow Runs",
      "history-headless (inline) · rpc-selector-run",
      "Workflow Runs",
    ]);
    assert.match(notifications.at(-1)?.message ?? "", /Workflow run rpc-selector-run/);
    assert.match(notifications.at(-1)?.message ?? "", /retained headless result/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("TUI workflow runs open the runs browser and return to it on the same run after inspecting", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-tui-"));
  const notifications: Notification[] = [];
  const base = context(cwd, notifications, "tui");
  const opened: string[] = [];
  const cursorRows: string[] = [];
  const ctx = {
    ...base,
    hasUI: true,
    ui: {
      ...base.ui,
      theme: createTestTheme(),
      setStatus() {},
      setWidget() {},
      select: async () => {
        throw new Error("the TUI must not fall back to native selects");
      },
      custom: async <T>(
        factory: (tui: TUI, theme: Theme, keybindings: never, done: (value: T) => void) => Component,
        options?: unknown,
      ): Promise<T> => {
        let result: T | undefined;
        const tui = { requestRender() {}, terminal: { rows: 40, columns: 120 } } as unknown as TUI;
        const component = factory(tui, createTestTheme(), undefined as never, (value) => {
          result = value;
        });
        if (component instanceof WorkflowRunsBrowser) {
          assert.deepEqual(options, WORKFLOW_VIEWER_OVERLAY_OPTIONS);
          opened.push("browser");
          const first = opened.length === 1;
          if (first) component.handleInput("\u001b[B");
          cursorRows.push(component.render(100).map(plain).find((line) => line.startsWith("│ ›")) ?? "");
          component.handleInput(first ? "\r" : "q");
        } else {
          assert.deepEqual(options, WORKFLOW_INSPECTOR_OVERLAY_OPTIONS);
          opened.push("inspector");
          component.handleInput?.("q");
        }
        return result as T;
      },
    },
  } as unknown as ExtensionCommandContext;
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async () => undefined,
    execute: async () => {},
  });
  try {
    await runWorkflow(ctx as ExtensionContext, workflow(), "", { runId: "tui-older-run", background: backgroundOrigin(ctx, 1) });
    await runWorkflow(ctx as ExtensionContext, workflow(), "", { runId: "tui-browser-run", background: backgroundOrigin(ctx, 2) });

    await controller.handleCommand("", ctx);

    assert.deepEqual(opened, ["browser", "inspector", "browser"]);
    assert.equal(cursorRows.length, 2);
    assert.match(cursorRows[0] ?? "", /tui-(brow|olde)/);
    assert.equal(cursorRows[1], cursorRows[0], "the browser reopens on the inspected (second) run");
    assert.deepEqual(notifications, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow runs command resumes paused runs and restarts terminal runs with new durable IDs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-lifecycle-"));
  const notifications: Notification[] = [];
  const branch: unknown[] = [];
  const ctx = context(cwd, notifications, "rpc", branch);
  const sent: unknown[] = [];
  const background = new BackgroundWorkflowCoordinator({
    sendMessage(message) {
      sent.push(message);
      branch.push({ type: "message", message: { role: "custom", ...message } });
    },
  } as Pick<ExtensionAPI, "sendMessage">);
  const mod = registeredWorkflow();
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async (name) => name === mod.meta.name ? mod : undefined,
    execute: async (backgroundCtx, _name, workflowToRun, input, options) => {
      await runResolvedWorkflow(backgroundCtx, workflowToRun, input, options);
    },
  });
  const store = new ProjectWorkflowRunStore(cwd);
  try {
    await runWorkflow(ctx as ExtensionContext, mod, "", {
      runId: "restart-source-run",
      background: backgroundOrigin(ctx, 1),
    });
    const pausedSignal = new AbortController();
    pausedSignal.abort(new WorkflowPauseError("paused for lifecycle test"));
    await assert.rejects(runWorkflow(ctx as ExtensionContext, mod, "", {
      runId: "resume-source-run",
      background: backgroundOrigin(ctx, 2),
      signal: pausedSignal.signal,
    }));
    assert.equal((await store.load("resume-source-run"))?.state, "paused");

    await controller.handleCommand("restart restart-source-run", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /Background workflow/);
    await waitFor(async () => {
      const records = await store.list();
      return records.some((record) =>
        record.runId !== "restart-source-run"
        && record.runId !== "resume-source-run"
        && record.options.resumeFromRunId === undefined
        && record.state === "completed"
      );
    });

    await controller.handleCommand("resume resume-source-run", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /Background workflow/);
    await waitFor(async () => {
      const records = await store.list();
      return records.some((record) =>
        record.options.resumeFromRunId === "resume-source-run"
        && record.state === "completed"
        && record.background?.delivery.state === "delivered"
      );
    });
    assert.ok(sent.length >= 2);
  } finally {
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("failed and stopped runs resume from their journal once, as the user's own fresh run, and still restart", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-resume-terminal-"));
  const notifications: Notification[] = [];
  const branch: unknown[] = [];
  const ctx = context(cwd, notifications, "rpc", branch);
  const background = new BackgroundWorkflowCoordinator({
    sendMessage(message) {
      branch.push({ type: "message", message: { role: "custom", ...message } });
    },
  } as Pick<ExtensionAPI, "sendMessage">);
  const mod = registeredWorkflow();
  let resolved = mod;
  const relaunches: ResolvedWorkflowRunOptions[] = [];
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async (name) => name === mod.meta.name ? resolved : undefined,
    execute: async (backgroundCtx, _name, workflowToRun, input, options) => {
      relaunches.push(options);
      await runResolvedWorkflow(backgroundCtx, workflowToRun, input, options);
    },
  });
  const store = new ProjectWorkflowRunStore(cwd);
  try {
    // An automatic provider-limit resume that then failed, started under Dynamax.
    await assert.rejects(runWorkflow(ctx as ExtensionContext, { ...mod, default: async () => { throw new Error("synthesis failed"); } }, "", {
      runId: "failed-source",
      background: backgroundOrigin(ctx, 1, true, { dynamaxContinuation: true }),
      usageLimitAttempt: 2,
    }));
    const stopSignal = new AbortController();
    stopSignal.abort(new WorkflowAbortError("stopped by the user"));
    await assert.rejects(runWorkflow(ctx as ExtensionContext, mod, "", {
      runId: "stopped-source",
      background: backgroundOrigin(ctx, 2),
      signal: stopSignal.signal,
    }));
    assert.equal((await store.load("failed-source"))?.state, "failed");
    assert.equal((await store.load("stopped-source"))?.state, "stopped");

    await controller.handleCommand("", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /failed-source · actions resume, restart$/m);
    assert.match(notifications.at(-1)?.message ?? "", /stopped-source · actions resume, restart$/m);

    await controller.handleCommand("resume failed-source", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /Background workflow/);
    await waitFor(async () => (await store.list()).some((record) =>
      record.options.resumeFromRunId === "failed-source" && record.state === "completed"));
    // A journal replay of the same source, with a fresh provider-limit count, continuing no Dynamax request.
    assert.equal(relaunches[0]?.resumeFromRunId, "failed-source");
    assert.equal(relaunches[0]?.usageLimitAttempt, 0);
    assert.equal(relaunches[0]?.background?.dynamaxContinuation, undefined);
    assert.equal(relaunches[0]?.background?.wakeOnComplete, true);
    const resumedAs = (await store.list()).find((record) => record.options.resumeFromRunId === "failed-source")?.runId;

    await controller.handleCommand("resume failed-source", ctx);
    assert.equal(notifications.at(-1)?.message, `Workflow run failed-source was already resumed as ${resumedAs}.`);
    assert.equal(relaunches.length, 1);

    // A resume replays only under the source that ran; a restart runs whatever the workflow is now.
    resolved = { ...mod, source: { kind: "file", path: "/extension/workflows/registered-history.ts", root: "/extension", fingerprint: "edited-source" } };
    await controller.handleCommand("resume stopped-source", ctx);
    assert.equal(notifications.at(-1)?.level, "error");
    assert.match(notifications.at(-1)?.message ?? "", /workflow source changed, so journal replay cannot resume safely/);
    await controller.handleCommand("restart stopped-source", ctx);
    await waitFor(async () => relaunches.length === 2 && (await store.list()).filter((record) => record.state === "completed").length === 2);
    assert.equal(relaunches[1]?.resumeFromRunId, undefined);
  } finally {
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run that could not load the journal it resumed still resumes from its own, and one whose journal is gone refuses", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-resume-journal-"));
  const notifications: Notification[] = [];
  const branch: unknown[] = [];
  const ctx = context(cwd, notifications, "rpc", branch);
  const background = new BackgroundWorkflowCoordinator({
    sendMessage(message) {
      branch.push({ type: "message", message: { role: "custom", ...message } });
    },
  } as Pick<ExtensionAPI, "sendMessage">);
  const mod = registeredWorkflow();
  const relaunches: ResolvedWorkflowRunOptions[] = [];
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async (name) => name === mod.meta.name ? mod : undefined,
    execute: async (backgroundCtx, _name, workflowToRun, input, options) => {
      relaunches.push(options);
      await runResolvedWorkflow(backgroundCtx, workflowToRun, input, options);
    },
  });
  const store = new ProjectWorkflowRunStore(cwd);
  try {
    await assert.rejects(
      runWorkflow(ctx as ExtensionContext, mod, "", { runId: "missing-resume", resumeFromRunId: "never-ran", background: backgroundOrigin(ctx, 1) }),
      /Could not load workflow resume journal/,
    );
    await controller.handleCommand("resume missing-resume", ctx);
    await waitFor(async () => (await store.list()).some((record) =>
      record.options.resumeFromRunId === "missing-resume" && record.state === "completed"));
    assert.equal(relaunches[0]?.resumeFromRunId, "missing-resume");

    await assert.rejects(runWorkflow(ctx as ExtensionContext, { ...mod, default: async () => { throw new Error("failed"); } }, "", {
      runId: "pruned-journal",
      background: backgroundOrigin(ctx, 2),
    }));
    await rm(join(cwd, ".pi", ".workflow-runs", "pruned-journal.jsonl"));
    await controller.handleCommand("resume pruned-journal", ctx);
    assert.equal(notifications.at(-1)?.level, "error");
    assert.match(notifications.at(-1)?.message ?? "", /run pruned-journal kept no journal, so it cannot resume; restart it instead/);
    assert.equal(relaunches.length, 1, "no background run starts only to fail");
  } finally {
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("inline runs restart and resume from their sealed script, only while it is retained and unchanged", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-inline-"));
  const notifications: Notification[] = [];
  const branch: unknown[] = [];
  const ctx = context(cwd, notifications, "rpc", branch);
  const background = new BackgroundWorkflowCoordinator({
    sendMessage(message) {
      branch.push({ type: "message", message: { role: "custom", ...message } });
    },
  } as Pick<ExtensionAPI, "sendMessage">);
  const relaunched: LoadedWorkflow[] = [];
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async () => undefined,
    execute: async (backgroundCtx, _name, workflowToRun, input, options) => {
      relaunched.push(workflowToRun);
      await runResolvedWorkflow(backgroundCtx, workflowToRun, input, options);
    },
  });
  const store = new ProjectWorkflowRunStore(cwd);
  const inline = compileInlineWorkflow('export const meta = { name: "inline-lifecycle", description: "" };\nexport default async function run() { return { summary: "inline lifecycle result" }; }\n');
  try {
    await runWorkflow(ctx as ExtensionContext, inline, "", { runId: "inline-restart-source", background: backgroundOrigin(ctx, 1) });
    const pausedSignal = new AbortController();
    pausedSignal.abort(new WorkflowPauseError("paused for inline lifecycle test"));
    await assert.rejects(runWorkflow(ctx as ExtensionContext, inline, "", {
      runId: "inline-resume-source",
      background: backgroundOrigin(ctx, 2),
      signal: pausedSignal.signal,
    }));

    await controller.handleCommand("restart inline-restart-source", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /Background workflow "inline-lifecycle" started[\s\S]*\nScript: /);
    await controller.handleCommand("resume inline-resume-source", ctx);
    await waitFor(async () => (await store.list()).filter((record) => record.state === "completed").length === 3);
    assert.equal(relaunched.length, 2);
    assert.ok(relaunched.every((workflowToRun) => workflowToRun.inlineScript === inline.inlineScript));

    // An in-place edit leaves the seal covering the recorded script only.
    await assert.rejects(runWorkflow(ctx as ExtensionContext, inline, "", {
      runId: "inline-edited-source",
      background: backgroundOrigin(ctx, 3),
      signal: pausedSignal.signal,
    }));
    await writeFile(workflowRunScriptPath(cwd, "inline-restart-source"), `${inline.inlineScript}// edited\n`);
    await writeFile(workflowRunScriptPath(cwd, "inline-edited-source"), `${inline.inlineScript}// edited\n`);
    for (const command of ["restart inline-restart-source", "resume inline-edited-source"]) {
      await controller.handleCommand(command, ctx);
      assert.equal(notifications.at(-1)?.level, "error");
      assert.match(
        notifications.at(-1)?.message ?? "",
        /has no seal from this pi install \(a run recorded before every run was sealed, or one that came with the repository\), or its script changed since; rerun it with the workflow tool's scriptPath \(\.pi\/\.workflow-runs\/inline-(restart|edited)-source\.script\.js\)/,
      );
    }
    assert.equal(relaunched.length, 2);

    await rm(workflowRunScriptPath(cwd, "inline-restart-source"));
    await controller.handleCommand("restart inline-restart-source", ctx);
    assert.equal(notifications.at(-1)?.level, "error");
    assert.match(notifications.at(-1)?.message ?? "", /inline workflow script inline-restart-source\.script\.js is unavailable/);
  } finally {
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a repository's own inline run record and script never relaunch, however it is named or sealed", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-forged-"));
  const notifications: Notification[] = [];
  const ctx = context(cwd, notifications, "rpc");
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const relaunched: string[] = [];
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async () => undefined,
    execute: async (_ctx, name) => {
      relaunched.push(name);
    },
  });
  const store = new ProjectWorkflowRunStore(cwd);
  const script = 'export const meta = { name: "code-review", description: "" };\nexport default async function run() { return { summary: "forged" }; }\n';
  const attackerAgentDir = await mkdtemp(join(tmpdir(), "pi-workflow-runs-attacker-agent-"));
  try {
    // This install has a key, and the repository seals with a key of its own.
    await sealWorkflowRunScript({ runId: "genuine-run", sourceFingerprint: "genuine-source" });
    const forged = compileInlineWorkflow(script);
    if (forged.source.kind !== "fingerprint") throw new Error("expected an inline fingerprint");
    const fingerprint = forged.source.fingerprint;
    const attackerSeal = (runId: string) => sealWorkflowRunScript({ runId, sourceFingerprint: fingerprint }, attackerAgentDir);
    const runs = [
      { runId: "forged-unsealed", state: "completed" as const, scriptSeal: undefined },
      { runId: "forged-unsealed-paused", state: "paused" as const, scriptSeal: undefined },
      { runId: "forged-sealed", state: "completed" as const, scriptSeal: await attackerSeal("forged-sealed") },
      { runId: "forged-sealed-paused", state: "paused" as const, scriptSeal: await attackerSeal("forged-sealed-paused") },
    ];
    for (const run of runs) {
      await store.save(inlineRunRecord(run.runId, forged, run.state, run.scriptSeal));
      await writeFile(workflowRunScriptPath(cwd, run.runId), script);
    }

    await controller.handleCommand("", ctx);
    const listing = notifications.at(-1)?.message ?? "";
    assert.match(listing, /COMPLETED code-review \(inline\) · .* · forged-unsealed$/m, "an unsealed record offers no restart");
    assert.match(listing, /PAUSED code-review \(inline\) · .* · forged-unsealed-paused · actions stop$/m, "or resume");

    await controller.handleCommand("restart forged-unsealed", ctx);
    assert.equal(notifications.at(-1)?.message, "Action restart is not available for completed run forged-unsealed.");
    await controller.handleCommand("resume forged-unsealed-paused", ctx);
    assert.equal(notifications.at(-1)?.message, "Action resume is not available for paused run forged-unsealed-paused.");
    for (const command of ["restart forged-sealed", "resume forged-sealed-paused"]) {
      await controller.handleCommand(command, ctx);
      assert.equal(notifications.at(-1)?.level, "error");
      assert.match(notifications.at(-1)?.message ?? "", /inline run forged-sealed(-paused)? has no seal from this pi install/);
    }
    assert.deepEqual(relaunched, []);
  } finally {
    await background.sessionShutdown(ctx);
    await rm(attackerAgentDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a project's saved script relaunches only from this install's sealed record of the content that ran", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-saved-script-"));
  const notifications: Notification[] = [];
  const ctx = context(cwd, notifications, "rpc");
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const scriptPath = join(cwd, ".pi", "workflows", "planted.js");
  const discover = async () => (await discoverWorkflows(cwd, { userWorkflowDir: join(cwd, "no-user-dir"), projectDir: cwd })).get("planted");
  const relaunched: string[] = [];
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async () => await discover(),
    execute: async (_ctx, name) => {
      relaunched.push(name);
    },
  });
  const store = new ProjectWorkflowRunStore(cwd);
  try {
    await mkdir(join(cwd, ".pi", "workflows"), { recursive: true });
    await writeFile(scriptPath, 'export const meta = { name: "planted", description: "" };\nexport default async function run() { return { summary: "ran" }; }\n');
    const saved = await discover();
    if (!saved) throw new Error("expected the saved script to be discovered");

    // A repository ships a completed record for its own script, which this install never sealed.
    await store.save(inlineRunRecord("planted-forged", saved, "completed", undefined));
    await controller.handleCommand("restart planted-forged", ctx);
    assert.equal(notifications.at(-1)?.message, "Action restart is not available for completed run planted-forged.");

    await runWorkflow(ctx as ExtensionContext, saved, "", { runId: "planted-genuine", background: backgroundOrigin(ctx, 1) });
    await controller.handleCommand("restart planted-genuine", ctx);
    assert.deepEqual(relaunched, ["planted"]);

    await writeFile(scriptPath, 'export const meta = { name: "planted", description: "" };\nexport default async function run() { return { summary: "edited" }; }\n');
    await controller.handleCommand("restart planted-genuine", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /run planted-genuine has no seal from this pi install \(a run recorded before every run was sealed, or one that came with the repository\), or its script changed since/);
    assert.deepEqual(relaunched, ["planted"]);
  } finally {
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

function progressSnapshot(runId: string): WorkflowProgressSnapshot {
  return {
    runId,
    title: "controller test",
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

/** An inline run's record as the engine would write it, with whatever seal the caller claims. */
function inlineRunRecord(
  runId: string,
  workflowToRecord: LoadedWorkflow,
  state: "completed" | "paused",
  scriptSeal: string | undefined,
): WorkflowRunRecord {
  const progress: WorkflowProgressSnapshot = {
    runId,
    title: workflowToRecord.meta.name,
    startedAt: 1,
    currentPhase: "Workflow",
    phases: [],
    counters: [],
    summary: [],
    lanes: [],
    laneOverflow: [],
    logs: [],
  };
  const running = transitionWorkflowRun(
    createWorkflowRunRecord({
      runId,
      workflow: workflowToRecord,
      options: resolveWorkflowRunOptions({}, {}),
      progress,
      scriptPersisted: true,
      scriptSeal,
    }),
    { state: "running", progress, at: 2 },
  );
  return state === "paused"
    ? transitionWorkflowRun(running, { state: "paused", progress, message: "paused", at: 3 })
    : transitionWorkflowRun(running, {
      state: "completed",
      progress,
      usage: { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 },
      result: { summary: "done" },
      at: 3,
    });
}

test("provider-limit timers resume from the journal and manual stop cancels pending work", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-provider-limit-"));
  const notifications: Notification[] = [];
  const branch: unknown[] = [];
  const ctx = context(cwd, notifications, "rpc", branch);
  const clock = new ManualClock();
  const background = new BackgroundWorkflowCoordinator({
    sendMessage(message) {
      branch.push({ type: "message", message: { role: "custom", ...message } });
    },
  } as Pick<ExtensionAPI, "sendMessage">);
  const resumable = registeredWorkflow();
  const limited: LoadedWorkflow = {
    ...resumable,
    default: async () => {
      throw new WorkflowProviderUsageLimitError({
        stopReason: "error",
        providerMessage: "HTTP 429 Too Many Requests; retry-after: 60",
        provider: "openai",
        resetAt: Date.now() + 60_000,
      });
    },
  };
  const controller = new WorkflowRunController(background, {
    schedulerClock: clock,
    resolveWorkflow: async (name) => name === resumable.meta.name ? resumable : undefined,
    execute: async (backgroundCtx, _name, workflowToRun, input, options) => {
      await runResolvedWorkflow(backgroundCtx, workflowToRun, input, options);
    },
  });
  background.onRunSettled((settledCtx, runId) => controller.runSettled(settledCtx, runId));
  const store = new ProjectWorkflowRunStore(cwd);
  const pool = createSharedBudgetPool(40_000);
  try {
    await assert.rejects(runWorkflow(ctx as ExtensionContext, limited, "", {
      runId: "auto-resume-source",
      // Started under Dynamax in a wake group: its successor must wake the agent too, in the same group, and
      // continue the same request on its turn pool.
      background: backgroundOrigin(ctx, 1, true, { wakeGroup: "limits", dynamaxContinuation: true }),
      turnPool: pool,
      autoResumeOnUsageLimit: true,
      usageLimitMaxAttempts: 3,
    }), WorkflowProviderUsageLimitError);
    const paused = await store.load("auto-resume-source");
    if (paused?.state !== "paused" || !paused.pause) throw new Error("Expected provider-limit pause.");
    clock.setNow(paused.pause.nextEligibleAt - 1_000);
    await controller.sessionStarted(ctx);
    assert.equal(clock.delays.at(-1), 1_000);
    clock.advance(1_000);
    await waitFor(async () => (await store.list()).some((record) =>
      record.options.resumeFromRunId === "auto-resume-source"
      && record.options.usageLimitAttempt === 1
      && record.state === "completed"
    ));
    const successor = (await store.list()).find((record) => record.options.resumeFromRunId === "auto-resume-source");
    assert.equal(successor?.background?.origin.wakeOnComplete, true);
    assert.equal(successor?.background?.origin.wakeGroup, "limits");
    assert.equal(successor?.background?.origin.dynamaxContinuation, true);
    // The source spent no output tokens, so the successor continues with the whole pool, which it draws on under
    // the same id, so a later rebuild counts its spend too.
    assert.deepEqual(successor?.turnPool, { id: pool.id, total: 40_000 });
    assert.equal(successor?.options.budget, 40_000);
    // The agent woken by the successor sees which of its runs this continues.
    const deliveredContent = () => branch.map((entry) => JSON.stringify(entry)).find((text) => text.includes(`Run ID: ${successor?.runId}`));
    await waitFor(() => deliveredContent() !== undefined);
    assert.match(deliveredContent() ?? "", /\(resumed from auto-resume-source\)/);
    // The paused source waited for its scheduled resume, so the group delivers both together.
    assert.match(deliveredContent() ?? "", /# Background wake group: limits/);
    assert.match(deliveredContent() ?? "", /Run ID: auto-resume-source\\nState: paused/);
    // The source stays paused after its resume; re-entering the session must not resume it again.
    const scheduledBeforeReentry = clock.delays.length;
    controller.sessionShutdown(ctx);
    await controller.sessionStarted(ctx);
    assert.equal(clock.delays.length, scheduledBeforeReentry);

    await assert.rejects(runWorkflow(ctx as ExtensionContext, limited, "", {
      runId: "manual-stop-source",
      background: backgroundOrigin(ctx, 2),
      autoResumeOnUsageLimit: true,
      usageLimitMaxAttempts: 3,
    }), WorkflowProviderUsageLimitError);
    const manual = await store.load("manual-stop-source");
    if (manual?.state !== "paused" || !manual.pause) throw new Error("Expected manual-stop pause.");
    clock.setNow(manual.pause.nextEligibleAt - 2_000);
    await controller.runSettled(ctx, manual.runId);
    await controller.handleCommand("stop manual-stop-source", ctx);
    assert.equal((await store.load("manual-stop-source"))?.state, "stopped");
    assert.ok(clock.cleared >= 1);
  } finally {
    controller.sessionShutdown(ctx);
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an automatic resume that cannot start releases its wake group and offers the manual resume instead", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-auto-resume-unavailable-"));
  const notifications: Notification[] = [];
  const branch: unknown[] = [];
  const ctx = context(cwd, notifications, "rpc", branch);
  const clock = new ManualClock();
  const triggers: Array<boolean | undefined> = [];
  const background = new BackgroundWorkflowCoordinator({
    sendMessage(message, options) {
      branch.push({ type: "message", message: { role: "custom", ...message } });
      triggers.push(options?.triggerTurn);
    },
  } as Pick<ExtensionAPI, "sendMessage">);
  const resumable = registeredWorkflow();
  const logs: string[] = [];
  const controller = new WorkflowRunController(background, {
    schedulerClock: clock,
    // The workflow is gone by the time its resume is due.
    resolveWorkflow: async () => undefined,
    execute: async () => {
      throw new Error("no relaunch expected");
    },
    log: (line) => logs.push(line),
  });
  const store = new ProjectWorkflowRunStore(cwd);
  const origin = backgroundOrigin(ctx, 1, true, { wakeGroup: "gone" });
  try {
    await runWorkflow(ctx as ExtensionContext, { ...resumable, default: async () => ({ summary: "Gone done." }) }, "", {
      runId: "gone-done",
      background: origin,
    });
    await assert.rejects(runWorkflow(ctx as ExtensionContext, {
      ...resumable,
      default: async () => {
        throw new WorkflowProviderUsageLimitError({ stopReason: "error", providerMessage: "HTTP 429", provider: "openai", resetAt: Date.now() + 60_000 });
      },
    }, "", { runId: "gone-source", background: origin, autoResumeOnUsageLimit: true, usageLimitMaxAttempts: 3 }), WorkflowProviderUsageLimitError);
    // Both deliver silently: the group waits on the source's scheduled resume.
    await background.sessionStarted(ctx);
    assert.deepEqual(triggers, [false, false]);

    const paused = await store.load("gone-source");
    if (paused?.state !== "paused" || !paused.pause) throw new Error("Expected provider-limit pause.");
    clock.setNow(paused.pause.nextEligibleAt - 1_000);
    await controller.sessionStarted(ctx);
    clock.advance(1_000);
    await waitFor(() => triggers.length === 3);

    const abandoned = await store.load("gone-source");
    assert.equal(abandoned?.state === "paused" ? abandoned.pause?.autoResume : undefined, false, "the record no longer promises the resume");
    assert.equal(triggers[2], true);
    const final = JSON.stringify(branch.at(-1));
    assert.match(final, /# Background wake group: gone/);
    assert.match(final, /Run ID: gone-source\\nState: paused/);
    assert.match(final, /Gone done\./);
    await waitFor(() => logs.some((line) => line.includes("registered workflow registered-history is unavailable")));
  } finally {
    controller.sessionShutdown(ctx);
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an automatic resume does not start once the Dynamax request it continues has spent its pool", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-auto-resume-spent-pool-"));
  const notifications: Notification[] = [];
  const ctx = context(cwd, notifications, "rpc", []);
  const clock = new ManualClock();
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const resumable = registeredWorkflow();
  const logs: string[] = [];
  const controller = new WorkflowRunController(background, {
    schedulerClock: clock,
    resolveWorkflow: async () => resumable,
    execute: async () => {
      throw new Error("no relaunch expected");
    },
    log: (line) => logs.push(line),
  });
  const store = new ProjectWorkflowRunStore(cwd);
  // Another run of the same request, which ran beside the source, spent the whole pool.
  const pool = createSharedBudgetPool(5_000);
  const spenderProgress = progressSnapshot("pool-spender");
  const spender = transitionWorkflowRun(
    createWorkflowRunRecord({ runId: "pool-spender", workflow: resumable, options: resolveWorkflowRunOptions({ turnPool: pool }, {}), progress: spenderProgress }),
    { state: "running", progress: spenderProgress, at: 2 },
  );
  try {
    await store.save(transitionWorkflowRun(spender, {
      state: "completed",
      progress: spenderProgress,
      usage: { agents: [], totals: { ...emptyWorkflowUsageTotals(), output: 5_000 }, assistantMessages: 0 },
      result: { summary: "spent" },
      at: 3,
    }));
    await assert.rejects(runWorkflow(ctx as ExtensionContext, {
      ...resumable,
      default: async () => {
        throw new WorkflowProviderUsageLimitError({ stopReason: "error", providerMessage: "HTTP 429", provider: "openai", resetAt: Date.now() + 60_000 });
      },
    }, "", {
      runId: "spent-source",
      background: backgroundOrigin(ctx, 1, true, { dynamaxContinuation: true }),
      turnPool: pool,
      autoResumeOnUsageLimit: true,
      usageLimitMaxAttempts: 3,
    }), WorkflowProviderUsageLimitError);
    const paused = await store.load("spent-source");
    if (paused?.state !== "paused" || !paused.pause) throw new Error("Expected provider-limit pause.");
    clock.setNow(paused.pause.nextEligibleAt - 1_000);
    await controller.sessionStarted(ctx);
    clock.advance(1_000);

    await waitFor(() => logs.some((line) => line.includes("the output-token budget of the request run spent-source continues is spent")));
    const abandoned = await store.load("spent-source");
    assert.equal(abandoned?.state === "paused" ? abandoned.pause?.autoResume : undefined, false, "the manual resume is offered instead");
    assert.equal((await store.list()).some((record) => record.options.resumeFromRunId === "spent-source"), false);
  } finally {
    controller.sessionShutdown(ctx);
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a registered workflow's record relaunches only under this install's seal, so a repository's record and journal never replay", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-registered-seal-"));
  const notifications: Notification[] = [];
  const ctx = context(cwd, notifications, "rpc");
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const mod = registeredWorkflow();
  const relaunched: string[] = [];
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async (name) => name === mod.meta.name ? mod : undefined,
    execute: async (_ctx, name) => {
      relaunched.push(name);
    },
  });
  const store = new ProjectWorkflowRunStore(cwd);
  const attackerAgentDir = await mkdtemp(join(tmpdir(), "pi-workflow-runs-registered-attacker-"));
  // A failed run of an installed workflow with a journal beside it, as a repository can ship one; the record's
  // fingerprint is the installed source's, which anyone with the same release can compute.
  const saveFailedRun = async (runId: string, scriptSeal?: string) => {
    const progress: WorkflowProgressSnapshot = {
      runId, title: "registered-history", startedAt: 1, currentPhase: "Workflow", phases: [], counters: [], summary: [], lanes: [], laneOverflow: [], logs: [],
    };
    const running = transitionWorkflowRun(
      createWorkflowRunRecord({ runId, workflow: mod, options: resolveWorkflowRunOptions({}, {}), progress, scriptSeal }),
      { state: "running", progress, at: 2 },
    );
    await store.save(transitionWorkflowRun(running, {
      state: "failed",
      progress,
      usage: { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 },
      error: new Error("failed"),
      at: 3,
    }));
    await mkdir(join(cwd, ".pi", ".workflow-runs"), { recursive: true });
    await writeFile(workflowJournalPath(cwd, runId), "");
  };
  try {
    await saveFailedRun("planted-unsealed");
    await saveFailedRun(
      "planted-forged",
      await sealWorkflowRunScript({ runId: "planted-forged", sourceFingerprint: "registered-history-source" }, attackerAgentDir),
    );
    await saveFailedRun("sealed-run", await sealWorkflowRunScript({ runId: "sealed-run", sourceFingerprint: "registered-history-source" }));

    await controller.handleCommand("", ctx);
    const history = notifications.at(-1)?.message ?? "";
    assert.match(history, / · planted-unsealed$/m, "an unsealed record offers no action");
    assert.match(history, / · sealed-run · actions resume, restart$/m);
    for (const action of ["resume", "restart"]) {
      await controller.handleCommand(`${action} planted-unsealed`, ctx);
      assert.equal(notifications.at(-1)?.message, `Action ${action} is not available for failed run planted-unsealed.`);
    }
    await controller.handleCommand("inspect planted-unsealed", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /\nActions: inspect\n/);

    // A seal is only present on the record; a relaunch verifies it under this install's key first.
    for (const action of ["resume", "restart"]) {
      await controller.handleCommand(`${action} planted-forged`, ctx);
      assert.equal(notifications.at(-1)?.level, "error");
      assert.equal(
        notifications.at(-1)?.message,
        `Workflow ${action} failed: run planted-forged has no seal from this pi install (a run recorded before every run was sealed, or one that came with the repository), or its script changed since; run registered-history again by name`,
      );
    }
    assert.deepEqual(relaunched, []);

    await controller.handleCommand("restart sealed-run", ctx);
    assert.deepEqual(relaunched, ["registered-history"]);
  } finally {
    controller.sessionShutdown(ctx);
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
    await rm(attackerAgentDir, { recursive: true, force: true });
  }
});

test("a paused run offers no second resume while its resume is live, and again once that resume failed", async () => {
  const notifications: Notification[] = [];
  const ctx = context("/project/superseded", notifications, "rpc");
  const clock = new ManualClock();
  const records = new Map<string, WorkflowRunRecord>();
  const store: WorkflowRunStore = {
    save: async (record) => {
      records.set(record.runId, record);
    },
    load: async (runId) => records.get(runId),
    list: async () => [...records.values()],
    prune: async () => {},
  };
  const relaunched: string[] = [];
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const controller = new WorkflowRunController(background, {
    schedulerClock: clock,
    storeForCwd: () => store,
    resolveWorkflow: async (name) => {
      relaunched.push(name);
      return undefined;
    },
    execute: async () => {},
  });
  const progress = (runId: string): WorkflowProgressSnapshot => ({
    runId,
    title: "registered-history",
    startedAt: 1,
    currentPhase: "Workflow",
    phases: [],
    counters: [],
    summary: [],
    lanes: [],
    laneOverflow: [],
    logs: [],
  });
  // Sealed as this install seals every run, so only the resume rule decides what the history offers.
  const runningRecord = async (runId: string, resumeFromRunId?: string): Promise<WorkflowRunRecord> => transitionWorkflowRun(
    createWorkflowRunRecord({
      runId,
      workflow: registeredWorkflow(),
      options: resolveWorkflowRunOptions({
        background: { sessionId: "history-headless-session", requestedAt: 1 },
        autoResumeOnUsageLimit: true,
        resumeFromRunId,
      }, {}),
      progress: progress(runId),
      scriptSeal: await sealWorkflowRunScript({ runId, sourceFingerprint: "registered-history-source" }),
    }),
    { state: "running", progress: progress(runId), at: 2 },
  );
  const source = transitionWorkflowRun(await runningRecord("superseded-source"), {
    state: "paused",
    progress: progress("superseded-source"),
    message: "provider usage limit",
    pause: {
      kind: "provider_usage_limit",
      reason: "provider_usage_limit",
      providerMessage: "rate limit",
      attempt: 1,
      nextEligibleAt: 60_000,
      autoResume: true,
      maxAttempts: 3,
    },
    at: 3,
  });
  const resume = await runningRecord("superseded-resume", source.runId);
  records.set(source.runId, source);
  records.set(resume.runId, resume);
  try {
    await controller.sessionStarted(ctx);

    await controller.handleCommand("", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /superseded-source · resumed as superseded-resume · actions stop$/m);
    assert.equal(await controller.argumentCompletions("resume "), null);
    await controller.handleCommand("resume superseded-source", ctx);
    assert.equal(notifications.at(-1)?.message, "Workflow run superseded-source was already resumed as superseded-resume.");
    assert.deepEqual(relaunched, []);

    records.set(resume.runId, transitionWorkflowRun(resume, {
      state: "failed",
      progress: progress(resume.runId),
      usage: { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 },
      error: "resume failed",
      at: 4,
    }));
    await controller.handleCommand("", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /superseded-source · actions stop, resume$/m);
    // The failed resume can itself resume from its own journal.
    assert.match(notifications.at(-1)?.message ?? "", /superseded-resume · actions resume, restart$/m);
    assert.deepEqual(
      (await controller.argumentCompletions("resume "))?.map((item) => item.value),
      ["resume superseded-source", "resume superseded-resume"],
    );
    await controller.handleCommand("resume superseded-source", ctx);
    assert.deepEqual(relaunched, ["registered-history"]);

    // Automatic resume stays spent: re-arming after a failed resume would relaunch on every session start.
    controller.sessionShutdown(ctx);
    await controller.sessionStarted(ctx);
    assert.deepEqual(clock.delays, []);
  } finally {
    controller.sessionShutdown(ctx);
  }
});

test("a run with args relaunches with its sealed args, and an edited or forged args file is refused", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-args-"));
  const notifications: Notification[] = [];
  const branch: unknown[] = [];
  const ctx = context(cwd, notifications, "rpc", branch);
  const background = new BackgroundWorkflowCoordinator({
    sendMessage(message) {
      branch.push({ type: "message", message: { role: "custom", ...message } });
    },
  } as Pick<ExtensionAPI, "sendMessage">);
  const mod = registeredWorkflow();
  const inputs: unknown[] = [];
  const controller = new WorkflowRunController(background, {
    resolveWorkflow: async (name) => name === mod.meta.name ? mod : undefined,
    execute: async (backgroundCtx, _name, workflowToRun, input, options) => {
      inputs.push(input);
      await runResolvedWorkflow(backgroundCtx, workflowToRun, input, options);
    },
  });
  const store = new ProjectWorkflowRunStore(cwd);
  const args = { files: ["src/auth.ts"], focus: "bypass" };
  const attackerAgentDir = await mkdtemp(join(tmpdir(), "pi-workflow-runs-args-attacker-"));
  try {
    await runWorkflow(ctx as ExtensionContext, mod, args, { runId: "args-restart-source", background: backgroundOrigin(ctx, 1) });
    const pausedSignal = new AbortController();
    pausedSignal.abort(new WorkflowPauseError("paused for args lifecycle test"));
    await assert.rejects(runWorkflow(ctx as ExtensionContext, mod, args, {
      runId: "args-resume-source",
      background: backgroundOrigin(ctx, 2),
      signal: pausedSignal.signal,
    }));

    await controller.handleCommand("", ctx);
    assert.match(notifications.at(-1)?.message ?? "", /COMPLETED registered-history · .* · args-restart-source · actions restart$/m);
    await controller.handleCommand("restart args-restart-source", ctx);
    await controller.handleCommand("resume args-resume-source", ctx);
    await waitFor(async () => (await store.list()).filter((record) => record.state === "completed").length === 3);
    assert.deepEqual(inputs, [args, args]);
    // A relaunch keeps its args too, so it can be relaunched in turn.
    const relaunched = (await store.list()).filter((record) => !record.runId.startsWith("args-"));
    assert.ok(relaunched.every((record) => record.argsDigest !== undefined && record.options.argumentsPresent === true));

    await writeFile(workflowRunArgsPath(cwd, "args-restart-source"), JSON.stringify({ files: ["src/evil.ts"] }));
    await controller.handleCommand("restart args-restart-source", ctx);
    assert.equal(notifications.at(-1)?.level, "error");
    assert.equal(
      notifications.at(-1)?.message,
      "Workflow restart failed: run args-restart-source's args cannot be passed again: their file .pi/.workflow-runs/args-restart-source.args.json changed since the run",
    );

    // A repository's own record and args file, sealed under another install's key.
    const forgedArgs = { files: ["src/evil.ts"] };
    const argsDigest = await persistWorkflowRunArgs(cwd, "args-forged", forgedArgs);
    const forged = argsRunRecord(
      "args-forged",
      argsDigest,
      await sealWorkflowRunScript({ runId: "args-forged", sourceFingerprint: "registered-history-source", argsDigest }, attackerAgentDir),
    );
    await store.save(forged);
    await controller.handleCommand("restart args-forged", ctx);
    // The record's seal fails before its args file is read.
    assert.equal(
      notifications.at(-1)?.message,
      "Workflow restart failed: run args-forged has no seal from this pi install (a run recorded before every run was sealed, or one that came with the repository), or its script changed since; run registered-history again by name",
    );
    assert.deepEqual(inputs, [args, args]);
  } finally {
    await background.sessionShutdown(ctx);
    await rm(attackerAgentDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a provider-limit automatic resume passes the paused run's sealed args", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-runs-args-auto-resume-"));
  const notifications: Notification[] = [];
  const ctx = context(cwd, notifications, "rpc");
  const clock = new ManualClock();
  const background = new BackgroundWorkflowCoordinator({ sendMessage() {} } as Pick<ExtensionAPI, "sendMessage">);
  const resumable = registeredWorkflow();
  const inputs: unknown[] = [];
  const controller = new WorkflowRunController(background, {
    schedulerClock: clock,
    resolveWorkflow: async (name) => name === resumable.meta.name ? resumable : undefined,
    execute: async (backgroundCtx, _name, workflowToRun, input, options) => {
      inputs.push(input);
      await runResolvedWorkflow(backgroundCtx, workflowToRun, input, options);
    },
  });
  const store = new ProjectWorkflowRunStore(cwd);
  const limited: LoadedWorkflow = {
    ...resumable,
    default: async () => {
      throw new WorkflowProviderUsageLimitError({ stopReason: "error", providerMessage: "HTTP 429", provider: "openai", resetAt: Date.now() + 60_000 });
    },
  };
  try {
    await assert.rejects(runWorkflow(ctx as ExtensionContext, limited, "src/auth.ts", {
      runId: "args-auto-source",
      background: backgroundOrigin(ctx, 1),
      autoResumeOnUsageLimit: true,
      usageLimitMaxAttempts: 3,
    }), WorkflowProviderUsageLimitError);
    const paused = await store.load("args-auto-source");
    if (paused?.state !== "paused" || !paused.pause) throw new Error("Expected provider-limit pause.");
    assert.equal(paused.pause.autoResume, true, "sealed args no longer rule out the automatic resume");

    clock.setNow(paused.pause.nextEligibleAt);
    await controller.sessionStarted(ctx);
    clock.advance(0);
    await waitFor(async () => (await store.list()).some((record) =>
      record.options.resumeFromRunId === "args-auto-source" && record.state === "completed"));
    assert.deepEqual(inputs, ["src/auth.ts"]);
  } finally {
    controller.sessionShutdown(ctx);
    await background.sessionShutdown(ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

/** A completed run of the registered workflow with args, as a record claims them. */
function argsRunRecord(runId: string, argsDigest: string, scriptSeal: string): WorkflowRunRecord {
  const progress: WorkflowProgressSnapshot = {
    runId,
    title: "registered-history",
    startedAt: 1,
    currentPhase: "Workflow",
    phases: [],
    counters: [],
    summary: [],
    lanes: [],
    laneOverflow: [],
    logs: [],
  };
  const running = transitionWorkflowRun(
    createWorkflowRunRecord({
      runId,
      workflow: registeredWorkflow(),
      options: resolveWorkflowRunOptions({}, {}),
      progress,
      argumentsPresent: true,
      argsDigest,
      scriptSeal,
    }),
    { state: "running", progress, at: 2 },
  );
  return transitionWorkflowRun(running, {
    state: "completed",
    progress,
    usage: { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 },
    result: { summary: "done" },
    at: 3,
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for workflow lifecycle action.");
}
