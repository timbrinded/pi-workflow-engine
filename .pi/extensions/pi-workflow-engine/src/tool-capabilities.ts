import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { isMcpToolName } from "./host-tools.ts";
import type { AgentToolHint } from "./types.ts";

/** Raised before prompting when required semantic tool capabilities are unavailable. */
export class WorkflowToolHintUnavailableError extends Error {
  readonly code = "WORKFLOW_TOOL_HINT_UNAVAILABLE";
  readonly hints: readonly AgentToolHint[];

  constructor(hints: readonly AgentToolHint[], options: { readonly hostToolsReachable?: boolean } = {}) {
    // Host MCP tools only count in runs that can reach them; say so rather than imply none are installed.
    const mcpNote = hints.includes("external-search") && options.hostToolsReachable === false
      ? " (MCP tools reach subagents only in runs started by the workflow tool)"
      : "";
    super(`Required workflow tool capability unavailable: ${hints.join(", ")}${mcpNote}`);
    this.name = "WorkflowToolHintUnavailableError";
    this.hints = [...hints];
  }
}

export function matchesAgentToolHint(tool: ToolInfo, hint: AgentToolHint): boolean {
  return hint === "search" ? isSearchLikeTool(tool) : isExternalSearchLikeTool(tool);
}

export const AGENT_TOOL_HINTS: readonly AgentToolHint[] = ["search", "external-search"];

/** A tool a hint adds to an agent; a host MCP tool reaches agents only in synchronous `workflow` tool runs. */
export interface ToolHintMatch {
  readonly name: string;
  readonly mcp: boolean;
}

/**
 * The tools of `installed` each hint would add to an agent, as `validateOnly` reports them. Host MCP tools count
 * only for `external-search`: a local `search` hint never bridges one, because a host tool runs in the host's
 * working directory rather than the agent's.
 */
export function toolHintMatches(installed: readonly ToolInfo[]): Readonly<Record<AgentToolHint, readonly ToolHintMatch[]>> {
  const matches = (hint: AgentToolHint) => installed
    .filter((tool) => (hint === "external-search" || !isMcpToolName(tool.name)) && matchesAgentToolHint(tool, hint))
    .map((tool) => ({ name: tool.name, mcp: isMcpToolName(tool.name) }));
  return { search: matches("search"), "external-search": matches("external-search") };
}

function isExternalSearchLikeTool(tool: ToolInfo): boolean {
  if (isMutationLikeToolName(tool.name) || isPiLocalTool(tool)) return false;
  // MCP servers declare these hints: a tool that changes its environment or stays in a closed domain is not web research.
  if (tool.annotations?.readOnlyHint === false || tool.annotations?.openWorldHint === false) return false;
  const name = tool.name.toLowerCase();
  const description = [tool.description, ...(tool.promptGuidelines ?? [])].join(" ").toLowerCase();
  const text = `${name} ${description}`;
  const hasResearchAction = /\b(?:browse|browser|search|fetch|extract|open|read|get)\b/.test(text)
    || /(?:^|[-_])(?:browse|browser|search|fetch|extract)(?:$|[-_])/.test(name)
    || /(?:^|[^a-z0-9])web(?:$|[^a-z0-9])/.test(name);
  const hasExternalMedium = /(?:^|[-_])(?:web|browser|url|http|https|tavily|exa|firecrawl|brave|serper|parallel|perplexity)(?:$|[-_])/.test(name)
    || /\b(?:search|browse)\s+(?:the\s+)?(?:web|internet)\b/.test(description)
    || /\b(?:internet|web) search(?: engine)?\b/.test(description)
    || /\b(?:fetch|extract|open|read|get)\s+(?:(?:the|a|an)\s+)?(?:url|web\s?page|website|https? page)\b/.test(description);
  return hasResearchAction && hasExternalMedium;
}

function isSearchLikeTool(tool: ToolInfo): boolean {
  // Local code search must not hand repository context to web search tools.
  if (isMutationLikeToolName(tool.name) || isExternalSearchLikeTool(tool)) return false;
  const name = tool.name.toLowerCase();
  if (name.includes("grep") || name.includes("find") || name.includes("search") || name === "rg" || name.includes("ripgrep")) return true;
  return /\b(?:grep|find|search|ripgrep|rg|structural search|code search)\b/.test(tool.description.toLowerCase());
}

/** pi's own tools, such as read and bash. MCP tools also come from a built-in extension but reach outside it. */
function isPiLocalTool(tool: ToolInfo): boolean {
  return tool.sourceInfo.source === "builtin" && !isMcpToolName(tool.name);
}

function isMutationLikeToolName(name: string): boolean {
  return /(?:edit|write|replace|patch|apply|delete|remove|move|rename|create|commit|push)/.test(name.toLowerCase());
}
