import { AUTHORING_WARNING_FIXES } from "./authoring-warnings.ts";
import type { ScriptLintResult } from "./inline-workflow.ts";
import { AGENT_TOOL_HINTS, type ToolHintMatch } from "./tool-capabilities.ts";
import type { AgentToolHint, WorkflowMeta } from "./types.ts";

/** What a `validateOnly` call found, without a run record, an agent or any budget. */
export interface WorkflowPreflight {
  readonly meta: WorkflowMeta;
  /**
   * A `script` or `scriptPath` is compiled and linted here. A registered workflow was loaded at discovery: a saved
   * script carries the lint warnings it compiled with, a TypeScript one was never linted, and neither has its
   * `agent(` calls counted.
   */
  readonly kind: "script" | "registered";
  /** Undefined for a workflow that is not an inline-format script. */
  readonly lint?: ScriptLintResult;
  readonly agentCallSites?: number;
  /** The `Workflow capacity:` line, built for this call. */
  readonly capacity: string;
  /** The installed tools each `toolHints` category would add to an agent right now. */
  readonly toolHints: Readonly<Record<AgentToolHint, readonly ToolHintMatch[]>>;
}

export interface WorkflowPreflightResult {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: {
    readonly validateOnly: true;
    readonly name: string;
    readonly phases: readonly string[];
    readonly agentCallSites?: number;
    readonly lintErrors: number;
    readonly lintWarnings: number;
    /** Set when a run of the script would be rejected, so the tool row reads as failed. */
    readonly error?: "inline_lint_error";
  };
  readonly isError?: true;
}

const MAX_HINT_TOOL_NAMES = 8;

/** The preflight as the host model reads it; a script a run would reject is a failed call. */
export function workflowPreflightResult(preflight: WorkflowPreflight): WorkflowPreflightResult {
  const errors = preflight.lint?.errors.length ?? 0;
  const rejected = errors > 0;
  return {
    content: [{ type: "text", text: formatWorkflowPreflight(preflight).join("\n") }],
    details: {
      validateOnly: true,
      name: preflight.meta.name,
      phases: (preflight.meta.phases ?? []).map((phase) => phase.title),
      ...(preflight.agentCallSites === undefined ? {} : { agentCallSites: preflight.agentCallSites }),
      lintErrors: errors,
      lintWarnings: preflight.lint?.warnings.length ?? 0,
      ...(rejected ? { error: "inline_lint_error" as const } : {}),
    },
    ...(rejected ? { isError: true as const } : {}),
  };
}

export function formatWorkflowPreflight(preflight: WorkflowPreflight): string[] {
  const { meta, lint } = preflight;
  const what = preflight.kind === "registered" ? "registered workflow" : "workflow script";
  const phases = (meta.phases ?? []).map((phase) => (phase.profile === undefined ? phase.title : `${phase.title} (${phase.profile})`));
  return [
    `Validated ${what} ${meta.name} without running it: no run record, agent or budget was used.`,
    `Meta: ${[
      `name ${JSON.stringify(meta.name)}`,
      phases.length > 0 ? `phases ${phases.join(", ")}` : "no phases declared",
      ...(meta.description.trim() === "" ? [] : [`description ${JSON.stringify(meta.description.trim())}`]),
    ].join(" · ")}`,
    preflight.agentCallSites === undefined
      ? "agent() call sites: not counted for a registered workflow"
      : `agent() call sites: ${preflight.agentCallSites} (a static count: a call inside a loop or map runs once per item)`,
    lintSummary(lint),
    ...(lint?.errors ?? []).map((error) => `- error at script line ${error.line}: ${error.message}`),
    ...(lint?.warnings ?? []).map((warning) => `- warning at script line ${warning.line}: ${warning.kind}: ${AUTHORING_WARNING_FIXES[warning.kind]}`),
    preflight.capacity,
    toolHintLine(preflight.toolHints),
  ];
}

function lintSummary(lint: ScriptLintResult | undefined): string {
  if (lint === undefined) return "Lint: not run (a registered TypeScript workflow is not an inline script)";
  if (lint.errors.length === 0 && lint.warnings.length === 0) return "Lint: clean";
  const parts = [
    ...(lint.errors.length === 0 ? [] : [`${plural(lint.errors.length, "error")}, so a run of this script is rejected`]),
    ...(lint.warnings.length === 0 ? [] : [plural(lint.warnings.length, "warning")]),
  ];
  return `Lint: ${parts.join("; ")}`;
}

/** `Tool hints: search → grep, find; external-search → none`, host MCP tools flagged as reaching synchronous runs only. */
function toolHintLine(matches: Readonly<Record<AgentToolHint, readonly ToolHintMatch[]>>): string {
  const parts = AGENT_TOOL_HINTS.map((hint) => {
    const tools = matches[hint];
    if (tools.length === 0) return `${hint} → none`;
    const names = tools.slice(0, MAX_HINT_TOOL_NAMES).map((tool) => tool.name);
    if (tools.length > MAX_HINT_TOOL_NAMES) names.push(`+${tools.length - MAX_HINT_TOOL_NAMES} more`);
    const mcp = tools.some((tool) => tool.mcp) ? " (its MCP tools reach agents only in synchronous workflow tool runs)" : "";
    return `${hint} → ${names.join(", ")}${mcp}`;
  });
  return `Tool hints: ${parts.join("; ")}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
