import assert from "node:assert/strict";
import { test } from "bun:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { createHostToolBridge, hostToolProxy } from "../.pi/extensions/pi-workflow-engine/src/host-tools.ts";
import { createRunContext, createTextSession, createToolInfo, runAgent, unusedToolContext } from "./agent-runner-fixtures.ts";

const callable = (name: string): AgentTool => ({ name, label: name, description: name, parameters: createToolInfo(name).parameters, execute: async () => ({ content: [], details: undefined }) });

test("the host bridge offers only MCP tools the host can currently call, and forwards calls with the agent's signal", async () => {
  const forwarded: Array<{ name: string; args: unknown; signal: AbortSignal | undefined }> = [];
  const bridge = createHostToolBridge(
    () => [createToolInfo("mcp__docs__search"), createToolInfo("mcp__offline__search"), createToolInfo("bash")],
    {
      tools: [callable("mcp__docs__search"), callable("bash")],
      async executeTool(name, args, options) {
        forwarded.push({ name, args, signal: options?.signal });
        return { toolCall: { type: "toolCall", id: "parent/1", name, arguments: {} }, result: { content: [], details: undefined }, isError: false };
      },
    },
  );

  assert.deepEqual(bridge.tools().map((tool) => tool.name), ["mcp__docs__search"]);
  const signal = new AbortController().signal;
  await bridge.execute("mcp__docs__search", { q: "x" }, signal);
  assert.deepEqual(forwarded, [{ name: "mcp__docs__search", args: { q: "x" }, signal }]);
});

test("codemode receives the host's structured MCP result without private tool details", async () => {
  const tool = { ...createToolInfo("mcp__docs__lookup"), outputSchema: Type.Object({ count: Type.Integer() }) };
  const proxy = hostToolProxy(tool, {
    tools: () => [tool],
    execute: async (name) => ({
      toolCall: { type: "toolCall", id: "parent/1", name, arguments: {} },
      result: { content: [], structuredContent: { count: 2 }, details: { internal: true } },
      isError: false,
    }),
  });
  assert.equal(proxy.outputSchema, tool.outputSchema);
  const result = await proxy.execute("lookup", {}, undefined, undefined, unusedToolContext);
  assert.deepEqual(result, { content: [], structuredContent: { count: 2 }, details: undefined });
});

test("a slow namespace holds no agent slot and the bridge reads the newly callable tools", async () => {
  const docs = Promise.withResolvers<void>();
  const unrelated = Promise.withResolvers<void>();
  const name = "mcp__docs__lookup";
  const registered: AgentTool[] = [];
  const hostTools = createHostToolBridge(
    () => registered.map((tool) => createToolInfo(tool.name)),
    { tools: registered, executeTool: async () => { throw new Error("unexpected tool execution"); } },
    () => [
      { namespace: { name: "mcp__docs" }, ready: docs.promise },
      { namespace: { name: "mcp__docs_archive" }, ready: unrelated.promise },
    ],
  );
  const sessions: string[][] = [];
  const rc = {
    ...createRunContext({
      createSession: async ({ customTools }) => {
        sessions.push((customTools ?? []).map((tool) => tool.name));
        return createTextSession();
      },
    }),
    hostTools,
  };
  const lookup = runAgent(rc, "lookup", { tools: [name] });
  try {
    assert.equal(await runAgent(rc, "local", { tools: ["read"] }), "done");
    assert.deepEqual(sessions, [[]]);
    registered.push(callable(name));
    docs.resolve();
    assert.equal(await lookup, "done");
    assert.deepEqual(sessions, [[], [name]]);
  } finally {
    docs.resolve();
    unrelated.resolve();
  }
});

test("MCP discovery respects cancellation and a failed server never authorizes a missing tool", async () => {
  const server = Promise.withResolvers<void>();
  const hostTools = createHostToolBridge(
    () => [],
    { tools: [], executeTool: async () => { throw new Error("unexpected tool execution"); } },
    () => [{ namespace: { name: "mcp__docs" }, ready: server.promise }],
  );
  const controller = new AbortController();
  const rc = createRunContext({ createSession: async () => { throw new Error("must not prompt"); } });
  const cancelled = runAgent({ ...rc, hostTools, signal: controller.signal }, "web", { toolHints: ["external-search"] });
  controller.abort(new Error("stop discovery"));
  await assert.rejects(cancelled, /stop discovery/);
  const missing = runAgent({ ...rc, hostTools }, "lookup", { tools: ["mcp__docs__lookup"] });
  server.reject(new Error("disconnected"));
  await assert.rejects(missing, /Host MCP tools not available: mcp__docs__lookup/);
});
