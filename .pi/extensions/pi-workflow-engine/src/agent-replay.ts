import type { Skill } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { captureAgentSkillIdentities, extractSkillSelectorsFromText } from "./agent-skills.ts";
import type { AgentExecutionOptions, AgentRunnerSession, RunContext } from "./agent-runner-types.ts";
import { captureEffectiveAgentSessionIdentity } from "./agent-session-identity.ts";
import { isRecord } from "./guards.ts";
import { FINAL_TOOL } from "./agent-session.ts";
import type { AgentWorkspace, IsolatedAgentWorkspace } from "./agent-workspace.ts";
import { captureAgentJournalKey, type JournalEntryLabel } from "./journal.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import {
  captureRepositoryMutationGuard,
  captureIsolatedRepositoryContext,
  captureRepositoryResumeContext,
  repositoryMismatchReason,
  resumeContextMismatchReason,
  type AgentResumeBaseContext,
  type AgentResumeContext,
  type RepositoryResumeContext,
  type VerifiedRepositoryResumeContext,
  type VerifiedWorkflowResumeContext,
} from "./resume-context.ts";

export type AgentReplayPlan =
  | { readonly kind: "off" }
  | { readonly kind: "disabled"; readonly reason: string }
  | { readonly kind: "shared"; readonly key: string; readonly additionalInputs: readonly string[] }
  | { readonly kind: "isolated"; readonly key: string };

/** An enabled replay plan with its main-workspace evidence: isolated replays carry the mutation guard taken before setup. */
export type ArmedReplayPlan =
  | Extract<AgentReplayPlan, { readonly kind: "shared" }>
  | (Extract<AgentReplayPlan, { readonly kind: "isolated" }> & { readonly mutationGuard: string });

/** An armed replay plan plus the resume identity captured for one attempt. */
export type AgentReplayContract = ArmedReplayPlan & { readonly identity: AgentResumeContext };

export type AgentAttemptResult =
  | { readonly kind: "cache-hit"; readonly result: unknown; readonly contract: AgentReplayContract }
  | { readonly kind: "live-recordable"; readonly result: unknown; readonly contract: AgentReplayContract }
  | { readonly kind: "live-unrecordable"; readonly result: unknown };

export type AgentAttemptSettlement =
  | { readonly kind: "done"; readonly result: unknown }
  | { readonly kind: "retry-live" };

type ReplayIdentityCapture =
  | { readonly kind: "verified"; readonly identity: AgentResumeContext }
  | { readonly kind: "unverifiable"; readonly reason: string };

const INACCESSIBLE_REPOSITORY_CONTEXT: VerifiedRepositoryResumeContext = {
  kind: "verified",
  state: "inaccessible",
  workingTreeFingerprint: "no-workspace-capability",
};

export function createAgentReplayPlan(
  prompt: string,
  opts: AgentExecutionOptions,
): AgentReplayPlan {
  if (opts.resume !== undefined && opts.resume !== "read-only" && opts.resume !== "off") {
    return { kind: "disabled", reason: "resume policy must be read-only or off" };
  }
  const isolated = opts.isolation === "worktree";
  if (opts.resume === "off" || (!isolated && opts.resume !== "read-only")) return { kind: "off" };
  const additionalInputs = inspectResumeInputs(opts);
  if (typeof additionalInputs === "string") return { kind: "disabled", reason: additionalInputs };
  const capture = captureAgentJournalKey(prompt, opts, opts.worktreeBaseline);
  if (capture.kind === "unverifiable") return { kind: "disabled", reason: capture.reason };
  return isolated
    ? { kind: "isolated", key: capture.key }
    : { kind: "shared", key: capture.key, additionalInputs };
}

export function isReplayEnabled(
  replay: AgentReplayPlan,
): replay is Extract<AgentReplayPlan, { readonly kind: "shared" | "isolated" }> {
  return replay.kind === "shared" || replay.kind === "isolated";
}

export async function captureSharedRepositoryBeforeSetup(
  rc: RunContext,
  prompt: string,
  opts: AgentExecutionOptions,
  replay: Extract<AgentReplayPlan, { readonly kind: "shared" }>,
): Promise<RepositoryResumeContext> {
  if (declaresNoWorkspaceCapability(prompt, opts)) return INACCESSIBLE_REPOSITORY_CONTEXT;
  return await captureRepositoryResumeContext(rc.cwd, replay.additionalInputs, rc.signal);
}

export async function captureIsolatedRepositoryAfterSetup(
  rc: RunContext,
  prompt: string,
  opts: AgentExecutionOptions,
  workspace: IsolatedAgentWorkspace,
): Promise<RepositoryResumeContext> {
  if (declaresNoWorkspaceCapability(prompt, opts)) return INACCESSIBLE_REPOSITORY_CONTEXT;
  return await captureIsolatedRepositoryContext(workspace.cwd, workspace.baselineOid, rc.signal);
}

export async function captureReplayIdentity(input: {
  readonly rc: RunContext;
  readonly base: AgentResumeBaseContext;
  readonly repository: RepositoryResumeContext;
  readonly selectedSkills: readonly Skill[];
  readonly session: AgentRunnerSession;
  readonly sessionCwd: string;
}): Promise<ReplayIdentityCapture> {
  if (input.repository.kind === "unverifiable") return input.repository;
  if (input.base.workflow.kind === "unverifiable") return input.base.workflow;
  return await captureVerifiedReplayIdentity({
    ...input,
    repository: input.repository,
    workflow: input.base.workflow,
  });
}

export async function lookupReplayResult(input: {
  readonly rc: RunContext;
  readonly key: string;
  readonly identity: AgentResumeContext;
  readonly opts: AgentExecutionOptions;
  readonly workspace: AgentWorkspace;
}): Promise<{ readonly hit: true; readonly result: unknown } | { readonly hit: false; readonly reason?: string }> {
  const cached = input.rc.journal.lookup(input.key, input.identity, {
    allowWorkflowSourceMismatch: input.rc.resumeEditedWorkflow,
  });
  if (!cached.hit) return cached;
  const validation = await validateCachedResult(cached.value, input.opts, input.rc, input.workspace);
  return validation.ok
    ? { hit: true, result: cached.value }
    : { hit: false, reason: validation.reason };
}

export async function validateReplayIdentity(input: {
  readonly rc: RunContext;
  readonly contract: AgentReplayContract;
  readonly selectedSkills: readonly Skill[];
  readonly session: AgentRunnerSession;
  readonly sessionCwd: string;
  readonly workspace: AgentWorkspace;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const { identity } = input.contract;
  const repository = identity.repository.state === "inaccessible"
    ? INACCESSIBLE_REPOSITORY_CONTEXT
    : await captureCurrentRepository(input.rc, input.contract, input.workspace);
  if (repository.kind === "unverifiable") return { ok: false, reason: repository.reason };

  const current = await captureVerifiedReplayIdentity({
    rc: input.rc,
    repository,
    workflow: identity.workflow,
    selectedSkills: input.selectedSkills,
    session: input.session,
    sessionCwd: input.sessionCwd,
  });
  if (current.kind === "unverifiable") return { ok: false, reason: current.reason };
  const mismatch = resumeContextMismatchReason(identity, current.identity, {
    allowWorkflowSourceMismatch: input.rc.resumeEditedWorkflow,
  });
  return mismatch ? { ok: false, reason: mismatch } : { ok: true };
}

export async function settleAgentAttempt(input: {
  readonly rc: RunContext;
  readonly label: string;
  readonly phase: string;
  readonly outcome: AgentAttemptResult;
}): Promise<AgentAttemptSettlement> {
  const { rc, label, phase, outcome } = input;
  if (outcome.kind === "live-unrecordable") {
    recordAgentResultSource(rc, "live");
    rc.diagnostics.recordCompletedCall(false);
    return { kind: "done", result: outcome.result };
  }

  const { contract } = outcome;
  const repository = await validateRepositoryAfterCleanup(rc, contract);
  if (!repository.ok) {
    if (outcome.kind === "cache-hit") {
      rc.progress.log(`${label}: cached result invalidated after cleanup (${repository.reason})`);
      rc.diagnostics.warn("replay_invalidated");
      return { kind: "retry-live" };
    }
    rc.progress.log(`${label}: read-only resume contract was not recorded (${repository.reason})`);
    rc.diagnostics.warn("replay_unrecorded");
    rc.diagnostics.recordCompletedCall(false);
    return { kind: "done", result: outcome.result };
  }

  rc.diagnostics.recordCompletedCall(await recordJournalResult(rc, { label, phase }, contract.key, outcome.result, contract.identity));
  if (outcome.kind === "cache-hit") {
    rc.progress.log(`${label}: using cached result from workflow journal`);
    rc.perf.counter("agent.cache_hit");
    recordAgentResultSource(rc, "cached");
  } else {
    recordAgentResultSource(rc, "live");
  }
  return { kind: "done", result: outcome.result };
}

function recordAgentResultSource(rc: RunContext, source: "cached" | "live"): void {
  if (!rc.resumeEditedWorkflow) return;
  rc.progress.event({
    type: "counter_delta",
    key: `resume.${source}`,
    label: source === "cached" ? "Cached agents" : "Live agents",
    delta: 1,
  });
}

async function captureVerifiedReplayIdentity(input: {
  readonly rc: RunContext;
  readonly repository: VerifiedRepositoryResumeContext;
  readonly workflow: VerifiedWorkflowResumeContext;
  readonly selectedSkills: readonly Skill[];
  readonly session: AgentRunnerSession;
  readonly sessionCwd: string;
}): Promise<ReplayIdentityCapture> {
  const [skills, effectiveSession] = await Promise.all([
    captureAgentSkillIdentities(input.selectedSkills, {
      sessionCwd: input.sessionCwd,
      workspaceRoot: input.rc.cwd,
      signal: input.rc.signal,
    }),
    captureEffectiveAgentSessionIdentity(input.session, {
      sessionCwd: input.sessionCwd,
      workspaceRoot: input.rc.cwd,
      signal: input.rc.signal,
    }),
  ]);
  if (skills.kind === "unverifiable") return skills;
  if (effectiveSession.kind === "unverifiable") return effectiveSession;
  if (
    input.repository.state === "inaccessible" &&
    (skills.skills.length > 0 || effectiveSession.identity.tools.some((tool) => tool.name !== FINAL_TOOL))
  ) {
    return { kind: "unverifiable", reason: "session unexpectedly retained workspace-observing capabilities" };
  }
  return {
    kind: "verified",
    identity: {
      workflow: input.workflow,
      repository: input.repository,
      session: effectiveSession.identity,
      skills: skills.skills,
    },
  };
}

async function validateCachedResult(
  value: unknown,
  opts: AgentExecutionOptions,
  rc: RunContext,
  workspace: AgentWorkspace,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  let result: unknown;
  if (opts.isolation === "worktree") {
    const isolated = isolatedCachedResult(value);
    if (!isolated.ok) return isolated;
    const patch = await rc.worktrees.validatePatch(workspace.cwd, isolated.wrapper, rc.signal);
    if (!patch.ok) {
      return {
        ok: false,
        reason: `cached isolated patch does not apply to the current baseline (${patch.error})`,
      };
    }
    result = isolated.wrapper.result;
  } else {
    result = value;
  }
  if (!opts.schema) {
    return typeof result === "string"
      ? { ok: true }
      : { ok: false, reason: "cached text result is not a string" };
  }
  try {
    return Value.Check(opts.schema, result)
      ? { ok: true }
      : { ok: false, reason: "cached structured result does not match the current schema" };
  } catch (error) {
    return { ok: false, reason: `cached structured result could not be validated (${unknownErrorMessage(error)})` };
  }
}

function isolatedCachedResult(value: unknown):
  | {
      readonly ok: true;
      readonly wrapper: { readonly result: unknown; readonly patch: string; readonly changed: boolean };
    }
  | { readonly ok: false; readonly reason: string } {
  if (!isRecord(value)) {
    return { ok: false, reason: "cached isolated result is not an object" };
  }
  if (!("result" in value) || typeof value.patch !== "string" || typeof value.changed !== "boolean") {
    return { ok: false, reason: "cached isolated result has an invalid wrapper" };
  }
  const wrapper = { result: value.result, patch: value.patch, changed: value.changed };
  return { ok: true, wrapper };
}

async function validateRepositoryAfterCleanup(
  rc: RunContext,
  contract: AgentReplayContract,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (contract.kind === "isolated") return await validateMutationGuard(rc, contract.mutationGuard);

  const repository = contract.identity.repository.state === "inaccessible"
    ? INACCESSIBLE_REPOSITORY_CONTEXT
    : await captureRepositoryResumeContext(rc.cwd, contract.additionalInputs, rc.signal);
  if (repository.kind === "unverifiable") return { ok: false, reason: repository.reason };
  const mismatch = repositoryMismatchReason(contract.identity.repository, repository);
  return mismatch ? { ok: false, reason: mismatch } : { ok: true };
}

/** Check that the main workspace is unchanged since an isolated replay took its mutation guard. */
export async function validateMutationGuard(
  rc: RunContext,
  mutationGuard: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const current = await captureRepositoryMutationGuard(rc.cwd, rc.signal);
  if (current.kind === "unverifiable") return { ok: false, reason: current.reason };
  return current.fingerprint === mutationGuard
    ? { ok: true }
    : { ok: false, reason: "main workspace changed outside the isolated worktree" };
}

async function captureCurrentRepository(
  rc: RunContext,
  replay: ArmedReplayPlan,
  workspace: AgentWorkspace,
): Promise<RepositoryResumeContext> {
  if (replay.kind === "shared") return await captureRepositoryResumeContext(rc.cwd, replay.additionalInputs, rc.signal);
  if (workspace.kind !== "isolated") {
    return { kind: "unverifiable", reason: "isolated replay lost its isolated workspace baseline" };
  }
  return await captureIsolatedRepositoryContext(workspace.cwd, workspace.baselineOid, rc.signal);
}

/** Whether the result reached the journal, so a resume from this run replays it. */
async function recordJournalResult(
  rc: RunContext,
  call: JournalEntryLabel,
  key: string,
  result: unknown,
  identity: AgentResumeContext,
): Promise<boolean> {
  try {
    const recorded = await rc.journal.record(key, result, identity, call);
    if (recorded.ok) return true;
    rc.progress.log(`${call.label}: workflow journal write failed (${recorded.error}); future resume may be incomplete`);
  } catch (error) {
    rc.progress.log(`${call.label}: workflow journal write failed (${unknownErrorMessage(error)}); future resume may be incomplete`);
  }
  rc.diagnostics.warn("journal_write_failed");
  return false;
}

function declaresNoWorkspaceCapability(prompt: string, opts: AgentExecutionOptions): boolean {
  return (
    opts.tools !== undefined &&
    opts.tools.length === 0 &&
    (opts.toolHints?.length ?? 0) === 0 &&
    // Explicit skills suppress prompt inference, matching resolveAgentSkillRequest.
    (opts.skills !== undefined ? opts.skills.length === 0 : extractSkillSelectorsFromText(prompt).length === 0)
  );
}

function inspectResumeInputs(opts: AgentExecutionOptions): readonly string[] | string {
  try {
    const inputs = opts.resumeInputs;
    if (inputs === undefined) return [];
    if (!Array.isArray(inputs)) return "read-only resume inputs must be an array";
    if (inputs.length > 128) return "read-only resume accepts at most 128 repository inputs";
    const inspected: string[] = [];
    for (let index = 0; index < inputs.length; index++) {
      const value = inputs[index];
      if (typeof value !== "string") return "read-only resume inputs must be strings";
      inspected.push(value);
    }
    return inspected;
  } catch {
    return "read-only resume inputs could not be inspected";
  }
}
