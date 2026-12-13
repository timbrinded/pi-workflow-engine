import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  ModelRegistry,
  ModelRuntime,
  SettingsManager,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WorkflowAgentLimiter } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import { defaultAgentRetryScheduler } from "../.pi/extensions/pi-workflow-engine/src/agent-retry.ts";
import {
  CODEMODE_TOOL,
  FINAL_TOOL,
  openAgentSession,
  raiseSubagentTurnRetries,
  SUBAGENT_TURN_RETRIES,
} from "../.pi/extensions/pi-workflow-engine/src/agent-session.ts";
import type { RunContext } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { synchronizeWorkflowModelRuntime } from "../.pi/extensions/pi-workflow-engine/src/agent-session-providers.ts";
import { createBudget } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { createMemoryBackedJournal } from "../.pi/extensions/pi-workflow-engine/src/journal.ts";
import { hostWorkflowModelProfiles } from "../.pi/extensions/pi-workflow-engine/src/model-profiles.ts";
import {
  DEFAULT_WORKFLOW_AGENT_RETRIES,
  DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS,
  DEFAULT_WORKFLOW_MAX_AGENTS,
} from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import { PerfRecorder } from "../.pi/extensions/pi-workflow-engine/src/perf.ts";
import { RunDiagnostics } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import { createWorkflowUsageRecorder } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import { WorktreeRegistry } from "../.pi/extensions/pi-workflow-engine/src/worktree.ts";
import { createProgress } from "./agent-runner-fixtures.ts";

test("provider synchronization preserves isolated-cwd providers but removes shared-cwd stale providers", async () => {
  const hostRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
  });
  const childRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
  });
  const targetOnlyProvider: ProviderConfig = {
    baseUrl: "https://target-only.invalid",
    apiKey: "target-only-key",
    api: "anthropic-messages",
    models: [],
  };
  childRuntime.registerProvider("target-only", targetOnlyProvider);
  const hostRegistry = new ModelRegistry(hostRuntime);

  await synchronizeWorkflowModelRuntime({
    host: hostRegistry,
    child: childRuntime,
    selectedModel: undefined,
    removeChildOnlyProviders: false,
  });
  assert.ok(childRuntime.getRegisteredProviderConfig("target-only"));

  await synchronizeWorkflowModelRuntime({
    host: hostRegistry,
    child: childRuntime,
    selectedModel: undefined,
    removeChildOnlyProviders: true,
  });
  assert.equal(childRuntime.getRegisteredProviderConfig("target-only"), undefined);
});

test("provider synchronization mirrors providers registered as objects on pi 1.x", async () => {
  const native = { id: "faux", api: {} };
  const mirrored: unknown[] = [];
  const hostRegistry = Object.assign(new ModelRegistry(await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false })), {
    getRegisteredProviderIds: () => ["faux"],
    getRegisteredNativeProvider: (id: string) => (id === "faux" ? native : undefined),
  });
  const childRuntime = Object.assign(await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false }), {
    registerNativeProvider: (provider: unknown) => mirrored.push(provider),
  });

  await synchronizeWorkflowModelRuntime({ host: hostRegistry, child: childRuntime, selectedModel: undefined, removeChildOnlyProviders: true });

  assert.deepEqual(mirrored, [native]);
});

test("a subagent's turn retries rise in its own settings only, never lowered and never turned back on", () => {
  const raised = (retry: { enabled?: boolean; maxRetries?: number }) => {
    const settings = SettingsManager.inMemory({ retry });
    raiseSubagentTurnRetries(settings);
    return { effective: settings.getRetrySettings().maxRetries, enabled: settings.getRetryEnabled(), global: settings.getGlobalSettings().retry };
  };

  assert.deepEqual(raised({ maxRetries: 3 }), { effective: SUBAGENT_TURN_RETRIES, enabled: true, global: { maxRetries: 3 } });
  assert.deepEqual(raised({ maxRetries: 9 }), { effective: 9, enabled: true, global: { maxRetries: 9 } });
  assert.deepEqual(raised({ enabled: false, maxRetries: 3 }), { effective: 3, enabled: false, global: { enabled: false, maxRetries: 3 } });
  assert.deepEqual(raised({ maxRetries: 0 }), { effective: 0, enabled: true, global: { maxRetries: 0 } });
});

test("production session services load skills, tools, host runtime providers, and the user's prompt addendum, and raise user retry settings in memory without writing them", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-workflow-session-services-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const userSettingsPath = join(agentDir, "settings.json");
  const userRetry = { enabled: true, maxRetries: 5 };
  const skillDir = join(cwd, ".pi", "skills", "runtime-fixture");
  const skillPath = join(skillDir, "SKILL.md");
  const extensionDir = join(cwd, ".pi", "extensions");
  const extensionPath = join(extensionDir, "provider-fixture.js");
  const modelDefinition: NonNullable<ProviderConfig["models"]>[number] = {
    id: "runtime-only-model",
    name: "Runtime-only model",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  };
  const startupProvider: ProviderConfig = {
    baseUrl: "https://startup.invalid",
    apiKey: "startup-key",
    api: "anthropic-messages",
    headers: { "x-startup": "present" },
    models: [modelDefinition],
  };
  const currentProvider: ProviderConfig = {
    baseUrl: "https://runtime-only.invalid",
    api: "anthropic-messages",
    models: [modelDefinition],
  };
  const removedProvider: ProviderConfig = {
    baseUrl: "https://removed.invalid",
    apiKey: "removed-key",
    api: "anthropic-messages",
    models: [{ ...modelDefinition, id: "removed-model", name: "Removed model" }],
  };
  const storedProvider: ProviderConfig = {
    baseUrl: "https://stored-only.invalid",
    api: "anthropic-messages",
    models: [{ ...modelDefinition, id: "stored-only-model", name: "Stored-only model" }],
  };
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousOffline = process.env.PI_OFFLINE;
  const sessions: Array<Awaited<ReturnType<typeof openAgentSession>>["session"]> = [];

  try {
    await mkdir(skillDir, { recursive: true });
    await mkdir(extensionDir, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(userSettingsPath, JSON.stringify({ retry: userRetry }), "utf8");
    await writeFile(join(agentDir, "APPEND_SYSTEM.md"), "User addendum fixture.\n", "utf8");
    await writeFile(
      skillPath,
      "---\nname: runtime-fixture\ndescription: Verifies production session service wiring.\n---\n\n# Runtime fixture\n",
      "utf8",
    );
    await writeFile(
      extensionPath,
      `export default function (pi) {
  pi.registerProvider("runtime-only", ${JSON.stringify(startupProvider)});
  pi.registerProvider("removed-provider", ${JSON.stringify(removedProvider)});
}
`,
      "utf8",
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_OFFLINE = "1";

    const credentials = new InMemoryCredentialStore();
    await credentials.modify("stored-only", async () => ({ type: "api_key", key: "stored-only-key" }));
    await credentials.modify("openai-codex", async () => ({
      type: "oauth",
      refresh: "oauth-refresh",
      access: "oauth-access",
      expires: Date.now() + 60 * 60 * 1000,
    }));
    const hostRuntime = await ModelRuntime.create({
      credentials,
      modelsPath: null,
      allowModelNetwork: false,
    });
    hostRuntime.registerProvider("runtime-only", startupProvider);
    hostRuntime.unregisterProvider("runtime-only");
    hostRuntime.registerProvider("runtime-only", currentProvider);
    await hostRuntime.setRuntimeApiKey("runtime-only", "runtime-only-key");
    hostRuntime.registerProvider("removed-provider", removedProvider);
    hostRuntime.unregisterProvider("removed-provider");
    hostRuntime.registerProvider("stored-only", storedProvider);
    const hostRegistry = new ModelRegistry(hostRuntime);
    assert.equal(hostRegistry.getProviderAuthStatus("runtime-only").source, "runtime");
    assert.equal(hostRegistry.getProviderAuthStatus("stored-only").source, "stored");
    const model = hostRegistry.find("runtime-only", "runtime-only-model");
    const storedModel = hostRegistry.find("stored-only", "stored-only-model");
    // Any catalog model of the OAuth provider works; pinning one id breaks when pi retires it.
    const oauthModel = hostRegistry.getAll().find((candidate) => candidate.provider === "openai-codex");
    assert.ok(model);
    assert.ok(storedModel);
    assert.ok(oauthModel);
    assert.equal(hostRegistry.isUsingOAuth(oauthModel), true);
    const usage = createWorkflowUsageRecorder();
    const progress = createProgress();
    const semaphore = new Semaphore(1);
    const rc: RunContext = {
      cwd,
      hostModel: model,
      modelRegistry: hostRegistry,
      semaphore,
      agentLimiter: new WorkflowAgentLimiter(DEFAULT_WORKFLOW_MAX_AGENTS),
      agentTimeoutMs: DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS,
      agentRetries: DEFAULT_WORKFLOW_AGENT_RETRIES,
      retryScheduler: defaultAgentRetryScheduler,
      modelProfiles: hostWorkflowModelProfiles(model),
      progress,
      signal: undefined,
      perf: new PerfRecorder(),
      usage,
      budget: createBudget(null, usage),
      journal: createMemoryBackedJournal(),
      worktrees: new WorktreeRegistry(cwd),
      diagnostics: new RunDiagnostics({ semaphore }),
    };

    const openSession = (selectedModel: typeof model, label: string) =>
      openAgentSession({
        rc,
        prompt: "Use the runtime-fixture skill.",
        opts: {
          label,
          skills: ["runtime-fixture"],
          tools: ["read"],
          schema: Type.Object({ ok: Type.Boolean() }),
        },
        cwd,
        model: selectedModel,
        label,
      });
    const handle = await openSession(model, "session-services");
    const session = handle.session;
    sessions.push(session);

    assert.deepEqual(handle.selectedSkills.map((skill) => skill.name), ["runtime-fixture"]);
    assert.equal(handle.selectedSkills[0]?.filePath, skillPath);
    assert.match(session.systemPrompt, /runtime-fixture/);
    // The return-value framing follows the user's APPEND_SYSTEM.md instead of replacing its discovery.
    assert.match(session.systemPrompt, /User addendum fixture\.\s+Your final_answer arguments are returned to the workflow program/);
    assert.equal(session.model, model);
    assert.ok(session.getActiveToolNames().includes("read"));
    assert.ok(session.getActiveToolNames().includes(FINAL_TOOL));
    assert.ok(session.getToolDefinition("read"));
    assert.deepEqual(session.getToolDefinition(FINAL_TOOL)?.constrainedSampling, { type: "json_schema", strict: "prefer" });
    // SDK sessions load no built-ins: codemode exists only for agents that allowlist it.
    assert.equal(session.getAllTools().some((tool) => tool.name === CODEMODE_TOOL), false);
    const scripted = await openAgentSession({
      rc,
      prompt: "Batch the reads.",
      opts: { label: "codemode-session", tools: ["read", CODEMODE_TOOL], schema: Type.Object({ ok: Type.Boolean() }) },
      cwd,
      model,
      label: "codemode-session",
    });
    sessions.push(scripted.session);
    assert.deepEqual([...scripted.session.getActiveToolNames()].sort(), [CODEMODE_TOOL, FINAL_TOOL, "read"]);
    // The agent answers itself; a script cannot call final_answer on its behalf.
    assert.equal(scripted.session.getAllTools().find((tool) => tool.name === FINAL_TOOL)?.exposure, "model-only");
    // The installed Pi queues workers internally. Both kinds of sessions keep parallel tool execution.
    assert.ok("agent" in scripted.session);
    assert.ok(scripted.session.agent instanceof Agent);
    assert.equal(scripted.session.agent.toolExecution, "parallel");
    assert.ok("agent" in session);
    assert.ok(session.agent instanceof Agent);
    assert.equal(session.agent.toolExecution, "parallel");
    const text = await openAgentSession({ rc, prompt: "Summarise.", opts: { label: "text-session", tools: ["read"] }, cwd, model, label: "text-session" });
    sessions.push(text.session);
    assert.match(text.session.systemPrompt, /User addendum fixture\.\s+Your final message is returned verbatim to the workflow program/);
    assert.ok("modelRuntime" in session);
    assert.ok(session.modelRuntime instanceof ModelRuntime);
    const childProvider = session.modelRuntime.getRegisteredProviderConfig("runtime-only");
    assert.equal(childProvider?.baseUrl, currentProvider.baseUrl);
    assert.equal(childProvider?.apiKey, undefined);
    assert.equal(childProvider?.headers, undefined);
    assert.equal(session.modelRuntime.getRegisteredProviderConfig("removed-provider"), undefined);
    assert.equal(session.modelRuntime.getProviderAuthStatus("runtime-only").source, "runtime");
    assert.equal((await session.modelRuntime.getAuth(model))?.auth.apiKey, "runtime-only-key");
    // Subagents retry turns more often than the user's settings say, in their own settings manager only: the
    // user's file and the manager's global layer keep the user's count.
    assert.ok("settingsManager" in session);
    assert.ok(session.settingsManager instanceof SettingsManager);
    assert.deepEqual(
      { enabled: session.settingsManager.getRetryEnabled(), maxRetries: session.settingsManager.getRetrySettings().maxRetries },
      { enabled: true, maxRetries: SUBAGENT_TURN_RETRIES },
    );
    assert.deepEqual(session.settingsManager.getGlobalSettings().retry, userRetry);
    await session.settingsManager.flush();
    assert.deepEqual(JSON.parse(await readFile(userSettingsPath, "utf8")).retry, userRetry);

    const storedHandle = await openSession(storedModel, "stored-session-services");
    const storedSession = storedHandle.session;
    sessions.push(storedSession);
    assert.ok("modelRuntime" in storedSession);
    assert.ok(storedSession.modelRuntime instanceof ModelRuntime);
    assert.equal(storedSession.modelRuntime.getProviderAuthStatus("stored-only").source, "runtime");
    assert.equal((await storedSession.modelRuntime.getAuth(storedModel))?.auth.apiKey, "stored-only-key");

    await assert.rejects(
      () => openSession(oauthModel, "oauth-session-services"),
      /cannot inherit OAuth credentials for "openai-codex" from a host-only credential store/,
    );

    const retryDisabledWarnings = () => progress.events.filter((event) => event.startsWith("log:pi auto-retry is disabled"));
    assert.deepEqual(retryDisabledWarnings(), []);
    await writeFile(userSettingsPath, JSON.stringify({ retry: { enabled: false } }), "utf8");
    const disabled = (await openSession(model, "retry-disabled-1")).session;
    sessions.push(disabled);
    sessions.push((await openSession(model, "retry-disabled-2")).session);
    assert.equal(retryDisabledWarnings().length, 1);
    // Retry the user turned off stays off.
    assert.ok("settingsManager" in disabled);
    assert.ok(disabled.settingsManager instanceof SettingsManager);
    assert.equal(disabled.settingsManager.getRetryEnabled(), false);
    assert.equal(disabled.settingsManager.getRetrySettings().maxRetries, 3);
  } finally {
    for (const session of sessions) session.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
    await rm(root, { recursive: true, force: true });
  }
});
