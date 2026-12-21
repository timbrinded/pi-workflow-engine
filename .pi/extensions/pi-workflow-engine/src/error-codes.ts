/** Every `code` the engine's own error classes carry. A test pins this list to the classes. */
export const WORKFLOW_ERROR_CODES = [
  "WORKFLOW_AGENT_TIMEOUT",
  "WORKFLOW_AGENT_LIMIT_EXCEEDED",
  "WORKFLOW_AGENT_SKIPPED",
  "WORKFLOW_BUDGET_EXCEEDED",
  "WORKFLOW_AGENT_OUTPUT_CAP",
  "WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE",
  "WORKFLOW_CLASSIFIER_UNAVAILABLE",
  "WORKFLOW_CLASSIFIER_FAILED",
  "WORKFLOW_PROVIDER_ERROR",
  "WORKFLOW_PROVIDER_USAGE_LIMIT",
  "WORKFLOW_HOST_TOOL_UNAVAILABLE",
  "WORKFLOW_TOOL_HINT_UNAVAILABLE",
  "WORKFLOW_RUNAWAY_LOOP",
] as const;

export type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];

/**
 * A failed agent row's cause without its content: an engine error code, `script` for a bug in the
 * workflow script, `stopped` for an agent cut off because its run stopped or paused, else `error`. Safe to
 * persist, because a thrown value's own `name` or `code` never becomes one.
 */
export type AgentErrorCode = WorkflowErrorCode | "script" | "stopped" | "error";

const WORKFLOW_ERROR_CODE_SET: ReadonlySet<string> = new Set(WORKFLOW_ERROR_CODES);

export function isWorkflowErrorCode(value: unknown): value is WorkflowErrorCode {
  return typeof value === "string" && WORKFLOW_ERROR_CODE_SET.has(value);
}

export function isAgentErrorCode(value: unknown): value is AgentErrorCode {
  return value === "script" || value === "stopped" || value === "error" || isWorkflowErrorCode(value);
}

/** The engine code a thrown value carries, read without trusting it; undefined for anything else. */
export function workflowErrorCode(error: unknown): WorkflowErrorCode | undefined {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return undefined;
  try {
    const code: unknown = Reflect.get(error, "code");
    return isWorkflowErrorCode(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/** The row code for an agent failure the engine did not attribute to the script. */
export function agentErrorCode(error: unknown): AgentErrorCode {
  return workflowErrorCode(error) ?? "error";
}
