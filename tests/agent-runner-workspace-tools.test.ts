import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { Type } from "typebox";
import type { ExtensionToolContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { WorkflowHostToolUnavailableError, type HostToolBridge } from "../.pi/extensions/pi-workflow-engine/src/host-tools.ts";
import { isRecord } from "../.pi/extensions/pi-workflow-engine/src/guards.ts";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import {
  WorkflowBudgetExceededError,
  type WorkflowBudget,
} from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { isVerifiedJournalIdentity, type WorkflowJournal } from "../.pi/extensions/pi-workflow-engine/src/journal.ts";
import { WorktreeRegistry } from "../.pi/extensions/pi-workflow-engine/src/worktree.ts";
import { resumeContextMismatchReason, type AgentResumeContext } from "../.pi/extensions/pi-workflow-engine/src/resume-context.ts";
import {
  matchesAgentToolHint,
  WorkflowToolHintUnavailableError,
} from "../.pi/extensions/pi-workflow-engine/src/tool-capabilities.ts";
import {
  assistantTextMessage,
  commandNames,
  createAgentRunnerSession,
  createFakeWorktreeRegistry,
  createProgress,
  createRunContext,
  createTextSession,
  createToolInfo,
  executeTestFinalAnswer,
  runAgent,
} from "./agent-runner-fixtures.ts";
import { createGitRepo, gitCommit, runGit } from "./resume-fixtures.ts";

test("runAgent with worktree isolation creates an isolated cwd and returns a patch wrapper", async () => {
  const repoCwd = "/repo";
  const { registry, calls } = createFakeWorktreeRegistry({ repoCwd, patch: "diff --git a/file b/file\n", changed: true });
  let observedCwd = "";
  const createSession: CreateAgentSession = async (options) => {
    observedCwd = options.cwd ?? "";
    return createTextSession();
  };

  const result = await runAgent(createRunContext({ createSession, cwd: repoCwd, worktrees: registry }), "hello", {
    label: "isolated",
    isolation: "worktree",
  });

  assert.deepEqual(result, { baselineOid: "a".repeat(40), result: "done", patch: "diff --git a/file b/file\n", changed: true });
  assert.notEqual(observedCwd, repoCwd);
  assert.ok(observedCwd.startsWith(join(tmpdir(), "pi-workflow-")));
  assert.deepEqual(commandNames(calls), [
    "rev-parse --is-inside-work-tree",
    "worktree add",
    "rev-parse --verify",
    "worktree remove",
  ]);
  assert.equal(registry.size, 0);
});

test("isolated agents that mutate the main repository are not recorded", async () => {
  const repoCwd = await createGitRepo();
  const { registry } = createFakeWorktreeRegistry({ repoCwd });
  let records = 0;
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      return { hit: false };
    },
    async record() {
      records += 1;
      return { ok: true };
    },
  };
  const createSession: CreateAgentSession = async () => {
    const created = createTextSession();
    return {
      session: {
        ...created.session,
        async prompt() {
          await writeFile(join(repoCwd, "escaped-worktree.txt"), "changed\n", "utf8");
        },
      },
    };
  };

  try {
    const result = await runAgent(
      createRunContext({ createSession, cwd: repoCwd, worktrees: registry, journal }),
      "hello",
      { isolation: "worktree" },
    );
    assert.deepEqual(result, { baselineOid: "a".repeat(40), result: "done", patch: "", changed: false });
    assert.equal(records, 0);
  } finally {
    await rm(repoCwd, { recursive: true, force: true });
  }
});

test("resume off disables journal reads and writes for isolated agents", async () => {
  const repoCwd = "/repo";
  const { registry } = createFakeWorktreeRegistry({ repoCwd });
  let journalCalls = 0;
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      journalCalls += 1;
      return { hit: true, value: { result: "stale", patch: "", changed: false } };
    },
    async record() {
      journalCalls += 1;
      return { ok: true };
    },
  };
  const result = await runAgent(
    createRunContext({ createSession: async () => createTextSession(), cwd: repoCwd, worktrees: registry, journal }),
    "hello",
    { label: "isolated-off", isolation: "worktree", resume: "off" },
  );
  assert.deepEqual(result, { baselineOid: "a".repeat(40), result: "done", patch: "", changed: false });
  assert.equal(journalCalls, 0);
});

test("runAgent removes an isolated worktree when the agent fails", async () => {
  const repoCwd = "/repo";
  const { registry, calls } = createFakeWorktreeRegistry({ repoCwd });
  const createSession: CreateAgentSession = async () => ({
    session: createAgentRunnerSession({
      messages: [],
      async prompt() {
        throw new Error("agent failed");
      },
      subscribe() {
        return () => {};
      },
      dispose() {},
      async abort() {},
    }),
  });

  await assert.rejects(
    () => runAgent(createRunContext({ createSession, cwd: repoCwd, worktrees: registry }), "hello", { label: "isolated", isolation: "worktree" }),
    /agent failed/,
  );

  assert.deepEqual(commandNames(calls), [
    "rev-parse --is-inside-work-tree",
    "worktree add",
    "rev-parse --verify",
    "worktree remove",
  ]);
  assert.equal(registry.size, 0);
});

test("runAgent reports isolated worktree cleanup failures without masking success", async () => {
  const repoCwd = "/repo";
  const progress = createProgress();
  const { registry } = createFakeWorktreeRegistry({
    repoCwd,
    patch: "diff --git a/file b/file\n",
    changed: true,
    removeResult: { ok: false, stdout: "", stderr: "", error: "busy" },
  });

  const result = await runAgent(createRunContext({ createSession: async () => createTextSession(), cwd: repoCwd, worktrees: registry, progress }), "hello", {
    label: "isolated",
    isolation: "worktree",
  });

  assert.deepEqual(result, { baselineOid: "a".repeat(40), result: "done", patch: "diff --git a/file b/file\n", changed: true });
  assert.ok(progress.events.includes("log:isolated: failed to remove isolated worktree (busy)"));
  assert.equal(registry.size, 1);
});

test("runAgent rejects worktree isolation outside a git work tree", async () => {
  const repoCwd = "/repo";
  const { registry, calls } = createFakeWorktreeRegistry({ repoCwd, insideGit: false });
  let createSessionCalls = 0;
  const createSession: CreateAgentSession = async () => {
    createSessionCalls += 1;
    return createTextSession();
  };

  await assert.rejects(
    () => runAgent(createRunContext({ createSession, cwd: repoCwd, worktrees: registry }), "hello", { label: "isolated", isolation: "worktree" }),
    /not inside a git work tree/,
  );

  assert.equal(createSessionCalls, 0);
  assert.deepEqual(commandNames(calls), ["rev-parse --is-inside-work-tree"]);
});

test("runAgent leaves the non-isolated cwd unchanged and does not touch worktrees", async () => {
  const repoCwd = "/repo";
  const { registry, calls } = createFakeWorktreeRegistry({ repoCwd });
  let observedCwd = "";
  const createSession: CreateAgentSession = async (options) => {
    observedCwd = options.cwd ?? "";
    return createTextSession();
  };

  const result = await runAgent(createRunContext({ createSession, cwd: repoCwd, worktrees: registry }), "hello", { label: "plain" });

  assert.equal(result, "done");
  assert.equal(observedCwd, repoCwd);
  assert.deepEqual(calls, []);
});

test("runAgent prepares isolated tool and workspace identity before a cached hit", async () => {
  const repoCwd = await createGitRepo();
  const registry = new WorktreeRegistry(repoCwd);
  const opts = { label: "cached-isolated", isolation: "worktree" as const };
  const cached = { result: "cached", patch: "", changed: false };
  const journal: WorkflowJournal = {
    has: () => true,
    lookup() {
      return { hit: true, value: cached };
    },
    async record() {
      return { ok: true };
    },
  };
  let createSessionCalls = 0;
  const createSession: CreateAgentSession = async () => {
    createSessionCalls += 1;
    return createTextSession();
  };

  try {
    const result = await runAgent(createRunContext({ createSession, cwd: repoCwd, worktrees: registry, journal }), "hello", opts);
    assert.deepEqual(result, cached);
    assert.equal(createSessionCalls, 1);
    assert.equal(registry.size, 0);
  } finally {
    await rm(repoCwd, { recursive: true, force: true });
  }
});

test("isolated replay binds to prepared contents and same-tree commit identity", async () => {
  const repoCwd = await mkdtemp(join(tmpdir(), "pi-workflow-unborn-replay-"));
  runGit(repoCwd, ["init"]);
  await writeFile(join(repoCwd, "source.txt"), "first\n", "utf8");
  const registry = new WorktreeRegistry(repoCwd);
  let stored: { readonly key: string; readonly result: unknown; readonly identity: AgentResumeContext } | undefined;
  const journal: WorkflowJournal = {
    has: () => true,
    lookup(key, identity) {
      if (!stored || stored.key !== key || !isVerifiedJournalIdentity(identity)) return { hit: false };
      const mismatch = resumeContextMismatchReason(stored.identity, identity);
      return mismatch ? { hit: false, reason: mismatch } : { hit: true, value: stored.result };
    },
    async record(key, result, identity) {
      assert.ok(isVerifiedJournalIdentity(identity), "an isolated call journals a verified entry");
      stored = { key, result, identity };
      return { ok: true };
    },
  };
  let promptCalls = 0;
  const createSession: CreateAgentSession = async () => {
    const created = createTextSession();
    return {
      session: {
        ...created.session,
        async prompt() {
          promptCalls += 1;
        },
      },
    };
  };
  const run = async () => await runAgent(
    createRunContext({ createSession, cwd: repoCwd, worktrees: registry, journal }),
    "inspect source",
    { isolation: "worktree" },
  );

  try {
    await run();
    assert.equal(promptCalls, 1);
    const unbornIdentity = stored?.identity.repository;
    assert.equal(unbornIdentity?.state, "isolated");

    await run();
    assert.equal(promptCalls, 1);

    await writeFile(join(repoCwd, "source.txt"), "second\n", "utf8");
    await run();
    assert.equal(promptCalls, 2);

    runGit(repoCwd, ["add", "source.txt"]);
    gitCommit(repoCwd, "first committed baseline");
    await run();
    assert.equal(promptCalls, 3);
    const firstCommitIdentity = stored?.identity.repository;
    assert.equal(firstCommitIdentity?.state, "isolated");

    gitCommit(repoCwd, "same tree, different history", ["--allow-empty"]);
    await run();
    assert.equal(promptCalls, 4);
    const secondCommitIdentity = stored?.identity.repository;
    assert.equal(secondCommitIdentity?.state, "isolated");
    if (firstCommitIdentity?.state !== "isolated" || secondCommitIdentity?.state !== "isolated") {
      assert.fail("expected isolated commit identities");
    }
    assert.equal(secondCommitIdentity.workingTreeFingerprint, firstCommitIdentity.workingTreeFingerprint);
    assert.notEqual(secondCommitIdentity.head, firstCommitIdentity.head);
  } finally {
    await registry.removeAll();
    await rm(repoCwd, { recursive: true, force: true });
  }
});

test("runAgent re-checks budget after waiting for a concurrency slot", async () => {
  let spent = 0;
  const budget: WorkflowBudget = {
    total: 100,
    spent: () => spent,
    remaining: () => Math.max(0, 100 - spent),
    reserve: () => 0,
    reserved: () => 0,
  };
  const progress = createProgress();
  let createSessionCalls = 0;
  let releaseFirstPrompt!: () => void;
  const firstPromptCanFinish = new Promise<void>((resolve) => {
    releaseFirstPrompt = resolve;
  });
  let markFirstPromptEntered!: () => void;
  const firstPromptEntered = new Promise<void>((resolve) => {
    markFirstPromptEntered = resolve;
  });
  const createSession: CreateAgentSession = async () => {
    createSessionCalls += 1;
    return {
      session: createAgentRunnerSession({
        messages: [assistantTextMessage("done")],
        async prompt() {
          markFirstPromptEntered();
          await firstPromptCanFinish;
        },
        getLastAssistantText: () => "done",
        subscribe() {
          return () => {};
        },
        dispose() {},
        async abort() {},
      }),
    };
  };
  const rc = createRunContext({ createSession, budget, progress });

  const first = runAgent(rc, "first", { label: "first" });
  await firstPromptEntered;
  const second = runAgent(rc, "second", { label: "second" });
  const secondRejected = assert.rejects(second, WorkflowBudgetExceededError);
  await Promise.resolve();
  assert.ok(progress.events.includes("queued:second"));

  spent = 100;
  releaseFirstPrompt();

  assert.equal(await first, "done");
  await secondRejected;
  assert.equal(createSessionCalls, 1);
  assert.ok(progress.events.some((event) => event.includes("failed:second:WorkflowBudgetExceededError")));
  assert.ok(!progress.events.includes("start:second"));
  assert.ok(!progress.events.includes("done:second"));
});

test("runAgent dynamically enables installed search-like tools", async () => {
  let observedTools: readonly string[] | undefined;
  let observedNoTools: "all" | "builtin" | undefined;
  let activatedTools: readonly string[] = [];
  const createSession: CreateAgentSession = async (options) => {
    observedTools = options.tools;
    observedNoTools = options.noTools;
    return {
      session: createAgentRunnerSession({
        messages: [assistantTextMessage("done")],
        async prompt() {
          await executeTestFinalAnswer(options, { ok: true });
        },
        subscribe() {
          return () => {};
        },
        dispose() {},
        async abort() {},
        getAllTools() {
          return ["read", "bash", "grep", "find", "ls", "ffgrep", "mgrep", "ast-grep", "search_replace"]
            .map((name) => createToolInfo(name))
            .concat(createToolInfo("workflow", "Run a workflow"), createToolInfo("web_search", "Search the web and return page URLs"));
        },
        setActiveToolsByName(toolNames) {
          activatedTools = toolNames;
        },
      }),
    };
  };

  const result = await runAgent(createRunContext({ createSession }), "hello", {
    label: "dynamic-tools",
    tools: ["read", "bash", "grep", "find", "ls"],
    toolHints: ["search"],
    schema: Type.Object({ ok: Type.Boolean() }),
  });

  assert.deepEqual(result, { ok: true });
  assert.equal(observedTools, undefined);
  assert.equal(observedNoTools, "builtin");
  assert.deepEqual(activatedTools, ["read", "bash", "grep", "find", "ls", "final_answer", "ffgrep", "mgrep", "ast-grep"]);
});

test("subagents cannot start nested workflows unless their allowlist names the workflow tool", async () => {
  const activations: Array<readonly string[]> = [];
  const createSession: CreateAgentSession = async () => ({
    session: createAgentRunnerSession({
      messages: [assistantTextMessage("done")],
      async prompt() {},
      subscribe() {
        return () => {};
      },
      dispose() {},
      async abort() {},
      getActiveToolNames() {
        return ["read", "bash", "workflow", "ast-grep"];
      },
      setActiveToolsByName(toolNames) {
        activations.push(toolNames);
      },
    }),
  });

  await runAgent(createRunContext({ createSession }), "hello", { label: "default-tools" });
  assert.deepEqual(activations, [["read", "bash", "ast-grep"]]);

  activations.length = 0;
  await runAgent(createRunContext({ createSession }), "hello", { label: "nested-allowed", tools: ["read", "workflow"] });
  assert.ok(activations.every((tools) => tools.includes("workflow")));
});

test("subagents do not get the host's workflow_runs tool unless their allowlist names it", async () => {
  const activations: Array<readonly string[]> = [];
  const createSession: CreateAgentSession = async () => ({
    session: createAgentRunnerSession({
      messages: [assistantTextMessage("done")],
      async prompt() {},
      subscribe() {
        return () => {};
      },
      dispose() {},
      async abort() {},
      getActiveToolNames() {
        return ["read", "workflow", "workflow_runs"];
      },
      setActiveToolsByName(toolNames) {
        activations.push(toolNames);
      },
    }),
  });

  await runAgent(createRunContext({ createSession }), "hello", { label: "default-tools" });
  assert.deepEqual(activations, [["read"]]);

  activations.length = 0;
  await runAgent(createRunContext({ createSession }), "hello", { label: "runs-allowed", tools: ["read", "workflow_runs"] });
  assert.deepEqual(activations.at(-1), ["read", "workflow_runs"]);
});

test("external-search tool hints select web capabilities but exclude local and mutating search tools", async () => {
  const cases = [
    ["web_search", "Search the internet and return webpage URLs", true],
    ["web", "Tool for accessing the internet", true],
    ["parallel-web-extract", "Extract a URL", true],
    ["search_query", "Search the internet and return results", true],
    ["grep", "Search local files", false],
    ["fffind", "Find files in the workspace and report their URLs", false],
    ["slack_search", "Search messages and files in Slack", false],
    ["search_replace", "Search and replace text on a website", false],
    ["searchReplace", "Search and replace text on a website", false],
  ] as const;
  for (const [name, description, expected] of cases) {
    assert.equal(
      matchesAgentToolHint(createToolInfo(name, description), "external-search"),
      expected,
      name,
    );
  }
  assert.equal(
    matchesAgentToolHint(
      createToolInfo(
        "web_search",
        "Search the internet and return webpage URLs",
        {
          path: "<builtin:web_search>",
          source: "builtin",
          scope: "temporary",
          origin: "top-level",
        },
      ),
      "external-search",
    ),
    false,
  );

  let activatedTools: readonly string[] = [];
  const createSession: CreateAgentSession = async (options) => ({
    session: createAgentRunnerSession({
      messages: [assistantTextMessage("")],
      async prompt() {
        await executeTestFinalAnswer(options, { ok: true });
      },
      subscribe() {
        return () => {};
      },
      dispose() {},
      async abort() {},
      getAllTools() {
        return [
          createToolInfo("read", "Read local files"),
          createToolInfo("grep", "Search local files"),
          createToolInfo("web_search", "Search the internet and return webpage URLs"),
          createToolInfo("url_fetch", "Fetch and extract an HTTP webpage"),
          createToolInfo("search_replace", "Search and replace text on a website"),
        ];
      },
      setActiveToolsByName(toolNames) {
        activatedTools = toolNames;
      },
    }),
  });

  const result = await runAgent(createRunContext({ createSession }), "research", {
    tools: [],
    toolHints: ["external-search"],
    requireToolHints: true,
    schema: Type.Object({ ok: Type.Boolean() }),
  });

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(activatedTools, ["final_answer", "web_search", "url_fetch"]);
});

test("required tool hints fail before prompting when no installed capability matches", async () => {
  let prompted = false;
  let disposed = false;
  const createSession: CreateAgentSession = async () => ({
    session: createAgentRunnerSession({
      messages: [],
      async prompt() {
        prompted = true;
      },
      subscribe() {
        return () => {};
      },
      dispose() {
        disposed = true;
      },
      async abort() {},
      getAllTools() {
        return [createToolInfo("grep", "Search local files")];
      },
      setActiveToolsByName() {},
    }),
  });

  await assert.rejects(
    () => runAgent(createRunContext({ createSession }), "research", {
      tools: [],
      toolHints: ["external-search"],
      requireToolHints: true,
    }),
    (error: unknown) =>
      error instanceof WorkflowToolHintUnavailableError &&
      /external-search \(MCP tools reach subagents only in runs started by the workflow tool\)/.test(error.message),
  );
  assert.equal(prompted, false);
  assert.equal(disposed, true);
});

type ToolDefinitionLike = NonNullable<Parameters<CreateAgentSession>[0]["customTools"]>[number];
// Proxies never read their context: they forward to the host bridge.
const HOST_TOOL_TEST_CTX = {} as ExtensionToolContext;

const MCP_SOURCE = { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" } as const;

test("MCP tools match external-search despite their built-in source unless their annotations rule them out", () => {
  const webSearch = createToolInfo("mcp__parallel__web_search", "Search the web and return page URLs", MCP_SOURCE);
  assert.equal(matchesAgentToolHint(webSearch, "external-search"), true);
  assert.equal(matchesAgentToolHint({ ...webSearch, annotations: { readOnlyHint: false } }, "external-search"), false);
  assert.equal(matchesAgentToolHint({ ...webSearch, annotations: { openWorldHint: false } }, "external-search"), false);
  assert.equal(
    matchesAgentToolHint({ ...createToolInfo("web_fetch", "Fetch a web page", { ...MCP_SOURCE, path: "builtin:web_fetch" }) }, "external-search"),
    false,
  );
});

function fakeHostTools(tools: readonly ToolInfo[]): HostToolBridge & { readonly calls: Array<{ name: string; args: unknown }> } {
  const calls: Array<{ name: string; args: unknown }> = [];
  return {
    calls,
    tools: () => tools,
    async execute(name, args) {
      calls.push({ name, args });
      return {
        toolCall: { type: "toolCall", id: `host/${calls.length}`, name, arguments: {} },
        result: { content: [{ type: "text", text: `host ${name}` }], details: undefined },
        isError: name.endsWith("broken"),
      };
    },
  };
}

test("external-search agents reach host MCP research tools through the host bridge, never local or mutating ones", async () => {
  const bridge = fakeHostTools([
    createToolInfo("mcp__parallel__web_search", "Search the web and return page URLs", MCP_SOURCE),
    createToolInfo("mcp__fff__grep", "Search local files with grep", MCP_SOURCE),
    { ...createToolInfo("mcp__linear__search_issues", "Search the web of Linear issues", MCP_SOURCE), annotations: { readOnlyHint: false } },
  ]);
  let customToolNames: string[] = [];
  let activatedTools: readonly string[] = [];
  let proxyResult: unknown;
  const createSession: CreateAgentSession = async (options) => {
    const customTools = options.customTools ?? [];
    customToolNames = customTools.map((tool) => tool.name);
    return {
      session: createAgentRunnerSession({
        messages: [assistantTextMessage("")],
        async prompt() {
          const proxy = customTools.find((tool) => tool.name === "mcp__parallel__web_search");
          proxyResult = await proxy?.execute("call-1", { query: "pi codemode" }, undefined, undefined, HOST_TOOL_TEST_CTX);
          await executeTestFinalAnswer(options, { ok: true });
        },
        subscribe() {
          return () => {};
        },
        dispose() {},
        async abort() {},
        getAllTools() {
          return [createToolInfo("read", "Read local files"), ...customTools.map((tool) => createToolInfo(tool.name, tool.description, { path: `<sdk:${tool.name}>`, source: "sdk", scope: "temporary", origin: "top-level" }))];
        },
        setActiveToolsByName(toolNames) {
          activatedTools = toolNames;
        },
      }),
    };
  };

  const result = await runAgent({ ...createRunContext({ createSession }), hostTools: bridge }, "research", {
    tools: [],
    toolHints: ["external-search"],
    requireToolHints: true,
    schema: Type.Object({ ok: Type.Boolean() }),
  });

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(customToolNames, ["final_answer", "mcp__parallel__web_search"]);
  assert.ok(activatedTools.includes("mcp__parallel__web_search"));
  assert.deepEqual(bridge.calls, [{ name: "mcp__parallel__web_search", args: { query: "pi codemode" } }]);
  assert.deepEqual(proxyResult, { content: [{ type: "text", text: "host mcp__parallel__web_search" }], details: undefined });
});

test("an allowlisted MCP tool is bridged, its host failures stay failures, and an unreachable one fails the agent", async () => {
  const bridge = fakeHostTools([createToolInfo("mcp__linear__broken", "Create a Linear issue", MCP_SOURCE)]);
  let proxy: ToolDefinitionLike | undefined;
  const createSession: CreateAgentSession = async (options) => {
    proxy = options.customTools?.find((tool) => tool.name === "mcp__linear__broken");
    return createTextSession();
  };
  await runAgent({ ...createRunContext({ createSession }), hostTools: bridge }, "file it", { tools: ["read", "mcp__linear__broken"] });
  const failed = await proxy?.execute("call-1", {}, undefined, undefined, HOST_TOOL_TEST_CTX);
  assert.ok(isRecord(failed));
  assert.equal(failed.isError, true);

  // A named tool the run cannot reach fails the agent before any session starts, like requireToolHints.
  let sessions = 0;
  const countingSession: CreateAgentSession = async () => {
    sessions += 1;
    return createTextSession();
  };
  await assert.rejects(
    () => runAgent(createRunContext({ createSession: countingSession }), "file it", { tools: ["read", "mcp__linear__broken"] }),
    (error: unknown) =>
      error instanceof WorkflowHostToolUnavailableError &&
      /MCP tools reach subagents only in runs started by the workflow tool; unavailable: mcp__linear__broken/.test(error.message),
  );
  await assert.rejects(
    () => runAgent({ ...createRunContext({ createSession: countingSession }), hostTools: fakeHostTools([]) }, "file it", { tools: ["read", "read_mcp_resource"] }),
    /Host MCP tools not available: read_mcp_resource/,
  );
  assert.equal(sessions, 0);
});
