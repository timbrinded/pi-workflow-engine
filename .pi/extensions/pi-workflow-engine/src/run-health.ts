import { join } from "node:path";
import { AUTHORING_WARNING_FIXES, AUTHORING_WARNING_KINDS, type AuthoringWarningKind } from "./authoring-warnings.ts";
import type { AgentErrorCode } from "./error-codes.ts";
import { WORKFLOW_RUNS_DIR } from "./journal.ts";
import { configuredConcurrency } from "./options.ts";
import type { AgentRowSnapshot, WorkflowProgressSnapshot } from "./progress-types.ts";
import { RESUME_OUTCOME_FIXES, RESUME_OUTCOME_KEYS, type ResumeOutcomeKey } from "./resume-accounting.ts";
import { describeResumeTrust, type ResumeTrustOutcome } from "./resume-trust.ts";
import {
  describeScriptErrorSite,
  RUN_WARNING_KINDS,
  scriptName,
  type RunDiagnosticCounts,
  type RunTimingSnapshot,
  type RunWarningKind,
  type ScriptErrorExample,
  type ScriptErrorSite,
  type ScriptLineQuoter,
  type UnpoliciedCalls,
} from "./run-diagnostics.ts";
import { truncateText } from "./text.ts";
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
  const warnings = warningLine(diagnostics?.warnings ?? {});
  if (warnings !== undefined) lines.push(warnings);
  lines.push(...authoringLines(diagnostics?.authoring ?? {}, transcript ? diagnostics?.authoringExamples ?? {} : {}));
  if (diagnostics?.timing !== undefined) lines.push(timingLine(diagnostics.timing));
  if (transcript && options.live !== true && (options.runFailed === true || isDegraded(tally, diagnostics?.counts ?? {}))) {
    lines.push(...logLines(snapshot.logs));
  }
  return lines;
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
  return tally.failed.length + tally.skipped + tally.stopped + tally.unfinished + tally.refusedBudget + tally.refusedLimit > 0
    || [
      counts.refusedBudget,
      counts.refusedLimit,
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
      // A row from a record written before rows kept codes still failed, for an unknown reason.
      else failed.push({ row, phase: phase.title, code: row.errorCode ?? "error" });
    }
  }
  return { total, done, skipped, stopped, unfinished, failed, refusedBudget, refusedLimit };
}

/**
 * The `Health:` line's parts, zero parts left out. Refusals before an agent was queued have no row, so the
 * diagnostics count wins over the rows that carry a refusal code.
 */
function healthParts(tally: RowTally, counts: Readonly<Partial<RunDiagnosticCounts>>, live: boolean): string[] {
  const parts = [tally.total === 0 ? (live ? "no agents yet" : "no agents ran") : `${tally.done}/${tally.total} agents ok`];
  if (tally.failed.length > 0) parts.push(`${tally.failed.length} failed (${formatCodeCounts(tally.failed)})`);
  if (tally.skipped > 0) parts.push(`${tally.skipped} skipped`);
  if (tally.stopped > 0) parts.push(`${tally.stopped} stopped`);
  if (tally.unfinished > 0) parts.push(`${tally.unfinished} ${live ? "in progress" : "unfinished"}`);
  const refused = formatRefusals(
    Math.max(tally.refusedBudget, counts.refusedBudget ?? 0),
    Math.max(tally.refusedLimit, counts.refusedLimit ?? 0),
  );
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

function formatRefusals(budget: number, limit: number): string | undefined {
  if (budget > 0 && limit > 0) return `${budget + limit} refused (${budget} budget, ${limit} limit)`;
  if (budget > 0) return `${budget} refused (budget)`;
  if (limit > 0) return `${limit} refused (limit)`;
  return undefined;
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

function logLines(logs: readonly string[]): string[] {
  const recent = logs.slice(-MAX_LOG_LINES);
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
  /** The run kept its args beside its record under its seal, so a resume that passes none reuses them. */
  readonly argumentsSealed?: boolean;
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
 * fix, refusals a larger budget or agent limit, and a usage-limit pause the time it lifts. The call resumes the
 * run only when that replays something, with `resumeTrust` when only unverified calls would; otherwise it runs
 * the workflow again. Unverified calls beside journaled ones get their own line, since trust needs the user's
 * consent. A resume reuses the args a run sealed; any other call names them as the ones to pass again.
 */
export function formatRecoveryHint(
  target: WorkflowRecoveryTarget,
  counts?: Readonly<Partial<RunDiagnosticCounts>>,
  pause?: { readonly nextEligibleAt: number },
): string[] {
  const replay = resumeReplay(counts);
  const resuming = replay !== "none";
  const unverified = counts?.unverifiedCalls ?? 0;
  const chainedFrom = target.chainedFrom ?? [];
  const refusedBudget = counts?.refusedBudget ?? 0;
  const refusedLimit = counts?.refusedLimit ?? 0;
  const scriptPath = join(WORKFLOW_RUNS_DIR, workflowRunScriptFile(target.runId));
  const fix = (counts?.scriptErrors ?? 0) > 0;
  const reusesArgs = resuming && target.argumentsSealed === true && target.argumentsPresent !== false;
  const passArgs = target.argumentsPresent !== false && !reusesArgs;
  const call = (source: string, edited = false): string => `call workflow { ${[
    source,
    ...(resuming ? [`resumeFromRunId: ${JSON.stringify(target.runId)}`] : []),
    ...(replay === "trusted" ? ['resumeTrust: "unchanged-workspace"'] : []),
    // The same inputFromRun gives the same values, so the calls built from them replay.
    ...(chainedFrom.length === 0 ? [] : [`inputFromRun: ${JSON.stringify(chainedFrom.length === 1 ? chainedFrom[0] : chainedFrom)}`]),
    ...(edited && resuming ? ["resumeEditedWorkflow: true"] : []),
    ...(refusedLimit > 0 ? ["maxAgents: <higher than this run's>"] : []),
    ...(passArgs ? [`args: <the same args${target.argumentsPresent === undefined ? ", if any" : ""}>`] : []),
  ].join(", ")} }`;
  const purpose = resuming ? "to resume this run" : "to run it again; a resume would replay nothing";
  const when = pause === undefined ? "" : `after ${new Date(pause.nextEligibleAt).toISOString()}, when the provider usage limit lifts, `;
  const next = !target.inline
    ? `Next: ${when}${call(`name: ${JSON.stringify(target.name)}`)} ${purpose}.`
    : target.scriptPersisted
      ? `Next: ${when}${fix ? `fix the script errors in ${scriptPath} (or the sub-workflow script they name), then ` : ""}${call(`scriptPath: ${JSON.stringify(scriptPath)}`)} ${purpose}.`
      : fix
        ? `Next: ${when}the script was not persisted, so fix its script errors, then ${call("script: <the fixed script>", true)} ${purpose}.`
        : `Next: ${when}the script was not persisted, so ${call("script: <the same script>")} ${purpose}${resuming ? ", with resumeEditedWorkflow: true if you edit it" : ""}.`;
  const before = resuming ? "Before resuming" : "Before running it again";
  const lines: string[] = [];
  if (refusedBudget > 0) {
    const spends = resuming ? "a resume spends it again on every call that does not replay" : "a rerun spends it again on every call";
    lines.push(`${before}: the output budget refused ${plural(refusedBudget, "call")}, and ${spends}; ask the user to raise it (a larger +N token in their message).`);
  }
  if (refusedLimit > 0) {
    lines.push(`${before}: the agent limit refused ${plural(refusedLimit, "call")}; pass a higher maxAgents${resuming ? " (replayed calls do not count against it)" : ""}.`);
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
    const why = target.argumentsSealed === true ? "a call without resumeFromRunId does not reuse them" : "this run did not keep them";
    lines.push(`Pass the same args again: ${why}${resuming ? ", and a call whose prompt changes misses the journal" : ""}.`);
  } else if (reusesArgs) {
    lines.push("Leave out args: the resume reuses the args this run kept.");
  }
  return lines;
}
