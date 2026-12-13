import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { sessionWorkflowRuns, type SessionWorkflowRun } from "./session-workflow-runs.ts";
import { truncateText } from "./text.ts";
import { workflowResultSummary } from "./workflow-execution.ts";
import { supersedingRuns, workflowRunDisplayName } from "./workflow-run-history.ts";
import type { WorkflowRunRecord } from "./workflow-run-record.ts";
import { ProjectWorkflowRunStore, type WorkflowRunStore } from "./workflow-run-store.ts";

/** The custom message a compaction leaves behind so the host keeps its run ids and outcomes. */
export const WORKFLOW_LEDGER_CUSTOM_TYPE = "workflow-ledger";
/** The ledger's whole text stays under this many characters; the oldest runs give way first. */
export const WORKFLOW_LEDGER_CHAR_LIMIT = 1_500;
const OUTCOME_LIMIT = 140;
const LINE_LIMIT = 300;
const HEADER = "Workflow runs in this session, kept across context compaction (oldest first):";
const FOOTER = "Check one with workflow_runs status; hand a completed run's full result to a new workflow with inputFromRun: \"<runId>\" instead of copying it.";

export interface WorkflowLedgerDetails {
  /** Every run the ledger lists, oldest first. */
  readonly runIds: readonly string[];
}

export interface WorkflowLedger {
  readonly text: string;
  readonly details: WorkflowLedgerDetails;
}

/**
 * After each compaction, send one hidden custom message listing the session's runs, so the host can still name
 * them after the summary dropped them. It is a message, never a system-prompt section, so the cached prompt
 * stays put. When the compaction retries the turn that overflowed, the ledger waits for the next turn instead of
 * racing that retry.
 */
export function registerWorkflowLedger(
  pi: Pick<ExtensionAPI, "on" | "sendMessage">,
  storeForCwd: (cwd: string) => Pick<WorkflowRunStore, "load"> = (cwd) => new ProjectWorkflowRunStore(cwd),
): void {
  pi.on("session_compact", async (event, ctx) => {
    const ledger = await buildWorkflowLedger(ctx.sessionManager.getEntries(), storeForCwd(ctx.cwd));
    if (ledger === undefined) return;
    pi.sendMessage(
      { customType: WORKFLOW_LEDGER_CUSTOM_TYPE, content: ledger.text, display: false, details: ledger.details },
      // pi versions before the retry flag never set it, so they get the plain message.
      event.willRetry === true ? { deliverAs: "nextTurn" } : { triggerTurn: false },
    );
  });
}

/**
 * The session's runs, from its own workflow results and deliveries, each with its state and outcome from its
 * record, and the run that resumed it; undefined when the session ran none.
 */
export async function buildWorkflowLedger(
  entries: readonly SessionEntry[],
  store: Pick<WorkflowRunStore, "load">,
): Promise<WorkflowLedger | undefined> {
  const runs = sessionWorkflowRuns(entries);
  if (runs.length === 0) return undefined;
  const records = await Promise.all(runs.map((run) => store.load(run.runId)));
  // Only the session's own runs say what resumed what: a record shipped with the project cannot mark one superseded.
  const resumedAs = supersedingRuns(records.filter((record): record is WorkflowRunRecord => record !== undefined));
  const lines = runs.map((run, index) => formatLedgerLine(run, records[index], resumedAs.get(run.runId)));
  return { text: formatWorkflowLedger(lines), details: { runIds: runs.map((run) => run.runId) } };
}

/** The ledger's text: as many of the newest run lines as fit the limit, oldest first, and how many gave way. */
export function formatWorkflowLedger(lines: readonly string[]): string {
  const omittedLine = (count: number) => `- … ${count} earlier ${count === 1 ? "run" : "runs"}; workflow_runs list shows the project's recent runs`;
  // Room for the header, footer and an omitted-runs line, each on its own line.
  let room = WORKFLOW_LEDGER_CHAR_LIMIT - HEADER.length - FOOTER.length - omittedLine(lines.length).length - 3;
  const kept: string[] = [];
  for (const line of [...lines].reverse()) {
    if (room < line.length + 1) break;
    room -= line.length + 1;
    kept.unshift(line);
  }
  const omitted = lines.length - kept.length;
  return [HEADER, ...(omitted > 0 ? [omittedLine(omitted)] : []), ...kept, FOOTER].join("\n");
}

/**
 * `- <runId> <name> · failed · resumed as <runId> · <message>`; a run whose record was pruned says so. The resume
 * comes before the outcome, so a long outcome is cut first.
 */
function formatLedgerLine(run: SessionWorkflowRun, record: WorkflowRunRecord | undefined, resumedAs: string | undefined): string {
  const name = record === undefined ? run.name ?? "workflow" : workflowRunDisplayName(record);
  const outcome = record === undefined ? undefined : ledgerOutcome(record);
  const parts = [`${run.runId} ${name}`, record?.state ?? "record no longer retained"];
  if (resumedAs !== undefined) parts.push(`resumed as ${resumedAs}`);
  if (outcome !== undefined && outcome !== "") parts.push(truncateText((outcome.split(/\r?\n/, 1)[0] ?? "").trim(), OUTCOME_LIMIT));
  return truncateText(`- ${parts.join(" · ")}`, LINE_LIMIT);
}

/** A settled run's summary or message, from its record; none while it is in flight. */
function ledgerOutcome(record: WorkflowRunRecord): string | undefined {
  switch (record.state) {
    case "queued":
    case "running":
      return undefined;
    case "completed":
      return record.result.kind === "value" ? workflowResultSummary(record.result.value) : "result not retained";
    case "failed":
    case "stopped":
    case "paused":
      return record.message;
  }
}
