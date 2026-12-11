import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  AdvisoryVerifierVerdictSchema,
  formatAdvisoryLocation,
  isAdvisoryReport,
  type AdvisoryFinding,
  type AdvisoryReport,
} from "./advisory-schema.ts";
import { isRecord } from "./guards.ts";
import { WORKFLOW_RUNS_DIR } from "./journal.ts";
import { captureWorkflowRunResult, workflowRunScriptFile } from "./workflow-run-record.ts";
import { WORKFLOW_RUN_RECORD_SUFFIX } from "./workflow-run-store.ts";
import { toReviewIssues } from "./review/review-issues.ts";
import { formatPerfSummary } from "./perf.ts";
import { prettyJson } from "./text.ts";
import { formatWorkflowUsageLine } from "./usage.ts";
import { workflowResultSummary, type WorkflowResultEnvelope } from "./workflow-execution.ts";

/** Cap on the result JSON copied into the host agent's context; the run record keeps the full value. */
const MAX_CONTEXT_RESULT_JSON_CHARS = 20_000;

/**
 * The host model only sees this text, never the envelope `details`, so it carries every result field. The
 * run's Health block comes first, so a degraded run never reads as a clean one.
 */
export function formatWorkflowResultForContext(envelope: WorkflowResultEnvelope): string {
  const details = formatWorkflowDetailLines(envelope);
  return [
    `## Workflow: ${envelope.name}`,
    ...(envelope.health && envelope.health.length > 0 ? [envelope.health.join("\n")] : []),
    formatResultForContext(envelope.result, envelope.runId),
    ...(details.length > 0 ? [details.join("\n")] : []),
  ].join("\n\n");
}

/** Run id, run files, the next call for a degraded run, usage and perf lines appended for the host model. */
function formatWorkflowDetailLines(envelope: WorkflowResultEnvelope): string[] {
  return [
    ...(envelope.runId
      ? [formatWorkflowRunLine({ runId: envelope.runId, resumedFromRunId: envelope.resumedFromRunId, argsReusedFromRunId: envelope.argsReusedFromRunId }), ...formatWorkflowRunFileLines(envelope.runId, envelope.scriptPersisted === true)]
      : []),
    ...(envelope.recovery ?? []),
    formatWorkflowUsageLine(envelope.usage, { models: true }),
    envelope.perf ? formatPerfSummary(envelope.perf.aggregates) : undefined,
  ].filter((line): line is string => line !== undefined);
}

/** A failed run as the host model reads it: everything it needs to fix the script and resume. */
export interface WorkflowFailureContext {
  readonly name: string;
  readonly message: string;
  /** `at script line N: <text>`, the script line the failure escaped from; transcript text only. */
  readonly excerpt?: string;
  readonly health?: readonly string[];
  readonly run?: WorkflowRunLineContext & { readonly scriptPersisted: boolean };
  readonly recovery?: readonly string[];
}

export function formatWorkflowFailureForContext(failure: WorkflowFailureContext): string {
  const lines = [`Workflow ${failure.name} failed: ${failure.message}`];
  if (failure.excerpt !== undefined) lines.push(failure.excerpt);
  if (failure.health && failure.health.length > 0) lines.push("", ...failure.health);
  const details = [
    ...(failure.run ? [formatWorkflowRunLine(failure.run), ...formatWorkflowRunFileLines(failure.run.runId, failure.run.scriptPersisted)] : []),
    ...(failure.recovery ?? []),
  ];
  if (details.length > 0) lines.push("", ...details);
  return lines.join("\n");
}

export interface WorkflowRunLineContext {
  readonly runId: string;
  readonly resumedFromRunId?: string;
  /** The run whose sealed args a resume that passed none reused. */
  readonly argsReusedFromRunId?: string;
}

/** The run id, naming the run a resume continues and whose args it reused. */
export function formatWorkflowRunLine(run: WorkflowRunLineContext): string {
  const notes = [
    ...(run.resumedFromRunId ? [`resumed from ${run.resumedFromRunId}`] : []),
    ...(run.argsReusedFromRunId ? [`args reused from run ${run.argsReusedFromRunId}`] : []),
  ];
  return notes.length === 0 ? `Run: ${run.runId}` : `Run: ${run.runId} (${notes.join("; ")})`;
}

/**
 * Where the host model can read what the run did, relative to the workflow cwd: the record holding the full
 * result and each agent's status and error code, the persisted script it can edit and rerun with
 * `scriptPath`, and the replay journal, which holds only the calls a resume can replay.
 */
export function formatWorkflowRunFileLines(runId: string, scriptPersisted: boolean): string[] {
  return [
    `Record: ${join(WORKFLOW_RUNS_DIR, `${runId}${WORKFLOW_RUN_RECORD_SUFFIX}`)}`,
    ...(scriptPersisted ? [`Script: ${join(WORKFLOW_RUNS_DIR, workflowRunScriptFile(runId))}`] : []),
    `Journal: ${join(WORKFLOW_RUNS_DIR, `${runId}.jsonl`)}`,
    WORKFLOW_DIAGNOSIS_GUIDANCE,
  ];
}

/** Read after the run files: where to look first, what only the record holds, and what the journal does not. */
export const WORKFLOW_DIAGNOSIS_GUIDANCE =
  "To diagnose, read the Health lines first; only the Record lists every agent's status and error code, and the Journal only holds results a resume can replay.";

/** A verified candidate as lens reviews retain it beside their report, reduced to the fields the host listing reads. */
const VerifiedCandidateSchema = Type.Object({
  sourceCandidateIds: Type.Array(Type.String()),
  summary: Type.String(),
  verdict: AdvisoryVerifierVerdictSchema,
});
type VerifiedCandidate = Static<typeof VerifiedCandidateSchema>;

/**
 * A workflow result as the host model reads it: advisory reports as findings, other values as bounded JSON. A
 * cut JSON value names `runId` so a later workflow can take the full value with `inputFromRun`.
 */
export function formatResultForContext(result: unknown, runId?: string): string {
  if (typeof result === "string") return result;
  if (isAdvisoryReport(result)) return formatAdvisoryReportForContext(result, unreportedCandidates(result));
  const summary = workflowResultSummary(result);
  if (summary !== undefined && isRecord(result) && Object.keys(result).length === 1) return summary;
  const json = formatResultJson(result, runId);
  if (json === undefined) return summary ?? "Workflow finished.";
  return summary === undefined ? json : `${summary}\n\n${json}`;
}

/**
 * Verified candidates that no finding draws on: ones synthesis left out under the reporting bar, and refuted
 * ones. Listing them lets the host resolve the candidate IDs a synthesis summary cites when it explains an
 * exclusion, without reading the run record.
 */
function unreportedCandidates(report: AdvisoryReport & { readonly verification?: unknown }): VerifiedCandidate[] {
  const { verification } = report;
  if (!Array.isArray(verification)) return [];
  const reported = new Set(report.findings.flatMap((finding) => finding.sourceCandidateIds ?? []));
  return verification.filter((entry): entry is VerifiedCandidate =>
    Value.Check(VerifiedCandidateSchema, entry) && !entry.sourceCandidateIds.some((id) => reported.has(id)));
}

function formatAdvisoryReportForContext(report: AdvisoryReport, unreported: readonly VerifiedCandidate[]): string {
  const lines = [report.summary];
  const issues = toReviewIssues(report);
  if (issues.length > 0) {
    lines.push("", "Findings:");
    for (const { id, finding } of issues) {
      lines.push(
        `\n### ${id}: ${finding.summary}`,
        `- Severity: ${finding.severity}`,
        `- Confidence: ${finding.confidence}`,
        `- Category: ${finding.category}`,
        `- Location: ${formatFindingLocations(finding)}`,
        `- Impact: ${finding.impact}`,
        `- Evidence: ${finding.evidence.length > 0 ? finding.evidence.join("; ") : "(none cited)"}`,
        `- Recommendation: ${finding.recommendation}`,
      );
    }
  }
  if (unreported.length > 0) {
    lines.push("", "Verified but not reported (verdict, candidate IDs):",
      ...unreported.map((candidate) => `- ${candidate.verdict} ${candidate.sourceCandidateIds.join(", ")}: ${candidate.summary}`));
  }
  if (report.gaps && report.gaps.length > 0) {
    lines.push("", "Coverage gaps:", ...report.gaps.map((gap) => `- ${gap}`));
  }
  if (report.nextSteps.length > 0) {
    lines.push("", "Next steps:", ...report.nextSteps.map((step) => `- ${step}`));
  }
  return lines.join("\n");
}

function formatResultJson(result: unknown, runId: string | undefined): string | undefined {
  if (result === null || result === undefined) return undefined;
  const json = prettyJson(result);
  if (json === undefined) return undefined;
  if (json.length <= MAX_CONTEXT_RESULT_JSON_CHARS) return `Result:\n\`\`\`json\n${json}\n\`\`\``;
  // Copying a cut value into the next script loses its tail, and re-typing the rest costs output tokens. A value
  // too large for the record to keep cannot be handed on either, and the record does not hold it.
  const kept = captureWorkflowRunResult(result);
  const where = kept.kind === "value"
    ? `truncated, the run record holds the full value (keys such as message and prompt redacted)${runId === undefined ? "" : `; to use it in another workflow, pass inputFromRun: ${JSON.stringify(runId)} and read api.fromRuns[${JSON.stringify(runId)}] instead of copying it`}`
    : `truncated, and the run record could not keep the full value either (${kept.reason})`;
  return `Result (first ${MAX_CONTEXT_RESULT_JSON_CHARS} of ${json.length} characters; ${where}):\n\`\`\`json\n${json.slice(0, MAX_CONTEXT_RESULT_JSON_CHARS)}\n\`\`\``;
}

/** The review anchor that the findings viewer and PR comments cite comes first, then every other cited location. */
function formatFindingLocations(finding: AdvisoryFinding): string {
  const locations = finding.reviewAnchor ? [finding.reviewAnchor, ...finding.locations] : finding.locations;
  return [...new Set(locations.map(formatAdvisoryLocation))].join(", ");
}
