import { captureRepositoryMutationGuard, MUTATION_GUARD_NON_GIT_REASON } from "./resume-context.ts";

/** The `resumeTrust` a run may request: replay unverified entries while the workspace is unchanged. */
export type WorkflowResumeTrust = "unchanged-workspace";

/**
 * What a run that asked for `resumeTrust` found at its start. A fixed vocabulary, so a run record keeps it:
 * - `applied`: the workspace matches the resumed run's end-of-run fingerprint, so its unverified entries replay.
 * - `workspace-changed`: it does not, so they run live.
 * - `no-fingerprint`: the resumed run kept none: it journaled no unverified call, ran outside a Git work tree, or
 *   has no record.
 * - `unverifiable`: the current workspace could not be fingerprinted.
 */
export const RESUME_TRUST_OUTCOMES = ["applied", "workspace-changed", "no-fingerprint", "unverifiable"] as const;

export type ResumeTrustOutcome = (typeof RESUME_TRUST_OUTCOMES)[number];

/** An outcome, and for the transcript only, why the fingerprint could not be captured. */
export interface ResumeTrustResolution {
  readonly outcome: ResumeTrustOutcome;
  readonly detail?: string;
}

const RESUME_TRUST_DESCRIPTIONS: Readonly<Record<ResumeTrustOutcome, string>> = {
  applied: "applied: the workspace is unchanged since the resumed run ended, so its unverified results replay",
  "workspace-changed": "not applied: the workspace changed since the resumed run ended, so its unverified calls run live",
  "no-fingerprint": "not applied: the resumed run kept no end-of-run workspace fingerprint, so no unverified call replays",
  unverifiable: "not applied: the workspace could not be fingerprinted, so unverified calls run live",
};

export function isResumeTrustOutcome(value: unknown): value is ResumeTrustOutcome {
  return RESUME_TRUST_OUTCOMES.some((outcome) => outcome === value);
}

/** `applied: …` or `not applied: <why>`, for the Health block and the run log. */
export function describeResumeTrust(outcome: ResumeTrustOutcome): string {
  return RESUME_TRUST_DESCRIPTIONS[outcome];
}

/**
 * A hash of the Git-visible workspace: HEAD, the index, and tracked and untracked file contents, without the
 * runs directory; or why it cannot be taken: outside a Git work tree, in one Git-visible replay cannot bind
 * (tracked symbolic links, submodules), or when the state cannot be read.
 */
export async function captureWorkspaceFingerprint(
  cwd: string,
  signal?: AbortSignal,
): Promise<{ readonly kind: "verified"; readonly fingerprint: string } | { readonly kind: "unverifiable"; readonly reason: string }> {
  const capture = await captureRepositoryMutationGuard(cwd, signal);
  if (capture.kind === "verified") return capture;
  return { kind: "unverifiable", reason: capture.reason === MUTATION_GUARD_NON_GIT_REASON ? "not a Git work tree" : capture.reason };
}

/** Compare the workspace now with the resumed run's end-of-run fingerprint, once, before any agent runs. */
export async function resolveResumeTrust(
  cwd: string,
  priorFingerprint: string | undefined,
  signal?: AbortSignal,
): Promise<ResumeTrustResolution> {
  if (priorFingerprint === undefined) return { outcome: "no-fingerprint" };
  const current = await captureRepositoryMutationGuard(cwd, signal);
  if (current.kind === "unverifiable") return { outcome: "unverifiable", detail: current.reason };
  return { outcome: current.fingerprint === priorFingerprint ? "applied" : "workspace-changed" };
}
