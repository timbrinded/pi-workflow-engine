import type { AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import { defineTool, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { raceWithAbort, throwIfAborted } from "./cancellation.ts";
import type { AgentOptions } from "./types.ts";

/** pi names MCP tools `mcp__<server>__<tool>`; its MCP extension also registers these resource tools. */
const MCP_TOOL_PREFIX = "mcp__";
const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

/** Mirrors pi's own `isMcpToolName`, which the package does not export. */
export function isMcpToolName(name: string): boolean {
  return name.startsWith(MCP_TOOL_PREFIX) || MCP_RESOURCE_TOOLS.has(name);
}

/** An agent named MCP tools it cannot reach. Raised before prompting so it never runs without them. */
export class WorkflowHostToolUnavailableError extends Error {
  readonly code = "WORKFLOW_HOST_TOOL_UNAVAILABLE";
  readonly tools: readonly string[];

  constructor(tools: readonly string[], bridged: boolean) {
    super(
      bridged
        ? `Host MCP tools not available: ${tools.join(", ")}`
        : `MCP tools reach subagents only in runs started by the workflow tool; unavailable: ${tools.join(", ")}`,
    );
    this.name = "WorkflowHostToolUnavailableError";
    this.tools = [...tools];
  }
}

/**
 * Host-only tools a subagent can reach through the host session. Subagents are SDK sessions, which
 * load none of pi's built-in extensions, so they connect no MCP servers of their own; proxies call the
 * host's tools over its existing connections and through its `tool_call` permission handlers. They act
 * in the host's context, so a local MCP tool sees the main checkout even for an isolated worktree agent.
 */
export interface HostToolBridge {
  /** Wait outside agent slots, only for namespaces this agent can use. */
  waitForTools?(options: Pick<AgentOptions, "tools" | "toolHints">, signal?: AbortSignal): Promise<void>;
  /** Callable host MCP tools, read as each agent starts so servers that connected mid-run are included. */
  tools(): readonly ToolInfo[];
  execute(name: string, args: unknown, signal: AbortSignal | undefined): Promise<AgentToolCallOutcome>;
}

/**
 * `executeTool` exists only while the host's tool call runs, so only a synchronous `workflow` tool run
 * gets a bridge; `/workflow` commands and background runs that outlive the call do not.
 */
export function createHostToolBridge(
  registeredTools: () => readonly ToolInfo[],
  ctx: Pick<ExtensionToolContext, "tools" | "executeTool">,
  pending?: ExtensionAPI["getPendingNamespaces"],
): HostToolBridge {
  return {
    async waitForTools({ tools, toolHints }, signal) {
      if (!pending) return;
      const all = toolHints?.includes("external-search") || tools?.some((name) => MCP_RESOURCE_TOOLS.has(name));
      if (!all && !tools?.some(isMcpToolName)) return;
      const servers = pending().filter(({ namespace }) =>
        namespace.name.startsWith(MCP_TOOL_PREFIX) &&
        (all || tools?.some((name) => name.startsWith(`${namespace.name}__`)))
      );
      if (servers.length === 0) return;
      // Match Pi's one-minute limit. A failed server leaves its tools unavailable. The normal allowlist
      // and required-hint checks in agent-session decide whether the agent can proceed.
      const timeout = AbortSignal.timeout(60_000);
      await raceWithAbort(
        () => Promise.allSettled(servers.map((server) => server.ready)),
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      ).catch(() => throwIfAborted(signal));
    },
    tools() {
      const callable = new Set(ctx.tools.map((tool) => tool.name));
      return registeredTools().filter((tool) => isMcpToolName(tool.name) && callable.has(tool.name));
    },
    execute: (name, args, signal) => ctx.executeTool(name, args, { signal }),
  };
}

/**
 * A subagent tool that runs the host tool. It reports no usage: pi already adds nested calls' usage to
 * the host's `workflow` tool result.
 */
export function hostToolProxy(tool: ToolInfo, bridge: HostToolBridge): ToolDefinition {
  return defineTool({
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    outputSchema: tool.outputSchema,
    promptGuidelines: tool.promptGuidelines,
    namespace: tool.namespace,
    annotations: tool.annotations,
    async execute(_toolCallId, params, signal) {
      const outcome = await bridge.execute(tool.name, params, signal);
      const { content, structuredContent } = outcome.result;
      return {
        content,
        details: undefined,
        ...(structuredContent !== undefined ? { structuredContent } : {}),
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  });
}
