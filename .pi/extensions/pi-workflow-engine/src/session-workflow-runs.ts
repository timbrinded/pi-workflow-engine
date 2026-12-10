import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./guards.ts";
import { validateWorkflowRunId } from "./journal.ts";
import { WORKFLOW_TOOL_NAME } from "./types.ts";

/** The custom message type of a `/workflow` command's result and of a background run's delivery. */
export const WORKFLOW_RESULT_CUSTOM_TYPE = "workflow-result";

/** A run one of the session's own workflow entries names. */
export interface SessionWorkflowRun {
  readonly runId: string;
  /** The workflow's name as the entry gave it; absent for a wake group member another member's delivery carried. */
  readonly name?: string;
}

/**
 * The details of a workflow result message: a `/workflow` result or a background delivery. pi keeps a custom
 * message as a `custom_message` entry; a message entry in the custom role is read the same way.
 */
export function workflowResultMessageDetails(entry: SessionEntry): Record<string, unknown> | undefined {
  const message = entry.type === "custom_message"
    ? entry
    : entry.type === "message" && entry.message.role === "custom" ? entry.message : undefined;
  if (message?.customType !== WORKFLOW_RESULT_CUSTOM_TYPE || !isRecord(message.details)) return undefined;
  return message.details;
}

/**
 * Every run this session received a workflow result for, oldest first and each once: the workflow tool's results
 * and background start receipts, `/workflow` results, and background deliveries with every wake group member
 * they carried. The engine writes these entries itself, so each run listed ran in this session. `workflow_runs`
 * results are left out: they also list the project's retained records, which a cloned repository can ship.
 */
export function sessionWorkflowRuns(entries: readonly SessionEntry[]): SessionWorkflowRun[] {
  const runs = new Map<string, SessionWorkflowRun>();
  const add = (runId: unknown, name: unknown): void => {
    if (!isRunId(runId) || runs.get(runId)?.name !== undefined) return;
    // A later entry may name a run an earlier delivery only listed; the run keeps its first place.
    runs.set(runId, typeof name === "string" ? { runId, name } : { runId });
  };
  for (const entry of entries) {
    const details = workflowEntryDetails(entry);
    if (details === undefined) continue;
    add(details.runId, details.name);
    const group = details.wakeGroup;
    if (isRecord(group) && Array.isArray(group.runIds)) for (const runId of group.runIds) add(runId, undefined);
  }
  return [...runs.values()];
}

/** The run ids {@link sessionWorkflowRuns} lists. */
export function sessionWorkflowRunIds(entries: readonly SessionEntry[]): ReadonlySet<string> {
  return new Set(sessionWorkflowRuns(entries).map((run) => run.runId));
}

function workflowEntryDetails(entry: SessionEntry): Record<string, unknown> | undefined {
  if (entry.type === "message" && entry.message.role === "toolResult") {
    const { message } = entry;
    return message.toolName === WORKFLOW_TOOL_NAME && isRecord(message.details) ? message.details : undefined;
  }
  return workflowResultMessageDetails(entry);
}

function isRunId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return validateWorkflowRunId(value) === value;
  } catch {
    return false;
  }
}
