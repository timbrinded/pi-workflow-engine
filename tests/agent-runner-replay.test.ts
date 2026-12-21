import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { Type, type TSchema } from "typebox";
import { createAgentReplayPlan } from "../.pi/extensions/pi-workflow-engine/src/agent-replay.ts";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import type { WorkflowBudget } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import {
  isVerifiedJournalIdentity,
  type JournalIdentity,
  type JournalLookup,
  type WorkflowJournal,
} from "../.pi/extensions/pi-workflow-engine/src/journal.ts";
import { captureRepositoryMutationGuard, type AgentResumeContext } from "../.pi/extensions/pi-workflow-engine/src/resume-context.ts";
import { RunDiagnostics } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import { createWorkflowUsageRecorder } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import {
  DEFAULT_SESSION_MODEL,
  RESUME_BASE_CONTEXT,
  TEST_TOOL,
  TEST_TOOL_DEFINITION,
  assistantTextMessage,
  createAgentRunnerSession,
  createProgress,
  createRegistry,
  createRunContext,
  createTextSession,
  executeTestFinalAnswer,
  runAgent,
  testModel,
} from "./agent-runner-fixtures.ts";
import { verifiedJournalKey } from "./resume-fixtures.ts";

test("runAgent resume cache uses effective model identity rather than model ref syntax", async () => {
  const target = testModel("anthropic", "claude-cache");
  const prompt = "hello";
  const bareOptions = { label: "model-cache", model: "claude-cache", resume: "read-only" as const, resumeInputs: [] };
  const qualifiedOptions = { label: "model-cache", model: "anthropic/claude-cache", resume: "read-only" as const, resumeInputs: [] };
  assert.equal(verifiedJournalKey(prompt, bareOptions), verifiedJournalKey(prompt, qualifiedOptions));

  let observedModel: AgentResumeContext["session"]["model"] | undefined;
  const journal: WorkflowJournal = {
    has: () => true,
    lookup(_key, identity) {
      observedModel = identity.session.model;
      return { hit: true, value: "cached-value" };
    },
    async record() {
      return { ok: true };
    },
  };
  let createSessionCalls = 0;
  const createSession: CreateAgentSession = async (options) => {
    createSessionCalls += 1;
    return createTextSession(options.model);
  };

  const result = await runAgent(
    createRunContext({ createSession, modelRegistry: createRegistry([target]), journal }),
    prompt,
    qualifiedOptions,
    RESUME_BASE_CONTEXT,
  );

  assert.equal(result, "cached-value");
  assert.equal(createSessionCalls, 1);
  assert.deepEqual(observedModel, { provider: "anthropic", id: "claude-cache" });
});

test("runAgent invalidates resume cache when the inherited host model changes", async () => {
  const hostA = testModel("anthropic", "claude-host-a");
  const hostB = testModel("anthropic", "claude-host-b");
  const prompt = "hello";
  const opts = { label: "inherited-model-cache", resume: "read-only" as const, resumeInputs: [] };
  const journal: WorkflowJournal = {
    has: () => true,
    lookup(_key, identity) {
      return identity.session.model.id === hostA.id
        ? { hit: true, value: "cached-value" }
        : { hit: false, reason: "effective model changed" };
    },
    async record() {
      return { ok: true };
    },
  };
  const progress = createProgress();
  let createSessionCalls = 0;
  const createSession: CreateAgentSession = async (options) => {
    createSessionCalls += 1;
    return createTextSession(options.model);
  };

  const result = await runAgent(
    createRunContext({ createSession, hostModel: hostB, progress, journal }),
    prompt,
    opts,
    RESUME_BASE_CONTEXT,
  );

  assert.equal(result, "done");
  assert.equal(createSessionCalls, 1);
  assert.ok(progress.events.includes("log:inherited-model-cache: cached result invalidated (effective model changed)"));
});


test("runAgent resolves replay identity before returning a cached result without spending budget", async () => {
  let createSessionCalls = 0;
  const createSession: CreateAgentSession = async () => {
    createSessionCalls += 1;
    return createTextSession();
  };
  const progress = createProgress();
  const usage = createWorkflowUsageRecorder();
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      return { hit: true, value: "cached-value" };
    },
    async record() {
      return { ok: true };
    },
  };
  const exhausted: WorkflowBudget = { total: 100, spent: () => 250, remaining: () => 0, reserve: () => 0, reserved: () => 0 };

  const result = await runAgent(createRunContext({ createSession, progress, usage, journal, budget: exhausted, resuming: true }), "hello", {
    label: "cached",
    resume: "read-only",
    resumeInputs: [],
  });

  assert.equal(result, "cached-value");
  assert.equal(createSessionCalls, 1);
  assert.ok(progress.events.includes("log:cached: using cached result from workflow journal"));
});

test("tool-free structured agents can replay without fingerprinting the workspace", async () => {
  const schema = Type.Object({ ok: Type.Boolean() });
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      return { hit: true, value: { ok: true } };
    },
    async record() {
      return { ok: true };
    },
  };
  const createSession: CreateAgentSession = async (options) => {
    const finalTool = options.customTools?.find((tool) => tool.name === "final_answer");
    if (!finalTool) throw new Error("expected final-answer tool");
    return {
      session: createAgentRunnerSession({
        messages: [],
        systemPrompt: `Work in ${options.cwd}`,
        model: DEFAULT_SESSION_MODEL,
        thinkingLevel: "low",
        async prompt() {
          throw new Error("cached synthesis must not prompt");
        },
        subscribe() {
          return () => {};
        },
        dispose() {},
        async abort() {},
        getAllTools() {
          return [{
            name: finalTool.name,
            description: finalTool.description,
            parameters: finalTool.parameters,
            promptGuidelines: finalTool.promptGuidelines ?? [],
            exposure: "direct",
            sourceInfo: { path: "<sdk:final_answer>", source: "sdk", scope: "temporary", origin: "top-level" },
          }];
        },
        getActiveToolNames() {
          return [finalTool.name];
        },
        getToolDefinition(name) {
          return name === finalTool.name ? finalTool : undefined;
        },
      }),
    };
  };

  const result = await runAgent(
    createRunContext({ createSession, cwd: process.cwd(), journal }),
    "synthesize",
    { resume: "read-only", tools: [], schema },
  );
  assert.deepEqual(result, { ok: true });

  // An explicit `skills: []` overrides skill-like prompt text, so the agent has no
  // workspace to fingerprint: the cache hits even from an unreadable cwd.
  const optedOut = await runAgent(
    createRunContext({ createSession, cwd: join(tmpdir(), "pi-workflow-replay-missing-cwd"), journal }),
    "synthesize the evidence; use the diagnose skill",
    { resume: "read-only", tools: [], skills: [], schema },
  );
  assert.deepEqual(optedOut, { ok: true });
});

test("runAgent records successful live results into the journal", async () => {
  const recorded: Array<{ readonly key: string; readonly value: unknown; readonly label: unknown }> = [];
  const journal: WorkflowJournal = {
    has: () => true,
    lookup(): JournalLookup {
      return { hit: false };
    },
    async record(key, value, _identity, label) {
      recorded.push({ key, value, label });
      return { ok: true };
    },
  };

  const rc = createRunContext({ createSession: async () => createTextSession(), journal });
  const result = await runAgent(rc, "hello", {
    label: "live",
    phase: "Verify",
    resume: "read-only",
    resumeInputs: [],
  });

  assert.equal(result, "done");
  assert.deepEqual(recorded, [{
    key: verifiedJournalKey("hello", { label: "live", resumeInputs: [] }),
    value: "done",
    label: { label: "live", phase: "Verify" },
  }]);
  assert.equal(rc.diagnostics.snapshot().counts.journaledCalls, 1);
  assert.equal(rc.diagnostics.snapshot().counts.unjournaledCalls, 0);
});

test("a structured agent that needed a schema re-prompt is still journaled", async () => {
  const recorded: unknown[] = [];
  const journal: WorkflowJournal = {
    has: () => true,
    lookup(): JournalLookup {
      return { hit: false };
    },
    async record(_key, value) {
      recorded.push(value);
      return { ok: true };
    },
  };
  const createSession: CreateAgentSession = async (options) => {
    const finalTool = options.customTools?.find((tool) => tool.name === "final_answer");
    if (!finalTool) throw new Error("expected final-answer tool");
    const finalToolInfo = {
      name: finalTool.name,
      description: finalTool.description,
      parameters: finalTool.parameters,
      promptGuidelines: [],
      exposure: "direct" as const,
      sourceInfo: { path: "<sdk:final_answer>", source: "sdk", scope: "temporary", origin: "top-level" } as const,
    };
    // Like pi, the active tool set drives the effective system prompt.
    let active = [...(options.tools ?? [])];
    let prompts = 0;
    return {
      session: {
        ...createAgentRunnerSession({
          model: DEFAULT_SESSION_MODEL,
          async prompt() {
            prompts += 1;
            if (prompts === 2) await executeTestFinalAnswer(options, { ok: true });
          },
          getAllTools: () => [TEST_TOOL, finalToolInfo],
          getActiveToolNames: () => [...active],
          getToolDefinition: (name) => (name === TEST_TOOL.name ? TEST_TOOL_DEFINITION : name === finalTool.name ? finalTool : undefined),
          setActiveToolsByName(names) {
            active = [...names];
          },
        }),
        get systemPrompt() {
          return `Tools: ${active.join(", ")}`;
        },
      },
    };
  };

  const result = await runAgent(createRunContext({ createSession, journal }), "hello", {
    label: "repaired",
    resume: "read-only",
    resumeInputs: [],
    tools: ["read"],
    schema: Type.Object({ ok: Type.Boolean() }),
  });

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(recorded, [{ ok: true }]);
});

test("an agent that recovers through an agentRetries restart is still journaled", async () => {
  const recorded: unknown[] = [];
  const journal: WorkflowJournal = {
    has: () => true,
    lookup(): JournalLookup {
      return { hit: false };
    },
    async record(_key, value) {
      recorded.push(value);
      return { ok: true };
    },
  };
  const failedTurn = { ...assistantTextMessage(""), stopReason: "error" as const, errorMessage: "503 service unavailable" };
  let sessions = 0;
  const createSession: CreateAgentSession = async () => {
    sessions += 1;
    if (sessions > 1) return createTextSession();
    return { session: createAgentRunnerSession({ model: DEFAULT_SESSION_MODEL, messages: [failedTurn] }) };
  };

  const result = await runAgent(
    createRunContext({ createSession, journal, agentRetries: 1, retryScheduler: { async sleep() {} } }),
    "hello",
    { label: "recovered", resume: "read-only", resumeInputs: [] },
  );

  assert.equal(result, "done");
  assert.equal(sessions, 2);
  assert.deepEqual(recorded, ["done"]);
});

test("a resumed call is accounted once however many attempts it takes, its reason text kept for the transcript", async () => {
  const reason = "repository replay does not support tracked symbolic links: secrets/key.pem";
  const journal: WorkflowJournal = {
    has: () => true,
    lookup: () => ({ hit: false, reason }),
    async record() {
      return { ok: true };
    },
  };
  const failedTurn = { ...assistantTextMessage(""), stopReason: "error" as const, errorMessage: "503 service unavailable" };
  let sessions = 0;
  // A tool-free session, as `tools: []` gives a text agent, so its replay needs no Git capture.
  const createSession: CreateAgentSession = async () => {
    sessions += 1;
    const messages = sessions === 1 ? [failedTurn] : [assistantTextMessage("done")];
    return { session: createAgentRunnerSession({ model: DEFAULT_SESSION_MODEL, messages, getLastAssistantText: () => "done" }) };
  };
  const progress = createProgress();
  const diagnostics = new RunDiagnostics({ semaphore: new Semaphore(1), resuming: true });
  const rc = createRunContext({ createSession, journal, progress, diagnostics, agentRetries: 1, retryScheduler: { async sleep() {} } });

  assert.equal(await runAgent(rc, "judge", { label: "judge", tools: [] }), "done");
  assert.equal(sessions, 2, "the provider retry ran the call twice");
  const snapshot = diagnostics.snapshot();
  assert.deepEqual(snapshot.resume, { "invalidated:unsupported-repository": 1 });
  assert.equal(snapshot.resumeExamples?.["invalidated:unsupported-repository"], `judge: ${reason}`);
  assert.ok(progress.events.includes(`log:judge: cached result invalidated (${reason})`));
});

test("a completed call with no resume policy is named by its label pattern, and an opted-out call is not", async () => {
  const rc = createRunContext({ createSession: async () => createTextSession() });
  await runAgent(rc, "inspect a", { label: "find:1" });
  await runAgent(rc, "inspect b", { label: "find:2" });
  await runAgent(rc, "inspect c", { label: "find:3", resume: "off" });
  assert.deepEqual(rc.diagnostics.snapshot().unpolicied, { calls: 2, labels: ["find:#"], more: false });
});

test("with no resume policy only an agent with no workspace capability plans verified replay", () => {
  const key = verifiedJournalKey("p", {});
  assert.deepEqual(createAgentReplayPlan("p", { tools: [] }), { kind: "shared", key: verifiedJournalKey("p", { tools: [] }), additionalInputs: [] });
  assert.deepEqual(createAgentReplayPlan("p", {}), { kind: "unverified", key });
  // A read-only allowlist can still observe the workspace.
  assert.equal(createAgentReplayPlan("p", { tools: ["read", "grep"] }).kind, "unverified");
  assert.equal(createAgentReplayPlan("p", { tools: [], toolHints: ["search"] }).kind, "unverified");
  assert.deepEqual(createAgentReplayPlan("p", { tools: [], resume: "off" }), { kind: "off" });
  assert.deepEqual(createAgentReplayPlan("p", { resume: "off" }), { kind: "off" });
  // A call that cannot be keyed runs live without a replay_disabled warning it never asked for.
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.deepEqual(createAgentReplayPlan("p", { tools: [], schema: cyclic }), { kind: "off" });
  assert.equal(createAgentReplayPlan("p", { tools: [], schema: cyclic, resume: "read-only" }).kind, "disabled");
});

test("shared-workspace agents with no resume policy run live and are journaled unverified", async () => {
  let lookups = 0;
  const recorded: { readonly key: string; readonly identity: JournalIdentity }[] = [];
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      lookups += 1;
      return { hit: true, value: "stale" };
    },
    async record(key, _result, identity) {
      recorded.push({ key, identity });
      return { ok: true };
    },
  };

  const rc = createRunContext({ createSession: async () => createTextSession(), journal });
  const result = await runAgent(rc, "hello", {
    label: "default-live",
  });
  assert.equal(result, "done", "only a run that trusts an unchanged workspace replays an unverified entry");
  // An untrusted run only checks whether one exists, and whether its workflow source matches, to say why the call ran live.
  assert.equal(lookups, 2);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.key, verifiedJournalKey("hello", { label: "default-live" }));
  assert.equal(isVerifiedJournalIdentity(recorded[0]!.identity), false, "no repository state is captured");
  // A resume would run it again unless it trusts the workspace, and the recovery hint says so.
  assert.equal(rc.diagnostics.snapshot().counts.unjournaledCalls, 1);
  assert.equal(rc.diagnostics.snapshot().counts.unverifiedCalls, 1);
  assert.equal(rc.diagnostics.snapshot().counts.journaledCalls, 0);
});

test("a trusted run replays an unverified entry without prompting or spending budget", async () => {
  const lookups: JournalIdentity[] = [];
  const journal: WorkflowJournal = {
    has: () => true,
    lookup(_key, identity) {
      lookups.push(identity);
      return isVerifiedJournalIdentity(identity) ? { hit: false } : { hit: true, value: "earlier" };
    },
    async record() {
      return { ok: true };
    },
  };
  const progress = createProgress();
  const exhausted: WorkflowBudget = { total: 100, spent: () => 250, remaining: () => 0, reserve: () => 0, reserved: () => 0 };
  const cwd = process.cwd();
  const workspace = await captureRepositoryMutationGuard(cwd);
  assert.equal(workspace.kind, "verified");
  const rc = createRunContext({
    cwd, createSession: async () => createTextSession(), journal, progress, budget: exhausted, resuming: true,
    trustedWorkspaceFingerprint: workspace.fingerprint,
  });

  assert.equal(await runAgent(rc, "hello", { label: "trusted" }), "earlier");
  assert.equal(lookups.length, 1);
  assert.ok(progress.events.includes("log:trusted: using unverified cached result from workflow journal (resume trust)"));
  assert.equal(rc.diagnostics.snapshot().counts.unverifiedCalls, 1, "the hit is journaled unverified again, so resume chains keep working");
});

test("read-only workspace replay defaults to the Git-visible repository contract", async () => {
  let journalCalls = 0;
  const progress = createProgress();
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      journalCalls += 1;
      return { hit: true, value: "stale" };
    },
    async record() {
      journalCalls += 1;
      return { ok: true };
    },
  };

  const result = await runAgent(
    createRunContext({ createSession: async () => createTextSession(), journal, progress }),
    "hello",
    { label: "missing-input-contract", resume: "read-only" },
  );

  assert.equal(result, "stale");
  assert.equal(journalCalls, 2);
  assert.ok(!progress.events.some((event) => event.includes("resume disabled")));
});

test("read-only agents that mutate the repository are journaled only unverified", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-read-only-contract-"));
  const recorded: JournalIdentity[] = [];
  const progress = createProgress();
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      return { hit: false };
    },
    async record(_key, _result, identity) {
      recorded.push(identity);
      return { ok: true };
    },
  };
  const createSession: CreateAgentSession = async () => ({
    session: createAgentRunnerSession({
      messages: [assistantTextMessage("done")],
      systemPrompt: "Test system prompt",
      model: DEFAULT_SESSION_MODEL,
      thinkingLevel: "low",
      async prompt() {
        await writeFile(join(cwd, "mutation.txt"), "changed\n", "utf8");
      },
      getLastAssistantText: () => "done",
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
  });
  try {
    assert.equal(
      await runAgent(createRunContext({ createSession, cwd, progress, journal }), "hello", {
        label: "contract",
        resume: "read-only",
        resumeInputs: ["."],
      }),
      "done",
    );
    assert.equal(recorded.length, 1);
    assert.equal(isVerifiedJournalIdentity(recorded[0]!), false, "no verified entry binds the changed repository");
    assert.ok(progress.events.some((event) => event.includes("read-only resume contract was not recorded")));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("cache hits are invalidated when session disposal changes the repository", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-cache-dispose-race-"));
  const progress = createProgress();
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      return { hit: true, value: "cached-value" };
    },
    async record() {
      return { ok: true };
    },
  };
  let sessions = 0;
  let prompts = 0;
  const createSession: CreateAgentSession = async () => {
    sessions += 1;
    const created = createTextSession();
    return {
      session: {
        ...created.session,
        async prompt() {
          prompts += 1;
        },
        dispose() {
          if (sessions === 1) writeFileSync(join(cwd, "changed-during-dispose.txt"), "changed\n", "utf8");
        },
      },
    };
  };

  try {
    const result = await runAgent(
      createRunContext({ createSession, cwd, progress, journal }),
      "hello",
      { resume: "read-only", resumeInputs: ["."] },
    );
    assert.equal(result, "done");
    assert.equal(sessions, 2);
    assert.equal(prompts, 1);
    assert.ok(progress.events.some((event) => event.includes("cached result invalidated after cleanup")));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("cache hits are invalidated when session setup changes the repository", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-cache-setup-race-"));
  const progress = createProgress();
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      return { hit: true, value: "cached-value" };
    },
    async record() {
      return { ok: true };
    },
  };
  let prompts = 0;
  const createSession: CreateAgentSession = async () => {
    writeFileSync(join(cwd, "changed-during-setup.txt"), "changed\n", "utf8");
    const created = createTextSession();
    return {
      session: {
        ...created.session,
        async prompt() {
          prompts += 1;
        },
      },
    };
  };

  try {
    assert.equal(
      await runAgent(createRunContext({ createSession, cwd, progress, journal }), "hello", { resume: "read-only", resumeInputs: ["."] }),
      "done",
    );
    assert.equal(prompts, 1);
    assert.ok(progress.events.some((event) => event.includes("cached result invalidated (working tree contents changed)")));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resume off never inspects hostile schemas", async () => {
  const schema = new Proxy<Record<string, unknown>>({}, {
    ownKeys() {
      throw new Error("schema identity must not be inspected");
    },
  });
  const result = await runAgent(
    createRunContext({
      createSession: async (options) => {
        const created = createTextSession();
        return {
          session: {
            ...created.session,
            async prompt() {
              await executeTestFinalAnswer(options, { ok: true });
            },
          },
        };
      },
    }),
    "hello",
    { resume: "off", schema: schema as unknown as TSchema },
  );
  assert.deepEqual(result, { ok: true });
});

test("runAgent returns cached results when journal write-through fails", async () => {
  const progress = createProgress();
  const journal: WorkflowJournal = {
    has: () => true,
    lookup(): JournalLookup {
      return { hit: true, value: "cached-value" };
    },
    async record() {
      return { ok: false, error: "disk full" };
    },
  };
  let createSessionCalls = 0;
  const createSession: CreateAgentSession = async () => {
    createSessionCalls += 1;
    return createTextSession();
  };

  const result = await runAgent(createRunContext({ createSession, progress, journal }), "hello", {
    label: "cached",
    resume: "read-only",
    resumeInputs: [],
  });

  assert.equal(result, "cached-value");
  assert.equal(createSessionCalls, 1);
  assert.ok(progress.events.includes("log:cached: workflow journal write failed (disk full); future resume may be incomplete"));
});

test("invalid cached text values are treated as misses", async () => {
  const progress = createProgress();
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      return { hit: true, value: { stale: true } };
    },
    async record() {
      return { ok: true };
    },
  };
  const rc = createRunContext({ createSession: async () => createTextSession(), progress, journal });
  const result = await runAgent(rc, "hello", { label: "invalid-cache", resume: "read-only", resumeInputs: [] });
  assert.equal(result, "done");
  assert.equal(rc.diagnostics.snapshot().warnings.replay_invalidated, 1);
  assert.ok(progress.events.includes("log:invalid-cache: cached result invalidated (cached text result is not a string)"));
});

test("null cached structured values are treated as misses", async () => {
  const progress = createProgress();
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      return { hit: true, value: null };
    },
    async record() {
      return { ok: true };
    },
  };
  const result = await runAgent(
    createRunContext({
      createSession: async (options) => {
        const created = createTextSession();
        return {
          session: {
            ...created.session,
            async prompt() {
              await executeTestFinalAnswer(options, { ok: true });
            },
          },
        };
      },
      progress,
      journal,
    }),
    "hello",
    { label: "null-cache", resume: "read-only", resumeInputs: [], schema: Type.Object({ ok: Type.Boolean() }) },
  );
  assert.deepEqual(result, { ok: true });
  assert.ok(progress.events.includes(
    "log:null-cache: cached result invalidated (cached structured result does not match the current schema)",
  ));
});

test("runAgent returns live results when journal append fails", async () => {
  const progress = createProgress();
  const journal: WorkflowJournal = {
    has: () => true,
    lookup(): JournalLookup {
      return { hit: false };
    },
    async record() {
      return { ok: false, error: "read-only filesystem" };
    },
  };

  const rc = createRunContext({ createSession: async () => createTextSession(), progress, journal });
  const result = await runAgent(rc, "hello", {
    label: "live",
    resume: "read-only",
    resumeInputs: [],
  });

  assert.equal(result, "done");
  assert.equal(rc.diagnostics.snapshot().warnings.journal_write_failed, 1);
  assert.equal(rc.diagnostics.snapshot().counts.unjournaledCalls, 1);
  assert.ok(progress.events.includes("log:live: workflow journal write failed (read-only filesystem); future resume may be incomplete"));
});
