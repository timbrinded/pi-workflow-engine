import { join } from "node:path";
import { AUTHORING_WARNING_FIXES, AUTHORING_WARNING_KINDS, type AuthoringWarningKind } from "./authoring-warnings.ts";
import type { AgentErrorCode } from "./error-codes.ts";
import { WORKFLOW_RUNS_DIR } from "./journal.ts";
import { configuredConcurrency } from "./options.ts";
import type { AgentRowSnapshot, WorkflowProgressSnapshot } from "./progress-types.ts";
import { RESUME_OUTCOME_FIXES, RESUME_OUTCOME_KEYS, type ResumeOutcomeKey } from "./resume-accounting.ts";
import { describeResumeTrust, type ResumeTrustOutcome } from "./resume-trust.ts";
import {
  AUTHORING_WARNING_LOG_PREFIX,
  describeScriptErrorSite,
  RUN_ID_LOG_PREFIX,
  RUN_WARNING_KINDS,
  scriptName,
  type ProviderCooldownTally,
  type RunBudgetReservation,
  type RunDiagnosticCounts,
  type RunSalvagedPatches,
  type RunTimingSnapshot,
  type RunWarningKind,
  type ScriptErrorExample,
  type ScriptErrorSite,
  type ScriptLineQuoter,
  type RunUsageLimit,
  type UnpoliciedCalls,
} from "./run-diagnostics.ts";
import { formatCount, truncateText } from "./text.ts";
import { formatDuration } from "./ui/workflow-format.ts";
import { workflowRunScriptFile } from "./workflow-run-record.ts";

/**
 * Who reads a Health block. The transcript (tool results and background deliveries) gets agent error
 * messages, script errors with their source lines, and recent log lines; the record gets counts, codes and
 * script error sites only, because a run record never holds text that may quote a prompt.
 */
export type RunHealthAudience = "transcript" | "record";

/** What a Health block reads beside the progress rows: a settled run's diagnostics, or what its record keeps. */
export interface RunHealthDiagnostics {
  readonly counts: Readonly<Partial<RunDiagnosticCounts>>;
  readonly warnings: Readonly<Partial<Record<RunWarningKind, number>>>;
  /** Absent on records written before authoring warnings were counted. */
  readonly authoring?: Readonly<Partial<Record<AuthoringWarningKind, number>>>;
  readonly timing?: RunTimingSnapshot;
  /** Examples with their messages in a settled run; a record keeps only their sites. */
  readonly scriptErrors?: readonly (ScriptErrorExample | ScriptErrorSite)[];
  /** Transcript only, like script error messages. */
  readonly authoringExamples?: Readonly<Partial<Record<AuthoringWarningKind, readonly string[]>>>;
  /** The run's own script line its failure escaped from. */
  readonly failureLine?: number;
  /** What a run that asked for `resumeTrust` found at its start. */
  readonly resumeTrust?: ResumeTrustOutcome;
  /** How a resumed run's agent calls used the journal it resumed, by fixed outcome key. */
  readonly resume?: Readonly<Partial<Record<ResumeOutcomeKey, number>>>;
  /** Transcript only: the first call and reason text behind an outcome key. */
  readonly resumeExamples?: Readonly<Partial<Record<ResumeOutcomeKey, string>>>;
  /** Transcript only: completed calls with no resume policy, named when none was journaled. */
  readonly unpolicied?: UnpoliciedCalls;
  /** Transcript only: why the end-of-run workspace fingerprint could not be taken. */
  readonly untrustableReason?: string;
  /** What the script reserved of the run's output budget for `reserve: true` agents. */
  readonly budget?: RunBudgetReservation;
  /** Providers whose throttles the run met. */
  readonly providerCooldowns?: readonly ProviderCooldownTally[];
  /** The usage window that stopped a synchronous run admitting agents. */
  readonly usageLimit?: RunUsageLimit;
  /** Failed isolated agents' worktree changes kept beside the run's record. */
  readonly salvagedPatches?: RunSalvagedPatches;
}

export interface RunHealthOptions {
  readonly audience: RunHealthAudience;
  /** The run itself failed or paused, so the transcript shows its recent log lines even when no agent failed. */
  readonly runFailed?: boolean;
  /**
   * The run is still going: its queued and running agents read as in progress, not unfinished, and the block
   * leaves out the recent log, which a live digest lists in full beside its running agents.
   */
  readonly live?: boolean;
  /**
   * Quotes the run's own script, for a delivery built from a record: the record keeps a script error's line,
   * never its text, so the line is read back from the run's sealed script.
   */
  readonly quote?: ScriptLineQuoter;
}

const MAX_FAILURE_LINES = 5;
/** The share of agent time spent waiting for a slot above which a lowered concurrency cap held the run back. */
const THROTTLED_WAIT_SHARE = 0.25;
const MAX_LOG_LINES = 8;
const MAX_MESSAGE_LENGTH = 200;

/** What makes the calls a resume cannot replay replayable: static text, beside the labels that lacked a policy. */
const NO_RESUME_POLICY_FIX =
  "give synthesis, judge and gap-analysis agents tools: [] so they replay automatically, and advisory agents whose inputs are Git-visible resume: \"read-only\"";

interface FailedRow {
  readonly row: AgentRowSnapshot;
  readonly phase: string;
  readonly code: AgentErrorCode;
}

interface RowTally {
  readonly total: number;
  readonly done: number;
  readonly skipped: number;
  /** Cut off because the run stopped or paused: not a failure of their own. */
  readonly stopped: number;
  readonly unfinished: number;
  readonly failed: readonly FailedRow[];
  readonly refusedBudget: number;
  readonly refusedLimit: number;
  /** Rows a provider usage window stopped, as an agent that hit it or one the run then refused. */
  readonly refusedUsageLimit: number;
}

/**
 * The Health block a host-facing result opens with: one `Health:` line naming every non-zero outcome, then
 * the failures behind it, engine and authoring warnings, and timing. A clean run reads `Health: 30/30 agents ok`.
 */
export function formatRunHealth(
  snapshot: WorkflowProgressSnapshot,
  diagnostics: RunHealthDiagnostics | undefined,
  options: RunHealthOptions,
): string[] {
  const tally = tallyRows(snapshot);
  const transcript = options.audience === "transcript";
  const lines = [`Health: ${healthParts(tally, diagnostics?.counts ?? {}, options.live === true).join(" · ")}`];
  lines.push(...failureLines(tally.failed, transcript));
  lines.push(...scriptErrorLines(diagnostics?.scriptErrors ?? [], transcript, options.quote));
  lines.push(...replayableLines(
    diagnostics?.counts ?? {},
    transcript ? diagnostics?.unpolicied : undefined,
    transcript ? diagnostics?.untrustableReason : undefined,
  ));
  lines.push(...resumeLines(diagnostics?.resume ?? {}, transcript ? diagnostics?.resumeExamples ?? {} : {}, diagnostics?.resumeTrust));
  if (diagnostics?.resumeTrust !== undefined) lines.push(`Resume trust ${describeResumeTrust(diagnostics.resumeTrust)}.`);
  if (diagnostics?.budget !== undefined) lines.push(budgetLine(diagnostics.budget));
  if (diagnostics?.usageLimit !== undefined) lines.push(usageLimitLine(diagnostics.usageLimit));
  if ((diagnostics?.providerCooldowns ?? []).length > 0) lines.push(cooldownLine(diagnostics?.providerCooldowns ?? []));
  if (diagnostics?.salvagedPatches !== undefined) lines.push(salvagedPatchLine(diagnostics.salvagedPatches));
  const warnings = warningLine(diagnostics?.warnings ?? {});
  if (warnings !== undefined) lines.push(warnings);
  lines.push(...authoringLines(diagnostics?.authoring ?? {}, transcript ? diagnostics?.authoringExamples ?? {} : {}));
  if (diagnostics?.timing !== undefined) lines.push(timingLine(diagnostics.timing));
  if (transcript && options.live !== true && (options.runFailed === true || isDegraded(tally, diagnostics?.counts ?? {}))) {
    lines.push(...logLines(snapshot.logs, repeatedLogPrefixes(tally.failed, diagnostics)));
  }
  return lines;
}

/**
 * A run's agent rows for a one-line run summary, classified as its `Health:` line classifies them:
 * `12/20 agents · 1 failed`, then any stopped rows and refusals (`2 refused (budget)`), which are not failures.
 */
export function agentRowParts(
  snapshot: WorkflowProgressSnapshot,
  counts: Readonly<Partial<RunDiagnosticCounts>> | undefined,
): string[] {
  const tally = tallyRows(snapshot);
  const unlisted = counts?.unlistedFailures ?? 0;
  const refused = formatRefusals([
    [tally.refusedBudget, "budget"],
    [tally.refusedLimit, "limit"],
    [tally.refusedUsageLimit, "usage limit"],
  ]);
  return [
    `${tally.done}/${tally.total + unlisted} agents`,
    `${tally.failed.length + unlisted} failed`,
    ...(tally.stopped > 0 ? [`${tally.stopped} stopped`] : []),
    ...(refused === undefined ? [] : [refused]),
  ];
}

/**
 * Whether a run lost coverage: an agent failed, was skipped, stopped, refused or left unfinished, or a script
 * error, dropped slot or failed classify or sub-workflow call occurred. Slots that resolved to `undefined` only
 * hint at a missing `return`: a thunk run for its side effects returns nothing and loses nothing.
 */
export function isRunHealthDegraded(snapshot: WorkflowProgressSnapshot, diagnostics: RunHealthDiagnostics | undefined): boolean {
  return isDegraded(tallyRows(snapshot), diagnostics?.counts ?? {});
}

function isDegraded(tally: RowTally, counts: Readonly<Partial<RunDiagnosticCounts>>): boolean {
  return tally.failed.length + tally.skipped + tally.stopped + tally.unfinished + tally.refusedBudget + tally.refusedLimit
    + tally.refusedUsageLimit > 0
    || [
      counts.refusedBudget,
      counts.refusedLimit,
      counts.refusedUsageLimit,
      counts.refusedAllotment,
      counts.stoppedAtBudget,
      counts.scriptErrors,
      counts.nullSlots,
      counts.classifierFailures,
      counts.subWorkflowFailures,
    ].some((count) => (count ?? 0) > 0);
}

/**
 * Refused rows are counted apart from failed ones: once the budget is spent or the agent limit is reached,
 * every later call is refused the same way, and one count says so better than a failure line per call.
 */
function tallyRows(snapshot: WorkflowProgressSnapshot): RowTally {
  let total = 0;
  let done = 0;
  let skipped = 0;
  let stopped = 0;
  let unfinished = 0;
  let refusedBudget = 0;
  let refusedLimit = 0;
  let refusedUsageLimit = 0;
  const failed: FailedRow[] = [];
  for (const phase of snapshot.phases) {
    for (const row of phase.agents) {
      total++;
      if (row.status === "done") done++;
      else if (row.status === "skipped") skipped++;
      else if (row.status === "queued" || row.status === "running") unfinished++;
      else if (row.errorCode === "stopped") stopped++;
      else if (row.errorCode === "WORKFLOW_BUDGET_EXCEEDED") refusedBudget++;
      else if (row.errorCode === "WORKFLOW_AGENT_LIMIT_EXCEEDED") refusedLimit++;
      else if (row.errorCode === "WORKFLOW_PROVIDER_USAGE_LIMIT") refusedUsageLimit++;
      // A row from a record written before rows kept codes still failed, for an unknown reason.
      else failed.push({ row, phase: phase.title, code: row.errorCode ?? "error" });
    }
  }
  return { total, done, skipped, stopped, unfinished, failed, refusedBudget, refusedLimit, refusedUsageLimit };
}

/**
 * The `Health:` line's parts, zero parts left out. The diagnostics count every refusal, those before an agent was
 * queued (which have no row) included, and tell a refusal from an allotment's or from a running agent the budget
 * stopped, which share its row code; a record written before a count was kept falls back to the rows.
 */
function healthParts(tally: RowTally, counts: Readonly<Partial<RunDiagnosticCounts>>, live: boolean): string[] {
  const unlisted = counts.unlistedFailures ?? 0;
  const parts = [tally.total === 0 ? (live ? "no agents yet" : "no agents ran") : `${tally.done}/${tally.total + unlisted} agents ok`];
  if (tally.failed.length > 0) {
    const codes = [formatCodeCounts(tally.failed), ...(unlisted > 0 ? [`${unlisted} not listed`] : [])].join(", ");
    parts.push(`${tally.failed.length + unlisted} failed (${codes})`);
  }
  if (tally.skipped > 0) parts.push(`${tally.skipped} skipped`);
  if (tally.stopped > 0) parts.push(`${tally.stopped} stopped`);
  if ((counts.stoppedAtBudget ?? 0) > 0) parts.push(`${counts.stoppedAtBudget} stopped at budget`);
  if (tally.unfinished > 0) parts.push(`${tally.unfinished} ${live ? "in progress" : "unfinished"}`);
  const refused = formatRefusals([
    [counts.refusedBudget ?? tally.refusedBudget, "budget"],
    [counts.refusedLimit ?? tally.refusedLimit, "limit"],
    [counts.refusedUsageLimit ?? tally.refusedUsageLimit, "usage limit"],
    [counts.refusedAllotment ?? 0, "allotment"],
  ]);
  if (refused !== undefined) parts.push(refused);
  parts.push(
    ...[
      plural(counts.scriptErrors, "script error"),
      plural(counts.nullSlots, "null slot"),
      plural(counts.undefinedSlots, "undefined slot"),
      plural(counts.classifierFailures, "classify failure"),
      plural(counts.subWorkflowFailures, "sub-workflow failure"),
    ].filter((part): part is string => part !== undefined),
  );
  return parts;
}

function formatCodeCounts(failed: readonly FailedRow[]): string {
  const counts = new Map<AgentErrorCode, number>();
  for (const { code } of failed) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [...counts]
    // Most frequent first; ties keep the order the rows failed in.
    .sort(([, left], [, right]) => right - left)
    .map(([code, count]) => `${code} ×${count}`)
    .join(", ");
}

function formatRefusals(causes: readonly (readonly [number, string])[]): string | undefined {
  const present = causes.filter(([count]) => count > 0);
  if (present.length === 0) return undefined;
  const total = present.reduce((sum, [count]) => sum + count, 0);
  if (present.length === 1) return `${total} refused (${present[0][1]})`;
  return `${total} refused (${present.map(([count, cause]) => `${count} ${cause}`).join(", ")})`;
}

/** `- verify:db [Verify] WORKFLOW_AGENT_TIMEOUT: message`; the record audience stops at the code. */
function failureLines(failed: readonly FailedRow[], withMessages: boolean): string[] {
  const lines = failed.slice(0, MAX_FAILURE_LINES).map(({ row, phase, code }) => {
    const message = withMessages && row.error !== undefined ? firstLine(row.error) : "";
    return `- ${row.label} [${phase}] ${code}${message === "" ? "" : `: ${message}`}`;
  });
  if (failed.length > MAX_FAILURE_LINES) {
    lines.push(`- … ${failed.length - MAX_FAILURE_LINES} more failed (the Record lists each agent with its error code)`);
  }
  return lines;
}

/**
 * One line per distinct script error, with the source line it threw on when the script was located. The record
 * audience names the site and line only, quoting the line when `quote` can read the run's own script.
 */
function scriptErrorLines(
  sites: readonly (ScriptErrorExample | ScriptErrorSite)[],
  transcript: boolean,
  quote: ScriptLineQuoter | undefined,
): string[] {
  return sites.flatMap((site) => {
    const example = transcript && isScriptErrorExample(site) ? site : undefined;
    const thrown = example === undefined ? "a script error" : describeExampleError(example);
    const line = `- ${describeScriptErrorSite(site)} threw ${thrown}`;
    const excerpt = example?.excerpt
      ?? (site.line !== undefined && site.workflow === undefined && quote !== undefined ? quoteLine(quote, site.line) : undefined);
    if (excerpt !== undefined) return [line, `  ${excerpt}`];
    return [site.line === undefined ? line : `${line} at ${scriptName(site.workflow)} line ${site.line}`];
  });
}

function isScriptErrorExample(site: ScriptErrorExample | ScriptErrorSite): site is ScriptErrorExample {
  return "message" in site && typeof site.message === "string";
}

function describeExampleError(example: ScriptErrorExample): string {
  const message = firstLine(example.message);
  return example.name === undefined ? message : message === "" ? example.name : `${example.name}: ${message}`;
}

/** `at script line N: <text>` from the run's own script; undefined when the line is missing or the quoter throws. */
export function quoteLine(quote: ScriptLineQuoter, line: number): string | undefined {
  try {
    return quote({ line });
  } catch {
    return undefined;
  }
}

/**
 * `Replayable: 3 of 5 completed agent calls journaled (2 more with resumeTrust)`: what a resume from this run
 * would replay, then why resumeTrust cannot replay unverified calls when the run kept no workspace fingerprint.
 * When it would replay nothing, the transcript names the calls that had no resume policy and the fix. A run
 * that completed no agent call gets no line, nor a record written before calls were counted.
 */
function replayableLines(
  counts: Readonly<Partial<RunDiagnosticCounts>>,
  unpolicied: UnpoliciedCalls | undefined,
  untrustableReason: string | undefined,
): string[] {
  const journaled = counts.journaledCalls;
  const unjournaled = counts.unjournaledCalls;
  if (journaled === undefined || unjournaled === undefined || journaled + unjournaled === 0) return [];
  const unverified = counts.unverifiedCalls ?? 0;
  const lines = [
    `Replayable: ${journaled} of ${journaled + unjournaled} completed agent calls journaled${unverified > 0 ? ` (${unverified} more with resumeTrust)` : ""}`,
  ];
  const untrustable = counts.untrustableCalls ?? 0;
  if (untrustable > 0) {
    const why = untrustableReason === undefined ? "" : ` (${firstLine(untrustableReason)})`;
    lines.push(`- resumeTrust cannot replay ${plural(untrustable, "unverified call")}: the workspace could not be fingerprinted when the run ended${why}`);
  }
  if (journaled === 0 && unpolicied !== undefined && unpolicied.calls > 0) {
    const labels = `${unpolicied.labels.join(", ")}${unpolicied.more ? ", …" : ""}`;
    lines.push(`- no resume policy on ${plural(unpolicied.calls, "call")} (${labels}): ${NO_RESUME_POLICY_FIX}`);
  }
  return lines;
}

/**
 * `Resume: 18 of 24 agent calls replayed; 6 ran live (live-no-entry ×4, ambiguous ×2)`, then a line per outcome
 * with a fix, or for the transcript with the first call and reason text behind it. Absent unless the run resumed.
 */
function resumeLines(
  resume: Readonly<Partial<Record<ResumeOutcomeKey, number>>>,
  examples: Readonly<Partial<Record<ResumeOutcomeKey, string>>>,
  trust: ResumeTrustOutcome | undefined,
): string[] {
  const outcomes = RESUME_OUTCOME_KEYS.flatMap((key) => {
    const count = resume[key] ?? 0;
    return count > 0 ? [{ key, count }] : [];
  });
  if (outcomes.length === 0) return [];
  const replayed = resume.replayed ?? 0;
  const live = outcomes.filter(({ key }) => key !== "replayed");
  const liveCount = live.reduce((sum, { count }) => sum + count, 0);
  const head = `Resume: ${replayed} of ${replayed + liveCount} agent calls replayed${
    liveCount > 0 ? `; ${liveCount} ran live (${live.map(({ key, count }) => `${key} ×${count}`).join(", ")})` : ""
  }`;
  return [
    head,
    ...live.flatMap(({ key, count }) => {
      const example = examples[key];
      // A run that asked for resumeTrust skips unverified calls only when it was not applied, as its own line says.
      const fix = key === "unverified-skipped" && trust !== undefined && trust !== "applied"
        ? "resumeTrust was requested but not applied; the Resume trust line says why"
        : RESUME_OUTCOME_FIXES[key];
      if (example === undefined && fix === undefined) return [];
      return [`- ${key} ×${count}${example === undefined ? "" : ` (${firstLine(example)})`}${fix === undefined ? "" : `: ${fix}`}`];
    }),
  ];
}

/** `Budget: 20k of 100k output tokens reserved for reserve: true agents`. */
function budgetLine(budget: RunBudgetReservation): string {
  return `Budget: ${formatCount(budget.reserved)} of ${formatCount(budget.total)} output tokens reserved for reserve: true agents`;
}

/**
 * `Provider usage limit: anthropic reached a usage window, so the run started no new agents after it (resets
 * 2026-07-17T15:00:00.000Z)`. The resume call, timed for the reset, follows the Health block.
 */
function usageLimitLine(limit: RunUsageLimit): string {
  const provider = limit.provider ?? "a provider";
  const reset = limit.resetAt === undefined ? "reset time unknown" : `resets ${new Date(limit.resetAt).toISOString()}`;
  return `Provider usage limit: ${provider} reached a usage window, so the run started no new agents after it (${reset})`;
}

/** `Provider cooldown: anthropic throttled 2× (new agents waited 45s)`, providers joined by `; `. */
function cooldownLine(tallies: readonly ProviderCooldownTally[]): string {
  return `Provider cooldown: ${tallies.map((tally) => {
    const parts = [
      ...(tally.throttles > 0 ? [`throttled ${tally.throttles}×`] : []),
      ...(tally.waitMs > 0 ? [`new agents waited ${formatDuration(tally.waitMs)}`] : []),
    ];
    return `${tally.provider} ${parts.join(", ")}`;
  }).join("; ")}`;
}

/**
 * `Salvaged patches: 2 failed isolated agents' worktree changes were kept (.pi/.workflow-runs/<file>, ...); review
 * one and git apply it to keep its work`. The files go when the run's record is pruned.
 */
function salvagedPatchLine(patches: RunSalvagedPatches): string {
  const agents = patches.count === 1 ? "1 failed isolated agent's" : `${patches.count} failed isolated agents'`;
  const more = patches.count > patches.files.length ? `, … ${patches.count - patches.files.length} more` : "";
  const files = patches.files.map((file) => join(WORKFLOW_RUNS_DIR, file)).join(", ");
  return `Salvaged patches: ${agents} worktree changes were kept (${files}${more}); review one and git apply it to keep its work`;
}

function warningLine(warnings: Readonly<Partial<Record<RunWarningKind, number>>>): string | undefined {
  const parts = RUN_WARNING_KINDS.flatMap((kind) => {
    const count = warnings[kind] ?? 0;
    return count > 0 ? [`${kind} ×${count}`] : [];
  });
  return parts.length === 0 ? undefined : `Warnings: ${parts.join(", ")}`;
}

/**
 * `- default_tools ×12 (find:#, verify:#): <what it cost and the fix>`, one line per kind. Authoring warnings
 * never degrade a run: they say how the next script should differ, not what this run lost.
 */
function authoringLines(
  counts: Readonly<Partial<Record<AuthoringWarningKind, number>>>,
  examples: Readonly<Partial<Record<AuthoringWarningKind, readonly string[]>>>,
): string[] {
  const lines = AUTHORING_WARNING_KINDS.flatMap((kind) => {
    const count = counts[kind] ?? 0;
    if (count <= 0) return [];
    const named = examples[kind] ?? [];
    return [`- ${kind} ×${count}${named.length > 0 ? ` (${named.join(", ")})` : ""}: ${AUTHORING_WARNING_FIXES[kind]}`];
  });
  return lines.length === 0 ? [] : ["Authoring warnings:", ...lines];
}

/**
 * `Time: 4m 12s wall · 38m agent-time · peak 8/8 concurrent · queue wait p95 2m 10s · slowest: synth 3m 2s`, ending
 * `· concurrency 4 throttled this run (…)` when a cap below the default kept agents waiting for a slot. The default
 * is the user's PI_WORKFLOW_CONCURRENCY when set, so only a call's own lower `concurrency` reads as throttling.
 */
function timingLine(timing: RunTimingSnapshot): string {
  const parts = [`${formatDuration(timing.wallMs)} wall`];
  if (timing.agentMs > 0) parts.push(`${formatDuration(timing.agentMs)} agent-time`);
  if (timing.peakConcurrency > 0) parts.push(`peak ${timing.peakConcurrency}/${timing.concurrencyCap} concurrent`);
  if (timing.queueWaitP95Ms > 0) parts.push(`queue wait p95 ${formatDuration(timing.queueWaitP95Ms)}`);
  if (timing.slowestAgents.length > 0) {
    parts.push(`slowest: ${timing.slowestAgents.map((agent) => `${agent.label} ${formatDuration(agent.durationMs)}`).join(", ")}`);
  }
  const waitShare = slotWaitShare(timing);
  if (timing.concurrencyCap < configuredConcurrency() && waitShare > THROTTLED_WAIT_SHARE) {
    parts.push(`concurrency ${timing.concurrencyCap} throttled this run (${Math.round(waitShare * 100)}% of agent time waiting for a slot)`);
  }
  return `Time: ${parts.join(" · ")}`;
}

/** The share of agents' time from queued to done spent waiting for a concurrency slot; 0 when the wait was not kept. */
function slotWaitShare(timing: RunTimingSnapshot): number {
  const wait = timing.queueWaitMs ?? 0;
  return wait > 0 ? wait / (wait + timing.agentMs) : 0;
}

/**
 * How log lines begin that repeat what the result already shows: the run id (in its Run/Run ID line), and the
 * failures, script errors and authoring warnings this block lists. What remains is mostly the script's own log().
 */
function repeatedLogPrefixes(failed: readonly FailedRow[], diagnostics: RunHealthDiagnostics | undefined): string[] {
  const authoring = Object.values(diagnostics?.authoring ?? {}).some((count) => (count ?? 0) > 0);
  return [
    RUN_ID_LOG_PREFIX,
    ...(authoring ? [AUTHORING_WARNING_LOG_PREFIX] : []),
    // Only the failures listed above; a failure folded into "… N more failed" keeps its log line and message.
    ...failed.slice(0, MAX_FAILURE_LINES).map(({ row }) => `${row.label} failed: `),
    // A fan-out rejected for its arguments has no slots, and its log line says so.
    ...(diagnostics?.scriptErrors ?? []).map((site) => site.indexes.length > 0
      ? `${describeScriptErrorSite(site)} threw `
      : `${site.workflow === undefined ? "" : `${site.workflow}: `}${site.kind} call rejected: `),
  ];
}

function logLines(logs: readonly string[], repeated: readonly string[]): string[] {
  const recent = logs.filter((line) => !repeated.some((prefix) => line.startsWith(prefix))).slice(-MAX_LOG_LINES);
  return recent.length === 0 ? [] : [`Recent log (last ${recent.length}):`, ...recent.map((line) => `  ${firstLine(line)}`)];
}

function plural(count: number | undefined, noun: string): string | undefined {
  if (count === undefined || count <= 0) return undefined;
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function firstLine(text: string): string {
  return truncateText((text.split(/\r?\n/, 1)[0] ?? "").trim(), MAX_MESSAGE_LENGTH);
}

/** What the exact next call needs to know about a run. */
export interface WorkflowRecoveryTarget {
  readonly runId: string;
  readonly name: string;
  /** A run of an inline script (`script` or `scriptPath`), resumed from its persisted copy; else a run by name. */
  readonly inline: boolean;
  readonly scriptPersisted: boolean;
  /** Whether the run had args; undefined when a record written before it was kept does not say. */
  readonly argumentsPresent?: boolean;
  /**
   * The run's args verified as a resume verifies them: kept beside its record under this install's seal and
   * unchanged since, so a resume that passes none reuses them.
   */
  readonly argumentsSealed?: boolean;
  /** Why args the run's record says it kept did not verify, as `readSealedWorkflowRunArgs` words it; absent otherwise. */
  readonly argumentsUnverified?: string;
  /** Runs whose results the run read through `inputFromRun`, which the call passes again. */
  readonly chainedFrom?: readonly string[];
}

/** What a resume from a run would replay: its journaled calls, with `resumeTrust` only its unverified ones, or nothing. */
export type ResumeReplay = "journaled" | "trusted" | "none";

export function resumeReplay(counts: Readonly<Partial<RunDiagnosticCounts>> | undefined): ResumeReplay {
  const journaled = counts?.journaledCalls;
  // A record written before calls were counted does not say, so a resume may still replay.
  if (journaled === undefined || journaled > 0) return "journaled";
  return (counts?.unverifiedCalls ?? 0) > 0 ? "trusted" : "none";
}

/**
 * The exact call that recovers a failed or degraded run, and what it must get past first: script errors need a
 * fix, calls the script left running an await, a sub-workflow allotment's refusals a larger allotment, and a runaway
 * loop a round cap (all script edits), the run's own refusals a larger budget or agent limit, and a usage-limit pause
 * the time it lifts.
 * The call resumes the run only when that replays something, with `resumeTrust` when only unverified calls would;
 * otherwise it runs the workflow again. Unverified calls beside journaled ones get their own line, since trust needs
 * the user's consent. A resume reuses the args a run sealed; any other call names them as the ones to pass again.
 */
export function formatRecoveryHint(
  target: WorkflowRecoveryTarget,
  counts?: Readonly<Partial<RunDiagnosticCounts>>,
  pause?: { readonly nextEligibleAt: number },
  warnings?: Readonly<Partial<Record<RunWarningKind, number>>>,
): string[] {
  const replay = resumeReplay(counts);
  const resuming = replay !== "none";
  const unverified = counts?.unverifiedCalls ?? 0;
  const chainedFrom = target.chainedFrom ?? [];
  const refusedBudget = counts?.refusedBudget ?? 0;
  const stoppedAtBudget = counts?.stoppedAtBudget ?? 0;
  const refusedLimit = counts?.refusedLimit ?? 0;
  const refusedUsageLimit = counts?.refusedUsageLimit ?? 0;
  const refusedAllotment = counts?.refusedAllotment ?? 0;
  const orphaned = warnings?.orphaned_call ?? 0;
  // A loop the engine stopped made its own refusals: the fix is in the script, not a larger budget or maxAgents.
  const runaway = (warnings?.runaway_loop ?? 0) > 0;
  const scriptPath = join(WORKFLOW_RUNS_DIR, workflowRunScriptFile(target.runId));
  const fix = (counts?.scriptErrors ?? 0) > 0;
  // Script edits the lines before the call ask for; rerunning the script unchanged would repeat what they report.
  const edit = orphaned > 0 || refusedAllotment > 0 || runaway;
  const reusesArgs = resuming && target.argumentsSealed === true && target.argumentsPresent !== false;
  const passArgs = target.argumentsPresent !== false && !reusesArgs;
  const call = (source: string): string => `call workflow { ${[
    source,
    ...(resuming ? [`resumeFromRunId: ${JSON.stringify(target.runId)}`] : []),
    ...(replay === "trusted" ? ['resumeTrust: "unchanged-workspace"'] : []),
    // The same inputFromRun gives the same values, so the calls built from them replay.
    ...(chainedFrom.length === 0 ? [] : [`inputFromRun: ${JSON.stringify(chainedFrom.length === 1 ? chainedFrom[0] : chainedFrom)}`]),
    ...(refusedLimit > 0 && !runaway ? ["maxAgents: <higher than this run's>"] : []),
    ...(passArgs ? [`args: <the same args${target.argumentsPresent === undefined ? ", if any" : ""}>`] : []),
  ].join(", ")} }`;
  const purpose = resuming ? "to resume this run" : "to run it again; a resume would replay nothing";
  const when = pause === undefined ? "" : `after ${new Date(pause.nextEligibleAt).toISOString()}, when the provider usage limit lifts, `;
  // resumeEditedWorkflow needs the user's consent (the workflow tool's guideline), so a Next line never passes it.
  const editedResume = resuming
    ? "; without resumeEditedWorkflow: true an edited script's calls all run live, so add it only if the user accepts reusing unchanged calls after the edit"
    : "";
  const persistedEdits = fix
    ? `fix the script errors in ${scriptPath} (or the sub-workflow script they name)${edit ? " and make the edits above" : ""}, then `
    : edit ? `make the edits above in ${scriptPath}, then ` : "";
  const next = !target.inline
    ? `Next: ${when}${call(`name: ${JSON.stringify(target.name)}`)} ${purpose}.`
    : target.scriptPersisted
      ? `Next: ${when}${persistedEdits}${call(`scriptPath: ${JSON.stringify(scriptPath)}`)} ${purpose}.`
      : fix || edit
        ? `Next: ${when}the script was not persisted, so ${fix ? `fix its script errors${edit ? " and make the edits above" : ""}` : "make the edits above"}, then ${call(`script: <the ${fix ? "fixed" : "edited"} script>`)} ${purpose}${editedResume}.`
        : `Next: ${when}the script was not persisted, so ${call("script: <the same script>")} ${purpose}${editedResume}.`;
  const before = resuming ? "Before resuming" : "Before running it again";
  const lines: string[] = [];
  if (orphaned > 0) {
    const calls = orphaned === 1 ? "1 agent call was" : `${orphaned} agent calls were`;
    lines.push(`${before}: ${calls} still running when the script returned, so ${orphaned === 1 ? "it" : "they"} stopped without a result; await every call in the script (api.parallel or api.pipeline, not forEach(async ...)).`);
  }
  if (runaway) {
    // Refusals end with the limit that made them; a loop nothing refused retries a call that can never start an agent.
    const refused = refusedLimit + refusedBudget + refusedAllotment + refusedUsageLimit > 0;
    lines.push(`${before}: the script looped on calls that started no agent, so the engine stopped it as a runaway loop; give every loop a round cap that does not depend on agent results, and ${refused
      ? "end it when api.agents.remaining() or api.budget.remaining() runs out"
      : "fix the call it repeats (a failed agent's or script error's message says what is wrong) or end the loop when its work list is empty"}.`);
  }
  if (refusedAllotment > 0 && !runaway) {
    lines.push(`${before}: sub-workflow allotments refused ${plural(refusedAllotment, "call")}; raise the budget or maxAgents the script passes to api.workflow(ref, args, { budget, maxAgents }), since the run's own budget and maxAgents did not refuse them.`);
  }
  if (refusedBudget + stoppedAtBudget > 0 && !runaway) {
    const spends = resuming ? "a resume spends it again on every call that does not replay" : "a rerun spends it again on every call";
    const hit = [
      ...(refusedBudget > 0 ? [`refused ${plural(refusedBudget, "call")}`] : []),
      ...(stoppedAtBudget > 0 ? [`stopped ${plural(stoppedAtBudget, "running agent")}`] : []),
    ].join(" and ");
    lines.push(`${before}: the output budget ${hit}, and ${spends}; ask the user to raise it (a larger +N token in their message).`);
  }
  if (refusedLimit > 0 && !runaway) {
    lines.push(`${before}: the agent limit refused ${plural(refusedLimit, "call")}; pass a higher maxAgents${resuming ? " (replayed calls do not count against it)" : ""}.`);
  }
  if (refusedUsageLimit > 0 && pause === undefined) {
    lines.push(`${before}: a provider usage limit stopped ${plural(refusedUsageLimit, "call")} and its reset time is unknown; wait until it lifts.`);
  }
  lines.push(next);
  if (replay === "trusted") {
    // Declining trust must not lose the args a resume reuses, so a run that kept them keeps resumeFromRunId.
    lines.push(reusesArgs
      ? "Set resumeTrust only if the user accepts reusing results the engine cannot verify; without it, leave out only resumeTrust: nothing replays, but the call still reuses the args this run kept."
      : "Set resumeTrust only if the user accepts reusing results the engine cannot verify; without it, leave out resumeFromRunId too, since nothing else would replay.");
  } else if (resuming && unverified > 0) {
    lines.push(`Add resumeTrust: "unchanged-workspace" only if the user accepts reusing results the engine cannot verify: without it, ${plural(unverified, "unverified call")} ${unverified === 1 ? "runs" : "run"} live, and calls whose prompts embed their results usually miss the journal too.`);
  }
  if (passArgs) {
    const why = target.argumentsSealed === true
      ? "a call without resumeFromRunId does not reuse them"
      : target.argumentsUnverified === undefined ? "this run did not keep them" : `this run kept them, but ${target.argumentsUnverified}`;
    lines.push(`Pass the same args again: ${why}${resuming ? ", and a call whose prompt changes misses the journal" : ""}.`);
  } else if (reusesArgs) {
    lines.push("Leave out args: the resume reuses the args this run kept.");
  }
  return lines;
}
