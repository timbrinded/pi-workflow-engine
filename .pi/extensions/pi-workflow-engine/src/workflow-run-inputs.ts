import { validateWorkflowRunId } from "./journal.ts";
import type { WorkflowRunInput } from "./types.ts";
import type { WorkflowRunStore } from "./workflow-run-store.ts";

/** What the workflow tool's `inputFromRun` resolved to: each named run's full result, or why some cannot be used. */
export type WorkflowRunInputsResolution =
  | { readonly kind: "ok"; readonly runs: readonly WorkflowRunInput[] }
  | { readonly kind: "error"; readonly message: string; readonly runIds: readonly string[] };

/**
 * Load the full results `inputFromRun` names, for the new run's `api.fromRuns`. Ids are trimmed and taken once
 * each, in the order given, and a completed record never changes, so the same `inputFromRun` gives the same
 * values and a resumed run's prompts match its journal.
 */
export async function resolveWorkflowRunInputs(
  inputFromRun: string | readonly string[],
  sessionRunIds: ReadonlySet<string>,
  store: Pick<WorkflowRunStore, "load">,
): Promise<WorkflowRunInputsResolution> {
  const runIds = [...new Set((typeof inputFromRun === "string" ? [inputFromRun] : inputFromRun).map((runId) => runId.trim()))];
  if (runIds.length === 0 || runIds.includes("")) {
    return { kind: "error", message: "inputFromRun must name one or more run IDs, none of them empty.", runIds: [] };
  }
  const runs: WorkflowRunInput[] = [];
  const problems: { readonly runId: string; readonly reason: string }[] = [];
  for (const runId of runIds) {
    const loaded = await loadRunInput(runId, sessionRunIds, store);
    if (typeof loaded === "string") problems.push({ runId, reason: loaded });
    else runs.push(loaded);
  }
  if (problems.length === 0) return { kind: "ok", runs };
  return {
    kind: "error",
    message: [
      `inputFromRun cannot use ${problems.length === 1 ? "this run" : "these runs"}:`,
      ...problems.map(({ runId, reason }) => `- ${runId}: ${reason}`),
    ].join("\n"),
    runIds: problems.map(({ runId }) => runId),
  };
}

/**
 * One run's result, or why it cannot be passed on. Only a run this session received a result for qualifies, and
 * that is checked before its record is read: any other run id could name a record a cloned repository shipped,
 * whose data would reach the new run's prompts. The run must also be completed with a result its record kept.
 */
async function loadRunInput(
  runId: string,
  sessionRunIds: ReadonlySet<string>,
  store: Pick<WorkflowRunStore, "load">,
): Promise<WorkflowRunInput | string> {
  try {
    validateWorkflowRunId(runId);
  } catch {
    return "not a run ID (letters, digits, '.', '_' and '-' only)";
  }
  if (!sessionRunIds.has(runId)) {
    return "no workflow result or delivery in this session names it, and inputFromRun takes only this session's runs";
  }
  const record = await store.load(runId);
  if (!record) return "its record is no longer retained (the project keeps the newest 50)";
  if (record.state === "queued" || record.state === "running") return `still ${record.state}; wait for it with workflow_runs first`;
  if (record.state !== "completed") return `${record.state}, not completed; only a completed run's result can be passed on`;
  if (record.result.kind === "unavailable") return `completed, but its record could not keep the result (${record.result.reason})`;
  return { runId, value: record.result.value };
}
