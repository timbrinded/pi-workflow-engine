import { validateWorkflowRunId } from "./journal.ts";
import { supersedingRuns } from "./workflow-run-history.ts";
import type { WorkflowRunRecord } from "./workflow-run-record.ts";
import { isSealedByThisInstall, type WorkflowRunStore } from "./workflow-run-store.ts";

/** Whether the `workflow` tool may resume a run, or why not. */
export type WorkflowRunResumeCheck =
  | { readonly kind: "ok" }
  | { readonly kind: "refused"; readonly error: WorkflowRunResumeRefusal; readonly message: string; readonly resumedAs?: string };

export type WorkflowRunResumeRefusal = "invalid_resume_from_run_id" | "unrecorded_resume_run" | "run_already_resumed";

/**
 * Whether this pi install can vouch for a run: its record carries this install's seal, or a workflow result in this
 * session names it, as for a run whose seal could not be written. `sessionRunIds` is read only when the seal does
 * not settle it. A cloned repository can ship a record, script and journal of its own, so nothing else qualifies.
 */
export async function isOwnWorkflowRun(
  runId: string,
  record: WorkflowRunRecord | undefined,
  sessionRunIds: () => ReadonlySet<string>,
): Promise<boolean> {
  if (record !== undefined && await isSealedByThisInstall(record)) return true;
  return sessionRunIds().has(runId);
}

/** The `unrecorded_resume_run` reason, shared with `workflow_runs` so its recovery lines say what the tool will. */
export const UNSEALED_RUN_REASON =
  "this pi install holds no seal for it (a run recorded before every run was sealed, or one that came with the repository), and no workflow result in this session names it";

/**
 * Whether the `workflow` tool may resume `runId`, checked before anything runs. A resume replays the run's journal
 * as this install's own results, so only a run this install can vouch for resumes (see {@link isOwnWorkflowRun}).
 * A paused, failed or stopped run that a paused or completed run, or one executing in this process (`isLive`),
 * already resumed is refused as `/workflow:runs` refuses it, since a second resume would replay its journal again
 * (see {@link supersedingRuns}). A queued or running resume that is not live here was cut off with its process,
 * so it blocks nothing.
 */
export async function checkWorkflowRunResume(
  runId: string,
  sessionRunIds: () => ReadonlySet<string>,
  store: Pick<WorkflowRunStore, "list">,
  isLive: (runId: string) => boolean,
): Promise<WorkflowRunResumeCheck> {
  try {
    validateWorkflowRunId(runId);
  } catch {
    return refused("invalid_resume_from_run_id", "resumeFromRunId must be a run ID (letters, digits, '.', '_' and '-' only).");
  }
  const records = await store.list();
  const record = records.find((candidate) => candidate.runId === runId);
  if (!(await isOwnWorkflowRun(runId, record, sessionRunIds))) {
    return refused(
      "unrecorded_resume_run",
      record === undefined
        ? `Cannot resume run ${runId}: this pi install has no record of it, and no workflow result in this session names it.`
        : `Cannot resume run ${runId}: ${UNSEALED_RUN_REASON}, so its journal is not this install's to replay. To run the workflow again, leave out resumeFromRunId; read any script from that run, and ask the user, before running it.`,
    );
  }
  if (record?.state === "paused" || record?.state === "failed" || record?.state === "stopped") {
    const resumedAs = supersedingRuns(records, isLive).get(runId);
    if (resumedAs !== undefined) {
      return {
        ...refused(
          "run_already_resumed",
          `Cannot resume run ${runId}: it was already resumed as ${resumedAs}, and a second resume would replay its journal again; check ${resumedAs} with workflow_runs instead, and resume that run if it needs it.`,
        ),
        resumedAs,
      };
    }
  }
  return { kind: "ok" };
}

function refused(error: WorkflowRunResumeRefusal, message: string): WorkflowRunResumeCheck & { readonly kind: "refused" } {
  return { kind: "refused", error, message };
}
