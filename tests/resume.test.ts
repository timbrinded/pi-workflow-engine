import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  runWorkflow,
  runWorkflowWithContext,
  type WorkflowContextOptions,
  type WorkflowEngineDependencies,
  type WorkflowProgress,
} from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { WorkflowAgentLimitError } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import type { AgentProgress, CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import {
  createWorkflowJournal,
  loadJournalEntries,
  workflowJournalPath,
} from "../.pi/extensions/pi-workflow-engine/src/journal.ts";
import { ProjectWorkflowRunStore, workflowRunRecordPath } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { hostWorkflowModelProfiles } from "../.pi/extensions/pi-workflow-engine/src/model-profiles.ts";
import type { RunDiagnosticsSnapshot } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import { formatRecoveryHint, formatRunHealth } from "../.pi/extensions/pi-workflow-engine/src/run-health.ts";
import type {
  LoadedWorkflow,
  WorkflowModule,
  WorkflowProgressEvent,
  WorkflowRef,
  WorkflowRunInput,
  WorkflowRunMetadata,
  WorkflowRunOptions,
} from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { compileInlineWorkflow } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { captureRepositoryResumeContext } from "../.pi/extensions/pi-workflow-engine/src/resume-context.ts";
import { captureSourceTreeFingerprint } from "../.pi/extensions/pi-workflow-engine/src/tree-fingerprint.ts";
import {
  TEST_TOOL,
  TEST_TOOL_DEFINITION,
  assistantTextMessage,
  createAgentRunnerSession,
  createRunContext,
  testModel,
} from "./agent-runner-fixtures.ts";
import { createGitRepo, gitCommit, runGit } from "./resume-fixtures.ts";

interface CaptureProgress extends AgentProgress, WorkflowProgress {
  readonly logs: string[];
  readonly events: WorkflowProgressEvent[];
}

function createProgress(): CaptureProgress {
  const logs: string[] = [];
  const events: WorkflowProgressEvent[] = [];
  return {
    logs,
    events,
    agentQueued() {
      return 1;
    },
    agentStart() {},
    agentTool() {},
    agentActivity() {},
    agentWaiting() {},
    agentDone() {},
    agentFailed() {},
    agentSkipped() {},
    phase() {},
    event(event: WorkflowProgressEvent) {
      events.push(event);
    },
    log(message) {
      logs.push(message);
    },
  };
}

function workflowModule(name: string, run: WorkflowModule["default"]): LoadedWorkflow {
  return {
    meta: { name, description: "" },
    default: run,
    source: { kind: "fingerprint", fingerprint: `test:${name}:${run.toString()}` },
  };
}

async function sourceTreeFingerprint(root: string): Promise<string> {
  const capture = await captureSourceTreeFingerprint(root);
  if (capture.kind === "unverifiable") throw new Error(capture.reason);
  return capture.fingerprint;
}

function contextOpts(resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>): WorkflowContextOptions {
  return { abortController: new AbortController(), submissionLimit: 16, resolveWorkflow, depth: 0, progressPrefix: "" };
}

function createLiveTextSession(onPrompt: (prompt: string) => void): CreateAgentSession {
  return async () => {
    let messages: AssistantMessage[] = [];
    let lastText: string | undefined;
    return {
      session: createAgentRunnerSession({
        get messages() {
          return messages;
        },
        systemPrompt: TEST_SYSTEM_PROMPT,
        model: TEST_MODEL,
        thinkingLevel: "low",
        async prompt(prompt) {
          onPrompt(prompt);
          lastText = `live:${prompt}`;
          messages = [assistantTextMessage(lastText)];
        },
        getLastAssistantText: () => lastText,
        subscribe() {
          return () => {};
        },
        dispose() {},
        async abort() {},
        getAllTools() {
          return [TEST_TOOL];
        },
        getActiveToolNames() {
          return [TEST_TOOL.name];
        },
        getToolDefinition(name) {
          return name === TEST_TOOL.name ? TEST_TOOL_DEFINITION : undefined;
        },
      }),
    };
  };
}

/** A session with no tools at all, as `tools: []` gives a text agent. */
function createToolFreeTextSession(onPrompt: (prompt: string) => void): CreateAgentSession {
  return async () => {
    let messages: AssistantMessage[] = [];
    let lastText: string | undefined;
    return {
      session: createAgentRunnerSession({
        get messages() {
          return messages;
        },
        systemPrompt: TEST_SYSTEM_PROMPT,
        model: TEST_MODEL,
        thinkingLevel: "low",
        async prompt(prompt) {
          onPrompt(prompt);
          lastText = `live:${prompt}`;
          messages = [assistantTextMessage(lastText)];
        },
        getLastAssistantText: () => lastText,
      }),
    };
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TEST_MODEL = testModel("test", "resume-model");
const TEST_SYSTEM_PROMPT = "Stable resume test system prompt";

function createDelayedTextSession(delays: Record<string, number>, onPrompt: (prompt: string) => void): CreateAgentSession {
  return async () => {
    let messages: AssistantMessage[] = [];
    let lastText: string | undefined;
    return {
      session: createAgentRunnerSession({
        get messages() {
          return messages;
        },
        systemPrompt: TEST_SYSTEM_PROMPT,
        model: TEST_MODEL,
        thinkingLevel: "low",
        async prompt(prompt) {
          onPrompt(prompt);
          await delay(delays[prompt] ?? 0);
          lastText = `live:${prompt}`;
          messages = [assistantTextMessage(lastText)];
        },
        getLastAssistantText: () => lastText,
        subscribe() {
          return () => {};
        },
        dispose() {},
        async abort() {},
        getAllTools() {
          return [TEST_TOOL];
        },
        getActiveToolNames() {
          return [TEST_TOOL.name];
        },
        getToolDefinition(name) {
          return name === TEST_TOOL.name ? TEST_TOOL_DEFINITION : undefined;
        },
      }),
    };
  };
}

function createSequencedTextSession(onPrompt: (prompt: string) => void): CreateAgentSession {
  let next = 0;
  return async () => {
    const sequence = ++next;
    let messages: AssistantMessage[] = [];
    let lastText: string | undefined;
    return {
      session: createAgentRunnerSession({
        get messages() {
          return messages;
        },
        systemPrompt: TEST_SYSTEM_PROMPT,
        model: TEST_MODEL,
        thinkingLevel: "low",
        async prompt(prompt) {
          onPrompt(prompt);
          lastText = `live-${sequence}:${prompt}`;
          messages = [assistantTextMessage(lastText)];
        },
        getLastAssistantText: () => lastText,
        subscribe() {
          return () => {};
        },
        dispose() {},
        async abort() {},
        getAllTools() {
          return [TEST_TOOL];
        },
        getActiveToolNames() {
          return [TEST_TOOL.name];
        },
        getToolDefinition(name) {
          return name === TEST_TOOL.name ? TEST_TOOL_DEFINITION : undefined;
        },
      }),
    };
  };
}

async function runWithJournal(input: {
  readonly cwd: string;
  readonly mod: LoadedWorkflow;
  readonly resumeFrom?: string;
  readonly writeRunId: string;
  readonly createSession: CreateAgentSession;
  readonly resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>;
  readonly resumeEditedWorkflow?: boolean;
  readonly onProgress?: (progress: CaptureProgress) => void;
  readonly fromRuns?: readonly WorkflowRunInput[];
}): Promise<unknown> {
  const progress = createProgress();
  const journal = await createWorkflowJournal({
    resumePath: input.resumeFrom ? workflowJournalPath(input.cwd, input.resumeFrom) : undefined,
    writePath: workflowJournalPath(input.cwd, input.writeRunId),
  });
  const rc = createRunContext({
    cwd: input.cwd,
    semaphore: new Semaphore(4),
    resumeEditedWorkflow: input.resumeEditedWorkflow,
    progress,
    journal,
    createSession: input.createSession,
  });

  const result = await runWorkflowWithContext(rc, progress, input.mod, "", { ...contextOpts(input.resolveWorkflow), fromRuns: input.fromRuns });
  input.onProgress?.(progress);
  return result;
}

/** Run a workflow through the engine, as the workflow tool does, keeping its live prompts, diagnostics and record. */
async function runEngine(input: {
  readonly cwd: string;
  readonly mod: LoadedWorkflow;
  readonly runId: string;
  readonly live: string[];
  readonly createSession: CreateAgentSession;
  readonly options?: WorkflowRunOptions;
}) {
  let diagnostics: RunDiagnosticsSnapshot | undefined;
  input.live.length = 0;
  await runWorkflow(fakeContext(input.cwd), input.mod, "", {
    ...input.options,
    runId: input.runId,
    onDiagnosticsSnapshot(snapshot) {
      diagnostics = snapshot;
    },
  }, { createSession: input.createSession, modelProfiles: hostWorkflowModelProfiles(undefined) });
  const record = await new ProjectWorkflowRunStore(input.cwd).load(input.runId);
  if (!record) throw new Error(`expected a record for ${input.runId}`);
  return { live: [...input.live], diagnostics, record };
}

function fakeContext(cwd: string, signal?: AbortSignal): ExtensionContext {
  return {
    hasUI: false,
    cwd,
    model: undefined,
    modelRegistry: { find: () => undefined },
    signal,
  } as unknown as ExtensionContext;
}

test("resume with the same workflow replays all completed agent results from journal", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-"));
  let livePrompts: string[] = [];
  const mod = workflowModule("linear", async (api) => {
      const first = await api.agent("first", { resume: "read-only", resumeInputs: ["."] });
      const second = await api.agent("second", { resume: "read-only", resumeInputs: ["."] });
    return [first, second];
  });

  const firstResult = await runWithJournal({
    cwd,
    mod,
    writeRunId: "first-run",
    createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
  });
  assert.deepEqual(firstResult, ["live:first", "live:second"]);
  assert.equal(livePrompts.length, 2);
  assert.equal((await loadJournalEntries(workflowJournalPath(cwd, "first-run"))).length, 2);

  livePrompts = [];
  const resumedResult = await runWithJournal({
    cwd,
    mod,
    resumeFrom: "first-run",
    writeRunId: "second-run",
    createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
  });

  assert.deepEqual(resumedResult, ["live:first", "live:second"]);
  assert.deepEqual(livePrompts, []);
  assert.equal((await loadJournalEntries(workflowJournalPath(cwd, "second-run"))).length, 2);
});

test("a tool-free agent replays on resume without a resume policy, and resume: off still runs live", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-tool-free-"));
  const livePrompts: string[] = [];
  const mod = workflowModule("tool-free", async (api) => [
    await api.agent("synthesize", { tools: [] }),
    await api.agent("judge", { tools: [], resume: "off" }),
  ]);
  const run = (writeRunId: string, resumeFrom?: string) =>
    runWithJournal({ cwd, mod, resumeFrom, writeRunId, createSession: createToolFreeTextSession((prompt) => livePrompts.push(prompt)) });
  try {
    await run("first-run");
    assert.deepEqual(livePrompts, ["synthesize", "judge"]);
    const entries = await loadJournalEntries(workflowJournalPath(cwd, "first-run"));
    assert.equal(entries.length, 1, "only the agent without resume: off is journaled");
    assert.equal("replay" in entries[0]!, false, "and its entry is verified");

    livePrompts.length = 0;
    assert.deepEqual(await run("second-run", "first-run"), ["live:synthesize", "live:judge"]);
    assert.deepEqual(livePrompts, ["judge"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("only a resumed run lets a call that may replay pass a spent agent limit to its journal lookup", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-admission-"));
  const live: string[] = [];
  const mod = workflowModule("admission", async (api) => [
    await api.agent("first", { tools: [], resume: "off" }),
    await api.agent("cached", { tools: [] }),
  ]);
  const createSession = createToolFreeTextSession((prompt) => live.push(prompt));
  try {
    await runEngine({ cwd, mod, runId: "first-run", live, createSession });
    // The live call takes the only agent; the cached one still replays.
    const resumed = await runEngine({ cwd, mod, runId: "resumed-run", live, createSession, options: { resumeFromRunId: "first-run", maxAgents: 1 } });
    assert.deepEqual(resumed.live, ["first"]);
    assert.equal(resumed.record.state, "completed");
    // Without a resume nothing can replay, so the same call is refused before it queues.
    await assert.rejects(runEngine({ cwd, mod, runId: "fresh-run", live, createSession, options: { maxAgents: 1 } }), WorkflowAgentLimitError);
    assert.deepEqual(live, ["first"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a resumed run accounts how each call used the resumed journal, and its record keeps only the fixed keys", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-accounting-"));
  const livePrompts: string[] = [];
  const mod = workflowModule("accounting", async (api) => [
    await api.agent("synthesize", { label: "synth", tools: [] }),
    // Two identical calls journal two matching entries, which a resume cannot tell apart.
    await api.agent("judge", { label: "judge:1", tools: [] }),
    await api.agent("judge", { label: "judge:2", tools: [] }),
    await api.agent("opted out", { label: "off", tools: [], resume: "off" }),
    await api.agent(`new ${String(api.args)}`, { label: "fresh", tools: [] }),
  ]);
  const store = new ProjectWorkflowRunStore(cwd);
  const dependencies: WorkflowEngineDependencies = {
    createSession: createToolFreeTextSession((prompt) => livePrompts.push(prompt)),
    modelProfiles: hostWorkflowModelProfiles(undefined),
  };
  try {
    await runWorkflow(fakeContext(cwd), mod, "first", { runId: "first-run" }, dependencies);
    livePrompts.length = 0;
    let diagnostics: RunDiagnosticsSnapshot | undefined;
    await runWorkflow(fakeContext(cwd), mod, "second", {
      runId: "second-run",
      resumeFromRunId: "first-run",
      onDiagnosticsSnapshot(snapshot) {
        diagnostics = snapshot;
      },
    }, dependencies);

    assert.deepEqual(livePrompts, ["judge", "judge", "opted out", "new second"]);
    const expected = { replayed: 1, "live-no-entry": 1, ambiguous: 2, "disabled:policy-off": 1 };
    assert.deepEqual(diagnostics?.resume, expected);
    assert.equal(diagnostics?.resumeExamples?.ambiguous, "judge:1: multiple cached entries match this agent call");
    const record = await store.load("second-run");
    assert.deepEqual(record?.health?.resume, expected);
    // Reason text stays in the transcript.
    assert.doesNotMatch(await readFile(workflowRunRecordPath(cwd, "second-run"), "utf8"), /multiple cached entries/);
    if (!record) throw new Error("expected the resumed run's record");
    assert.ok(formatRunHealth(record.progress, record.health, { audience: "record" }).includes(
      "Resume: 1 of 5 agent calls replayed; 4 ran live (live-no-entry ×1, ambiguous ×2, disabled:policy-off ×1)",
    ));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an unverified result replays only on a trusted resume of an unchanged workspace", async () => {
  const cwd = await createGitRepo();
  const livePrompts: string[] = [];
  const mod = workflowModule("trusted-resume", async (api) => api.agent("inspect the repository"));
  const dependencies: WorkflowEngineDependencies = {
    createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    modelProfiles: hostWorkflowModelProfiles(undefined),
  };
  const store = new ProjectWorkflowRunStore(cwd);
  const run = async (runId: string, options: WorkflowRunOptions = {}) => {
    let diagnostics: RunDiagnosticsSnapshot | undefined;
    livePrompts.length = 0;
    await runWorkflow(fakeContext(cwd), mod, "", {
      ...options,
      runId,
      onDiagnosticsSnapshot(snapshot) {
        diagnostics = snapshot;
      },
    }, dependencies);
    return { live: [...livePrompts], diagnostics, record: await store.load(runId) };
  };
  try {
    const first = await run("first-run");
    assert.deepEqual(first.live, ["inspect the repository"]);
    const entries = await loadJournalEntries(workflowJournalPath(cwd, "first-run"));
    assert.deepEqual(entries.map((entry) => ("replay" in entry ? entry.replay : undefined)), ["unverified"]);
    assert.equal(first.record?.health?.counts.unverifiedCalls, 1);
    assert.match(first.record?.workspaceFingerprintAtEnd ?? "", /^[0-9a-f]{64}$/);

    assert.equal(first.diagnostics?.resume, undefined, "a run that resumes nothing accounts nothing");

    const untrusted = await run("untrusted-run", { resumeFromRunId: "first-run" });
    assert.deepEqual(untrusted.live, ["inspect the repository"], "a default resume ignores unverified entries");
    assert.equal(untrusted.diagnostics?.resumeTrust, undefined);
    // The host is told that resumeTrust would have replayed it.
    assert.deepEqual(untrusted.record?.health?.resume, { "unverified-skipped": 1 });

    const trusted = await run("trusted-run", { resumeFromRunId: "first-run", resumeTrust: "unchanged-workspace" });
    assert.deepEqual(trusted.live, []);
    assert.equal(trusted.diagnostics?.resumeTrust, "applied");
    assert.deepEqual(trusted.record?.health?.resume, { replayed: 1 });
    assert.equal(trusted.record?.health?.resumeTrust, "applied");
    assert.equal(trusted.record?.workspaceFingerprintAtEnd, first.record?.workspaceFingerprintAtEnd, "the replayed entry is journaled again for the next resume");

    await writeFile(join(cwd, "tracked.txt"), "changed\n", "utf8");
    const changed = await run("changed-run", { resumeFromRunId: "trusted-run", resumeTrust: "unchanged-workspace" });
    assert.deepEqual(changed.live, ["inspect the repository"]);
    assert.equal(changed.record?.health?.resumeTrust, "workspace-changed");
    assert.ok(changed.record);
    assert.ok(
      formatRunHealth(changed.record.progress, changed.record.health, { audience: "record" }).includes(
        "Resume trust not applied: the workspace changed since the resumed run ended, so its unverified calls run live.",
      ),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a trusted resume rechecks the workspace after a live writer before reusing a reader", async () => {
  const cwd = await createGitRepo();
  try {
    const live: string[] = [];
    let contents = "baseline";
    const createSession = createLiveTextSession((prompt) => {
      live.push(prompt);
      if (prompt === "generate report") writeFileSync(join(cwd, "tracked.txt"), contents + "\n");
    });
    const mod = workflowModule("review-report", async (api) => {
      await api.agent("generate report", { resume: "off" });
      return await api.agent("review tracked.txt");
    });
    const run = (runId: string, options?: WorkflowRunOptions) => runEngine({ cwd, mod, runId, live, createSession, options });
    await run("first");
    const options = { resumeFromRunId: "first", resumeTrust: "unchanged-workspace" } as const;
    assert.deepEqual((await run("identical", options)).live, ["generate report"]);

    contents = "revised";
    const changed = await run("changed", options);
    assert.deepEqual(changed.live, ["generate report", "review tracked.txt"]);
    assert.equal(changed.record.health?.resume?.["invalidated:repository-changed"], 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("read-only calls with no verified replay are journaled unverified, and a trusted resume replays them", async () => {
  const cwd = await createGitRepo();
  const live: string[] = [];
  let mutate = true;
  const createSession = createLiveTextSession((prompt) => {
    live.push(prompt);
    // The first run's agent writes while it runs, so its read-only check cannot hold.
    if (mutate && prompt === "inspect") writeFileSync(join(cwd, "tracked.txt"), "mutated\n", "utf8");
  });
  const mod = workflowModule("read-only-unverified", async (api) => [
    await api.agent("inspect", { label: "inspect", resume: "read-only" }),
    // A declared input outside the repository cannot be captured, so this call has no verified contract at all.
    await api.agent("outside", { label: "outside", resume: "read-only", resumeInputs: ["../outside"] }),
  ]);
  const run = (runId: string, options?: WorkflowRunOptions) => runEngine({ cwd, mod, runId, live, createSession, options });
  try {
    const first = await run("first-run");
    assert.deepEqual(first.live, ["inspect", "outside"]);
    const entries = await loadJournalEntries(workflowJournalPath(cwd, "first-run"));
    assert.deepEqual(entries.map((entry) => ("replay" in entry ? entry.replay : undefined)), ["unverified", "unverified"]);
    assert.equal(first.record.health?.counts.unverifiedCalls, 2);
    assert.match(first.record.workspaceFingerprintAtEnd ?? "", /^[0-9a-f]{64}$/);

    mutate = false;
    const untrusted = await run("untrusted-run", { resumeFromRunId: "first-run" });
    assert.deepEqual(untrusted.live, ["inspect", "outside"]);
    assert.deepEqual(untrusted.record.health?.resume, { "unverified-skipped": 2 });

    const trusted = await run("trusted-run", { resumeFromRunId: "first-run", resumeTrust: "unchanged-workspace" });
    assert.deepEqual(trusted.live, []);
    assert.equal(trusted.record.health?.resumeTrust, "applied");
    assert.deepEqual(trusted.record.health?.resume, { replayed: 2 });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run that cannot fingerprint its workspace offers no resumeTrust for its unverified calls, and says why", async () => {
  const nonGit = await mkdtemp(join(tmpdir(), "pi-workflow-resume-non-git-"));
  const linked = await createGitRepo();
  await symlink("tracked.txt", join(linked, "link.txt"));
  runGit(linked, ["add", "."]);
  gitCommit(linked, "link");
  const live: string[] = [];
  const createSession = createLiveTextSession((prompt) => live.push(prompt));
  const mod = workflowModule("untrustable", async (api) => api.agent("inspect the repository", { label: "inspect" }));
  try {
    for (const [cwd, reason] of [[nonGit, "not a Git work tree"], [linked, "repository replay does not support tracked symbolic links: link.txt"]] as const) {
      const run = (runId: string, options?: WorkflowRunOptions) => runEngine({ cwd, mod, runId, live, createSession, options });
      const first = await run("first-run");
      assert.equal(first.record.workspaceFingerprintAtEnd, undefined);
      assert.deepEqual(first.record.health?.counts, { ...first.record.health?.counts, unjournaledCalls: 1, unverifiedCalls: 0, untrustableCalls: 1 });
      assert.deepEqual(formatRunHealth(first.record.progress, first.diagnostics, { audience: "transcript" }).slice(1, 3), [
        "Replayable: 0 of 1 completed agent calls journaled",
        `- resumeTrust cannot replay 1 unverified call: the workspace could not be fingerprinted when the run ended (${reason})`,
      ]);
      const target = { runId: "first-run", name: "untrustable", inline: false, scriptPersisted: false, argumentsPresent: false };
      assert.deepEqual(formatRecoveryHint(target, first.record.health?.counts), [
        'Next: call workflow { name: "untrustable" } to run it again; a resume would replay nothing.',
      ]);

      // A resume that asks for trust anyway is told why it did not apply, not to set it again.
      const trusted = await run("trusted-run", { resumeFromRunId: "first-run", resumeTrust: "unchanged-workspace" });
      assert.deepEqual(trusted.live, ["inspect the repository"]);
      assert.equal(trusted.record.health?.resumeTrust, "no-fingerprint");
      assert.deepEqual(formatRunHealth(trusted.record.progress, trusted.record.health, { audience: "record" }).slice(3, 6), [
        "Resume: 0 of 1 agent calls replayed; 1 ran live (unverified-skipped ×1)",
        "- unverified-skipped ×1: resumeTrust was requested but not applied; the Resume trust line says why",
        "Resume trust not applied: the resumed run kept no end-of-run workspace fingerprint, so no unverified call replays.",
      ]);
    }
  } finally {
    await rm(nonGit, { recursive: true, force: true });
    await rm(linked, { recursive: true, force: true });
  }
});

test("an untrusted resume names an edited source that unverified calls would also need allowed, and ambiguous entries", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-edited-unverified-"));
  const live: string[] = [];
  const createSession = createLiveTextSession((prompt) => live.push(prompt));
  const calls = async (api: Parameters<WorkflowModule["default"]>[0]) => [
    await api.agent("inspect", { label: "inspect" }),
    await api.agent("repeat", { label: "repeat:1" }),
    await api.agent("repeat", { label: "repeat:2" }),
  ];
  const mod = workflowModule("edited-unverified", calls);
  const edited = workflowModule("edited-unverified", async (api) => ({ edited: await calls(api) }));
  try {
    await runEngine({ cwd, mod, runId: "first-run", live, createSession });
    const resumed = await runEngine({ cwd, mod: edited, runId: "edited-run", live, createSession, options: { resumeFromRunId: "first-run" } });
    assert.deepEqual(resumed.live, ["inspect", "repeat", "repeat"]);
    assert.deepEqual(resumed.diagnostics?.resume, { ambiguous: 2, "unverified-skipped": 1 });
    assert.deepEqual(resumed.diagnostics?.resumeExamples, {
      ambiguous: "repeat:1: multiple cached entries match this agent call",
      "unverified-skipped": "inspect: workflow source changed, so resumeEditedWorkflow: true is needed as well",
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a resume given the same earlier run results replays the calls built from them, and different values run live", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-from-runs-"));
  const livePrompts: string[] = [];
  const mod = workflowModule("chained", async (api) =>
    api.agent(`Summarize ${JSON.stringify(api.fromRuns)}`, { resume: "read-only", resumeInputs: ["."] }));
  const run = (writeRunId: string, fromRuns: readonly WorkflowRunInput[], resumeFrom?: string) =>
    runWithJournal({ cwd, mod, resumeFrom, writeRunId, fromRuns, createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)) });
  try {
    const phaseOne = [{ runId: "phase-1", value: { rows: [1, 2, 3] } }];
    await run("first-run", phaseOne);
    assert.deepEqual(livePrompts, ['Summarize {"phase-1":{"rows":[1,2,3]}}']);

    livePrompts.length = 0;
    await run("second-run", phaseOne, "first-run");
    assert.deepEqual(livePrompts, [], "the same values give the same prompt, so the call replays");

    await run("third-run", [{ runId: "phase-1", value: { rows: [4] } }], "first-run");
    assert.deepEqual(livePrompts, ['Summarize {"phase-1":{"rows":[4]}}']);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflows with explicitly unverifiable provenance never replay cached agents", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-unverifiable-source-"));
  const mod: LoadedWorkflow = {
    meta: { name: "programmatic", description: "" },
    default: async (api) => api.agent("same prompt", { resume: "read-only", resumeInputs: ["."] }),
    source: { kind: "unverifiable", reason: "programmatic test workflow" },
  };
  try {
    await runWithJournal({ cwd, mod, writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });

    const livePrompts: string[] = [];
    await runWithJournal({
      cwd,
      mod,
      writeRunId: "second-run",
      createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    });

    assert.deepEqual(livePrompts, ["same prompt"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("changing workflow implementation invalidates all calls from the old source", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-suffix-"));
  const original = workflowModule("linear", async (api) => [
        await api.agent("a", { resume: "read-only", resumeInputs: ["."] }),
        await api.agent("b", { resume: "read-only", resumeInputs: ["."] }),
        await api.agent("c", { resume: "read-only", resumeInputs: ["."] }),
  ]);
  const changed = workflowModule("linear", async (api) => [
        await api.agent("a", { resume: "read-only", resumeInputs: ["."] }),
        await api.agent("changed", { resume: "read-only", resumeInputs: ["."] }),
        await api.agent("c", { resume: "read-only", resumeInputs: ["."] }),
  ]);

  await runWithJournal({
    cwd,
    mod: original,
    writeRunId: "first-run",
    createSession: createLiveTextSession(() => {}),
  });

  const livePrompts: string[] = [];
  const result = await runWithJournal({
    cwd,
    mod: changed,
    resumeFrom: "first-run",
    writeRunId: "second-run",
    createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
  });

  assert.deepEqual(result, ["live:a", "live:changed", "live:c"]);
  assert.deepEqual(livePrompts, ["a", "changed", "c"]);
  assert.equal((await loadJournalEntries(workflowJournalPath(cwd, "second-run"))).length, 3);
});

test("explicit edited-workflow resume reuses only behaviorally unchanged calls", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-edited-"));
  const original = workflowModule("edited", async (api) => [
    await api.agent("early", { resume: "read-only", resumeInputs: ["."] }),
    await api.agent("stable", { resume: "read-only", resumeInputs: ["."] }),
    await api.agent("late", { resume: "read-only", resumeInputs: ["."] }),
  ]);
  const edited = workflowModule("edited", async (api) => [
    await api.agent("early changed", { resume: "read-only", resumeInputs: ["."] }),
    await api.agent("stable", { resume: "read-only", resumeInputs: ["."] }),
    await api.agent("late changed", { resume: "read-only", resumeInputs: ["."] }),
    await api.agent("new", { resume: "read-only", resumeInputs: ["."] }),
  ]);
  try {
    await runWithJournal({ cwd, mod: original, writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });
    const livePrompts: string[] = [];
    let events: WorkflowProgressEvent[] = [];
    const result = await runWithJournal({
      cwd,
      mod: edited,
      resumeFrom: "first-run",
      resumeEditedWorkflow: true,
      writeRunId: "second-run",
      createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
      onProgress: (progress) => {
        events = progress.events;
      },
    });

    assert.deepEqual(result, ["live:early changed", "live:stable", "live:late changed", "live:new"]);
    assert.deepEqual(livePrompts, ["early changed", "late changed", "new"]);
    assert.equal(events.filter((event) => event.type === "counter_delta" && event.key === "resume.cached").length, 1);
    assert.equal(events.filter((event) => event.type === "counter_delta" && event.key === "resume.live").length, 3);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("edited-workflow resume keeps duplicate unkeyed calls ambiguous", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-edited-duplicates-"));
  const original = workflowModule("duplicates", async (api) => await api.parallel([
    () => api.agent("same", { resume: "read-only", resumeInputs: ["."] }),
    () => api.agent("same", { resume: "read-only", resumeInputs: ["."] }),
  ]));
  const edited = workflowModule("duplicates", async (api) => {
    api.log("edited wrapper");
    return await api.parallel([
      () => api.agent("same", { resume: "read-only", resumeInputs: ["."] }),
      () => api.agent("same", { resume: "read-only", resumeInputs: ["."] }),
    ]);
  });
  try {
    await runWithJournal({ cwd, mod: original, writeRunId: "first-run", createSession: createSequencedTextSession(() => {}) });
    const livePrompts: string[] = [];
    await runWithJournal({
      cwd,
      mod: edited,
      resumeFrom: "first-run",
      resumeEditedWorkflow: true,
      writeRunId: "second-run",
      createSession: createSequencedTextSession((prompt) => livePrompts.push(prompt)),
    });
    assert.deepEqual(livePrompts, ["same", "same"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("edited-workflow resume still invalidates repository changes", async () => {
  const cwd = await createGitRepo();
  const original = workflowModule("edited-repository", async (api) =>
    await api.agent("same", { resume: "read-only" }));
  const edited = workflowModule("edited-repository", async (api) => {
    api.log("edited wrapper");
    return await api.agent("same", { resume: "read-only" });
  });
  try {
    await runWithJournal({ cwd, mod: original, writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });
    await writeFile(join(cwd, "tracked.txt"), "changed\n", "utf8");
    const livePrompts: string[] = [];
    await runWithJournal({
      cwd,
      mod: edited,
      resumeFrom: "first-run",
      resumeEditedWorkflow: true,
      writeRunId: "second-run",
      createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    });
    assert.deepEqual(livePrompts, ["same"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

async function assertRepositoryChangeInvalidates(
  cwd: string,
  mutate: () => Promise<void>,
  expectedReason: RegExp,
): Promise<void> {
  const mod = workflowModule("repository-context", async (api) => api.agent("same prompt", { resume: "read-only" }));
  await runWithJournal({ cwd, mod, writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });
  await mutate();

  const progress = createProgress();
  const livePrompts: string[] = [];
  const journal = await createWorkflowJournal({
    resumePath: workflowJournalPath(cwd, "first-run"),
    writePath: workflowJournalPath(cwd, "second-run"),
  });
  const rc = createRunContext({
    cwd,
    semaphore: new Semaphore(4),
    progress,
    journal,
    createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
  });

  await runWorkflowWithContext(rc, progress, mod, "", contextOpts());
  assert.deepEqual(livePrompts, ["same prompt"]);
  assert.ok(progress.logs.some((line) => expectedReason.test(line)), `expected invalidation log ${expectedReason}, got ${progress.logs.join(" | ")}`);
}

test("resume keeps cache hits for unchanged git repository context", async () => {
  const cwd = await createGitRepo();
  try {
    const mod = workflowModule("unchanged-repository", async (api) => api.agent("same prompt", { resume: "read-only", resumeInputs: ["."] }));
    await runWithJournal({ cwd, mod, writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });
    const livePrompts: string[] = [];
    const result = await runWithJournal({
      cwd,
      mod,
      resumeFrom: "first-run",
      writeRunId: "second-run",
      createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    });

    assert.equal(result, "live:same prompt");
    assert.deepEqual(livePrompts, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resume ignores its own journal files when the repository does not", async () => {
  const cwd = await createGitRepo({ ignoreJournal: false });
  try {
    const mod = workflowModule("self-journal", async (api) => api.agent("same prompt", { resume: "read-only", resumeInputs: ["."] }));
    await runWithJournal({ cwd, mod, writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });

    const livePrompts: string[] = [];
    const result = await runWithJournal({
      cwd,
      mod,
      resumeFrom: "first-run",
      writeRunId: "second-run",
      createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    });

    assert.equal(result, "live:same prompt");
    assert.deepEqual(livePrompts, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resume fingerprints declared inputs relative to a workflow subdirectory", async () => {
  const root = await createGitRepo({ ignoreJournal: false });
  const cwd = join(root, "nested");
  await mkdir(cwd);
  try {
    await writeFile(join(cwd, "inside.txt"), "untracked version one\n", "utf8");
    await assertRepositoryChangeInvalidates(
      cwd,
      async () => {
        await writeFile(join(cwd, "inside.txt"), "untracked version two\n", "utf8");
      },
      /working tree contents changed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resume supports an unchanged unborn repository", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-unborn-"));
  runGit(cwd, ["init"]);
  try {
    const mod = workflowModule("unborn-repository", async (api) => api.agent("same prompt", { resume: "read-only", resumeInputs: ["."] }));
    await runWithJournal({ cwd, mod, writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });

    const livePrompts: string[] = [];
    const result = await runWithJournal({
      cwd,
      mod,
      resumeFrom: "first-run",
      writeRunId: "second-run",
      createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    });

    assert.equal(result, "live:same prompt");
    assert.deepEqual(livePrompts, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resume invalidates cached agents when repository HEAD changes", async () => {
  const cwd = await createGitRepo();
  try {
    await assertRepositoryChangeInvalidates(
      cwd,
      async () => {
        await writeFile(join(cwd, "tracked.txt"), "committed change\n", "utf8");
        runGit(cwd, ["add", "tracked.txt"]);
        gitCommit(cwd, "change");
      },
      /repository HEAD changed/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

for (const state of ["staged", "unstaged", "untracked"] as const) {
  test(`resume invalidates cached agents when ${state} content changes at the same path`, async () => {
    const cwd = await createGitRepo();
    const path = join(cwd, state === "untracked" ? "scratch.txt" : "tracked.txt");
    try {
      await writeFile(path, "dirty version one\n", "utf8");
      if (state === "staged") runGit(cwd, ["add", "tracked.txt"]);

      await assertRepositoryChangeInvalidates(
        cwd,
        async () => {
          await writeFile(path, "dirty version two\n", "utf8");
          if (state === "staged") runGit(cwd, ["add", "tracked.txt"]);
        },
        /working tree contents changed/,
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test("resume invalidates cached agents when saved workflow source changes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-saved-source-"));
  const sourcePath = join(cwd, "saved-workflow.ts");
  const run = async (api: Parameters<WorkflowModule["default"]>[0]) => api.agent("same prompt", { resume: "read-only", resumeInputs: ["."] });
  const mod = (fingerprint: string): LoadedWorkflow => ({
    meta: { name: "saved-source", description: "" },
    default: run,
    source: { kind: "file", path: sourcePath, root: cwd, fingerprint },
  });
  try {
    await writeFile(join(cwd, "package.json"), '{"name":"saved-source-fixture"}\n', "utf8");
    await writeFile(sourcePath, "// source version one\n", "utf8");
    await runWithJournal({ cwd, mod: mod(await sourceTreeFingerprint(cwd)), writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });
    await writeFile(sourcePath, "// source version two\n", "utf8");

    const livePrompts: string[] = [];
    await runWithJournal({
      cwd,
      mod: mod(await sourceTreeFingerprint(cwd)),
      resumeFrom: "first-run",
      writeRunId: "second-run",
      createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    });
    assert.deepEqual(livePrompts, ["same prompt"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resume invalidates file-backed workflows when a runtime helper changes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-helper-source-"));
  const workflowDir = join(cwd, "workflows");
  const sourceDir = join(cwd, "src");
  const sourcePath = join(workflowDir, "saved-workflow.ts");
  const helperPath = join(sourceDir, "helper.ts");
  const mod = (fingerprint: string): LoadedWorkflow => ({
    meta: { name: "helper-source", description: "" },
    default: async (api) => api.agent("same prompt", { resume: "read-only", resumeInputs: ["."] }),
    source: { kind: "file", path: sourcePath, root: cwd, fingerprint },
  });
  try {
    await mkdir(workflowDir);
    await mkdir(sourceDir);
    await writeFile(join(cwd, "package.json"), '{"name":"resume-helper-fixture"}\n', "utf8");
    await writeFile(sourcePath, 'import "../src/helper.ts";\nexport default async () => "ok";\n', "utf8");
    await writeFile(helperPath, "export const helper = 'one';\n", "utf8");
    await runWithJournal({ cwd, mod: mod(await sourceTreeFingerprint(cwd)), writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });
    await writeFile(helperPath, "export const helper = 'two';\n", "utf8");

    const livePrompts: string[] = [];
    await runWithJournal({
      cwd,
      mod: mod(await sourceTreeFingerprint(cwd)),
      resumeFrom: "first-run",
      writeRunId: "second-run",
      createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    });
    assert.deepEqual(livePrompts, ["same prompt"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("repository capture and normal workflow startup honor an already-aborted host signal", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-abort-"));
  const controller = new AbortController();
  controller.abort(new Error("stop repository capture"));
  let workflowExecuted = false;
  const mod = workflowModule("aborted-capture", async () => {
    workflowExecuted = true;
    return "unexpected";
  });
  try {
    await assert.rejects(() => captureRepositoryResumeContext(cwd, ["."], controller.signal), /stop repository capture/);
    await assert.rejects(() => runWorkflow(fakeContext(cwd, controller.signal), mod, ""), /stop repository capture/);
    assert.equal(workflowExecuted, false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resume invalidates cached agents when inline workflow source changes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-inline-source-"));
  const source = (version: string) => `
export const meta = { name: "inline-source", description: "" };
export default async function run(api) {
  // ${version}
  return api.agent("same prompt", { resume: "read-only", resumeInputs: ["."] });
}
`;
  try {
    const first = compileInlineWorkflow(source("version one"));
    await runWithJournal({ cwd, mod: first, writeRunId: "first-run", createSession: createLiveTextSession(() => {}) });
    const livePrompts: string[] = [];
    await runWithJournal({
      cwd,
      mod: compileInlineWorkflow(source("version two")),
      resumeFrom: "first-run",
      writeRunId: "second-run",
      createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    });
    assert.deepEqual(livePrompts, ["same prompt"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("parallel resume replays stable keys despite completion-order journal writes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-parallel-"));
  const original = workflowModule("parallel", async (api) =>
    await api.parallel([
      () => api.agent("slow", { resume: "read-only", resumeInputs: ["."] }),
      () => api.agent("fast", { resume: "read-only", resumeInputs: ["."] }),
    ]),
  );
  const edited = workflowModule("parallel", async (api) => {
    api.log("edited wrapper");
    return await api.parallel([
      () => api.agent("slow", { resume: "read-only", resumeInputs: ["."] }),
      () => api.agent("fast", { resume: "read-only", resumeInputs: ["."] }),
    ]);
  });

  await runWithJournal({
    cwd,
    mod: original,
    writeRunId: "first-run",
    createSession: createDelayedTextSession({ slow: 20, fast: 0 }, () => {}),
  });
  assert.deepEqual(
    (await loadJournalEntries(workflowJournalPath(cwd, "first-run"))).map((entry) =>
      entry.version === 2 ? entry.result : entry.value,
    ),
    ["live:fast", "live:slow"],
  );

  const livePrompts: string[] = [];
  const result = await runWithJournal({
    cwd,
    mod: edited,
    resumeFrom: "first-run",
    resumeEditedWorkflow: true,
    writeRunId: "second-run",
    createSession: createDelayedTextSession({}, (prompt) => livePrompts.push(prompt)),
  });

  assert.deepEqual(result, ["live:slow", "live:fast"]);
  assert.deepEqual(livePrompts, []);
});

test("pipeline resume replays later stages by stable item keys", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-pipeline-"));
  const mod = workflowModule("pipeline", async (api) =>
    await api.pipeline(
      ["slow", "fast"],
      async (_acc, item) => await api.agent(`stage1:${item}`, { resume: "read-only", resumeInputs: ["."] }),
      async (acc, item) => `${acc}|${await api.agent(`stage2:${item}`, { resume: "read-only", resumeInputs: ["."] })}`,
    ),
  );

  await runWithJournal({
    cwd,
    mod,
    writeRunId: "first-run",
    createSession: createDelayedTextSession({ "stage1:slow": 20, "stage1:fast": 0 }, () => {}),
  });

  const livePrompts: string[] = [];
  const result = await runWithJournal({
    cwd,
    mod,
    resumeFrom: "first-run",
    writeRunId: "second-run",
    createSession: createDelayedTextSession({}, (prompt) => livePrompts.push(prompt)),
  });

  assert.deepEqual(result, ["live:stage1:slow|live:stage2:slow", "live:stage1:fast|live:stage2:fast"]);
  assert.deepEqual(livePrompts, []);
});

test("cacheKey disambiguates repeated identical agent prompts for resume", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-cache-key-"));
  const mod = workflowModule("repeated", async (api) =>
    await api.parallel([
      () => api.agent("same", { cacheKey: "item:a", resume: "read-only", resumeInputs: ["."] }),
      () => api.agent("same", { cacheKey: "item:b", resume: "read-only", resumeInputs: ["."] }),
    ]),
  );

  const first = await runWithJournal({
    cwd,
    mod,
    writeRunId: "first-run",
    createSession: createSequencedTextSession(() => {}),
  });

  const livePrompts: string[] = [];
  const resumed = await runWithJournal({
    cwd,
    mod,
    resumeFrom: "first-run",
    writeRunId: "second-run",
    createSession: createSequencedTextSession((prompt) => livePrompts.push(prompt)),
  });

  assert.ok(Array.isArray(first));
  assert.deepEqual([...first].sort(), ["live-1:same", "live-2:same"]);
  assert.deepEqual(resumed, first);
  assert.deepEqual(livePrompts, []);
});

test("sub-workflow agents share the same resume journal", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-resume-child-"));
  const child = workflowModule("child", async (api) => api.agent("child", { resume: "read-only", resumeInputs: ["."] }));
  const parent = workflowModule("parent", async (api) => [
    await api.agent("parent-1", { resume: "read-only", resumeInputs: ["."] }),
    await api.workflow("child"),
    await api.agent("parent-2", { resume: "read-only", resumeInputs: ["."] }),
  ]);
  const resolveWorkflow = async (ref: WorkflowRef) => {
    if (ref === "child") return child;
    throw new Error(`unexpected workflow ${ref}`);
  };

  await runWithJournal({
    cwd,
    mod: parent,
    writeRunId: "first-run",
    createSession: createLiveTextSession(() => {}),
    resolveWorkflow,
  });
  assert.deepEqual(
    (await loadJournalEntries(workflowJournalPath(cwd, "first-run"))).map((entry) =>
      entry.version === 2 ? entry.result : entry.value,
    ),
    ["live:parent-1", "live:child", "live:parent-2"],
  );

  const livePrompts: string[] = [];
  const result = await runWithJournal({
    cwd,
    mod: parent,
    resumeFrom: "first-run",
    writeRunId: "second-run",
    createSession: createLiveTextSession((prompt) => livePrompts.push(prompt)),
    resolveWorkflow,
  });

  assert.deepEqual(result, ["live:parent-1", "live:child", "live:parent-2"]);
  assert.deepEqual(livePrompts, []);
});

test("runWorkflow reports run metadata and logs the generated run id", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-meta-"));
  let metadata: WorkflowRunMetadata | undefined;
  const mod = workflowModule("metadata", async () => "ok");
  await mkdir(join(cwd, ".pi", ".workflow-runs"), { recursive: true });
  await writeFile(workflowJournalPath(cwd, "old-run"), "", "utf8");

  const result = await runWorkflow(fakeContext(cwd), mod, "", {
    runId: "new-run",
    resumeFromRunId: "old-run",
    onRunMetadata(value) {
      metadata = value;
    },
  });

  assert.equal(result, "ok");
  assert.deepEqual(metadata, {
    runId: "new-run",
    resumedFromRunId: "old-run",
    journalPath: workflowJournalPath(cwd, "new-run"),
    recordPath: workflowRunRecordPath(cwd, "new-run"),
  });
});
