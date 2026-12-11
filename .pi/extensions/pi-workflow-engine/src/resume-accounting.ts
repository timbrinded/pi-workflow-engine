import { AMBIGUOUS_JOURNAL_MATCH_REASON } from "./journal.ts";
import { MUTATION_GUARD_NON_GIT_REASON } from "./resume-context.ts";

/**
 * Why a resumed call ran live instead of replaying, as a fixed class. The engine's reason text can name a
 * repository path or quote git output, so a count or a run record keeps only the class; the transcript keeps
 * the text. Every reason the engine gives that no class names buckets as `unverifiable`.
 */
export const RESUME_REASON_CLASSES = [
  "repository-changed",
  "workflow-changed",
  "runtime-changed",
  "system-prompt-changed",
  "model-changed",
  "thinking-level-changed",
  "tools-changed",
  "skills-changed",
  /** A journaled result no longer fits the call: its schema, text or isolated patch. */
  "result-invalid",
  /** An entry written before the current replay identity existed. */
  "legacy-entry",
  /** The call set `resume: "off"`. */
  "policy-off",
  /** The call's `resume` or `resumeInputs` option is invalid. */
  "invalid-policy",
  /** The work tree holds what read-only replay cannot bind: symbolic links, submodules, unmerged paths. */
  "unsupported-repository",
  /** The call's repository, session, skills or workflow could not be captured, or a reason no other class names. */
  "unverifiable",
] as const;

export type ResumeReasonClass = (typeof RESUME_REASON_CLASSES)[number];

/** How one agent call of a resumed run used the journal it resumes, with the engine's reason text for a live run. */
export type ResumeCallOutcome =
  | { readonly kind: "replayed" }
  /** The resumed run journaled no call with this key: its prompt or options differ, or it was not journaled. */
  | { readonly kind: "live-no-entry" }
  /**
   * The resumed run journaled it unverified, and this run does not trust an unchanged workspace; the reason names
   * what else a trusted resume would need.
   */
  | { readonly kind: "unverified-skipped"; readonly reason?: string }
  /** A journaled result was found but rejected; several matching entries are `ambiguous`. */
  | { readonly kind: "invalidated"; readonly reason: string }
  /** The call could not use the journal at all. */
  | { readonly kind: "disabled"; readonly reason: string };

/** The reason a `resume: "off"` call gives for running live. */
export const RESUME_POLICY_OFF_REASON = 'resume is "off" for this call';

/**
 * A resumed run's outcome keys: what its record counts. A fixed vocabulary built from the reason classes, so a
 * persisted count never carries free text.
 */
export const RESUME_OUTCOME_KEYS = [
  "replayed",
  "live-no-entry",
  "ambiguous",
  "unverified-skipped",
  ...RESUME_REASON_CLASSES.map((reason) => `invalidated:${reason}` as const),
  ...RESUME_REASON_CLASSES.map((reason) => `disabled:${reason}` as const),
] as const;

export type ResumeOutcomeKey = (typeof RESUME_OUTCOME_KEYS)[number];

/** What a host can do about an outcome: static text, safe beside a record's counts. Outcomes with no remedy have none. */
export const RESUME_OUTCOME_FIXES: Readonly<Partial<Record<ResumeOutcomeKey, string>>> = {
  "live-no-entry":
    "no journaled call had the same prompt and options: a prompt built from an upstream call that ran live usually changes, or the resumed run never completed it",
  ambiguous: "several journaled calls match it; give repeated identical calls distinct cacheKey values",
  "unverified-skipped":
    "the resumed run journaled them unverified (no resume policy, or a read-only check that did not hold); if the user accepts reusing them, resumeTrust: \"unchanged-workspace\" replays them while the workspace matches the fingerprint that run kept when it ended",
  "invalidated:workflow-changed": "the workflow source changed; resumeEditedWorkflow: true reuses behaviourally identical calls",
  "disabled:invalid-policy": "resume must be \"read-only\" or \"off\", and resumeInputs an array of at most 128 strings",
};

/** The engine's own reason texts (resume-context.ts, journal.ts, agent-replay.ts) by class. */
const RESUME_REASON_CLASS_BY_TEXT: ReadonlyMap<string, ResumeReasonClass> = new Map([
  ["repository state changed", "repository-changed"],
  ["repository HEAD changed", "repository-changed"],
  ["isolated baseline changed", "repository-changed"],
  ["working tree contents changed", "repository-changed"],
  ["main workspace changed outside the isolated worktree", "repository-changed"],
  ["workflow name changed", "workflow-changed"],
  ["workflow source changed", "workflow-changed"],
  ["coding-agent runtime changed", "runtime-changed"],
  ["effective system prompt changed", "system-prompt-changed"],
  ["effective model changed", "model-changed"],
  ["effective thinking level changed", "thinking-level-changed"],
  ["effective tools or session state changed", "tools-changed"],
  ["resolved skills changed", "skills-changed"],
  ["journal entry predates effective replay identity", "legacy-entry"],
  ["journal entry predates replay contract v2", "legacy-entry"],
  [RESUME_POLICY_OFF_REASON, "policy-off"],
  ["resume policy must be read-only or off", "invalid-policy"],
  [MUTATION_GUARD_NON_GIT_REASON, "unsupported-repository"],
]);

/** Reasons that carry a path, a mode or an error message after a fixed opening. */
const RESUME_REASON_CLASS_BY_PREFIX: readonly (readonly [prefix: string, reason: ResumeReasonClass])[] = [
  ["read-only resume ", "invalid-policy"],
  ["cached ", "result-invalid"],
  ["repository replay does not support ", "unsupported-repository"],
  ["repository replay encountered unsupported ", "unsupported-repository"],
  ["git-visible repository state contains ", "unsupported-repository"],
];

/** Bucket the engine's reason text into its class; text no class names, such as a git failure, is `unverifiable`. */
export function classifyResumeReason(reason: string): ResumeReasonClass {
  const exact = RESUME_REASON_CLASS_BY_TEXT.get(reason);
  if (exact !== undefined) return exact;
  return RESUME_REASON_CLASS_BY_PREFIX.find(([prefix]) => reason.startsWith(prefix))?.[1] ?? "unverifiable";
}

/** The key a call's outcome counts under: several matching journal entries are `ambiguous`, not invalidated. */
export function resumeOutcomeKey(outcome: ResumeCallOutcome): ResumeOutcomeKey {
  switch (outcome.kind) {
    case "invalidated":
      return outcome.reason === AMBIGUOUS_JOURNAL_MATCH_REASON ? "ambiguous" : `invalidated:${classifyResumeReason(outcome.reason)}`;
    case "disabled":
      return `disabled:${classifyResumeReason(outcome.reason)}`;
    default:
      return outcome.kind;
  }
}

export function isResumeOutcomeKey(value: unknown): value is ResumeOutcomeKey {
  return RESUME_OUTCOME_KEYS.some((key) => key === value);
}
