import type { Api, Model } from "@earendil-works/pi-ai";
import { assertWorkflowBudgetAvailable } from "./budget.ts";
import {
  type AgentExecutionOptions,
  type RunContext,
} from "./agent-runner-types.ts";
import {
  captureReplayIdentity,
  captureIsolatedRepositoryAfterSetup,
  captureSharedRepositoryBeforeSetup,
  captureUnverifiedReplayIdentity,
  lookupReplayResult,
  planResumeOutcome,
  unverifiedContract,
  unverifiedEntryOutcome,
  validateMutationGuard,
  validateReplayIdentity,
  type AccountResume,
  type AgentAttemptResult,
  type AgentReplayContract,
  type AgentReplayPlan,
  type ArmedReplayPlan,
  type UnverifiedReplayContract,
} from "./agent-replay.ts";
import type { AgentLifecycle } from "./agent-lifecycle.ts";
import { salvageFailedAgent } from "./agent-salvage.ts";
import { openAgentSession, promptAgentSession, type AgentSessionHandle } from "./agent-session.ts";
import { abortReason } from "./cancellation.ts";
import { createAgentWorkspace, type AgentWorkspace } from "./agent-workspace.ts";
import type { ResumeCallOutcome } from "./resume-accounting.ts";
import type { AgentResumeBaseContext, RepositoryResumeContext } from "./resume-context.ts";
import { captureRepositoryMutationGuard } from "./resume-context.ts";

/** Execute one fully bracketed workspace/session attempt. Cleanup always precedes settlement. */
export async function executeAgentAttempt(input: {
  readonly rc: RunContext;
  readonly prompt: string;
  readonly opts: AgentExecutionOptions;
  readonly resumeBaseContext: AgentResumeBaseContext;
  readonly model: Model<Api> | undefined;
  readonly replay: AgentReplayPlan;
  readonly label: string;
  readonly rowId: number;
  readonly phase: string;
  readonly admitLiveAgent: () => void;
  /** Accounts why the call runs live, once it is admitted; see {@link AccountResume}. */
  readonly accountResume: AccountResume;
  readonly lifecycle?: AgentLifecycle;
  /** The run's signal, beside the agent's own in `rc`: once it aborts, a failed agent's work is not salvaged. */
  readonly runSignal?: AbortSignal;
  /** A failure the caller retries is not final, so nothing is salvaged from it. */
  readonly willRetry?: (error: unknown) => boolean;
}): Promise<AgentAttemptResult> {
  const { rc, prompt, opts, resumeBaseContext, model, replay, label, rowId, phase, admitLiveAgent, accountResume, lifecycle } = input;
  // Why the call runs live if it does: each replay check below that fails says so.
  let resume: ResumeCallOutcome = planResumeOutcome(replay, opts);
  let armed: ArmedReplayPlan | undefined;
  let repositoryBefore: RepositoryResumeContext | undefined;
  if (replay.kind === "isolated") {
    const mutationGuard = await captureRepositoryMutationGuard(rc.cwd, rc.signal);
    if (mutationGuard.kind === "verified") armed = { ...replay, mutationGuard: mutationGuard.fingerprint };
    else {
      rc.progress.log(`${label}: resume disabled for this call (${mutationGuard.reason})`);
      rc.diagnostics.warn("replay_disabled");
      resume = { kind: "disabled", reason: mutationGuard.reason };
    }
  } else if (replay.kind === "shared") {
    armed = replay;
    repositoryBefore = await captureSharedRepositoryBeforeSetup(rc, prompt, opts, replay);
  }
  let workspace: AgentWorkspace | undefined;
  let handle: AgentSessionHandle | undefined;

  try {
    workspace = await createAgentWorkspace(rc, opts, label);
    if (armed?.kind === "isolated") {
      if (workspace.kind !== "isolated") throw new Error("Isolated replay created a shared workspace.");
      repositoryBefore = await captureIsolatedRepositoryAfterSetup(rc, prompt, opts, workspace);
    }
    handle = await openAgentSession({ rc, prompt, opts, cwd: workspace.cwd, model, label, rowId });

    let contract: AgentReplayContract | undefined;
    if (armed && repositoryBefore) {
      const capture = await captureReplayIdentity({
        rc,
        base: resumeBaseContext,
        repository: repositoryBefore,
        selectedSkills: handle.selectedSkills,
        session: handle.session,
        sessionCwd: workspace.cwd,
      });
      if (capture.kind === "unverifiable") {
        rc.progress.log(`${label}: resume disabled for this call (${capture.reason})`);
        rc.diagnostics.warn("replay_disabled");
        resume = { kind: "disabled", reason: capture.reason };
      } else {
        contract = { ...armed, identity: capture.identity };
        const cached = await lookupReplayResult({ rc, key: contract.key, identity: contract.identity, opts, workspace });
        if (cached.hit) {
          const validation = await validateReplayContract(rc, contract, handle, workspace);
          if (validation.ok) {
            return { kind: "cache-hit", result: cached.result, contract };
          }
          rc.progress.log(`${label}: cached result invalidated (${validation.reason})`);
          rc.diagnostics.warn("replay_invalidated");
          resume = { kind: "invalidated", reason: validation.reason };
        } else if (cached.reason) {
          rc.progress.log(`${label}: cached result invalidated (${cached.reason})`);
          rc.diagnostics.warn("replay_invalidated");
          resume = { kind: "invalidated", reason: cached.reason };
        }
      }
    }

    // An unverified entry binds the call alone, with no repository capture: a trusted resume checks for changes
    // on a hit. A call with no resume policy is journaled that way, and so is a shared call whose repository could not
    // be captured or whose verified contract did not hold, so a shared call looks up its unverified entry too.
    let unverified: UnverifiedReplayContract | undefined;
    if (contract?.kind === "shared") {
      unverified = unverifiedContract(contract);
    } else if (replay.kind === "unverified" || (replay.kind === "shared" && contract === undefined)) {
      const capture = await captureUnverifiedReplayIdentity({
        rc,
        base: resumeBaseContext,
        selectedSkills: handle.selectedSkills,
        session: handle.session,
        sessionCwd: workspace.cwd,
      });
      if (capture.kind === "verified") unverified = { key: replay.key, identity: capture.identity };
      else if (replay.kind === "unverified") {
        if (rc.trustedWorkspaceFingerprint !== undefined) rc.progress.log(`${label}: unverified replay unavailable (${capture.reason})`);
        resume = { kind: "disabled", reason: capture.reason };
      }
    }
    if (unverified) {
      if (rc.trustedWorkspaceFingerprint !== undefined) {
        const cached = await lookupReplayResult({ rc, key: unverified.key, identity: unverified.identity, opts, workspace });
        if (cached.hit) return { kind: "unverified-hit", result: cached.result, contract: unverified };
        if (cached.reason) {
          rc.progress.log(`${label}: unverified cached result invalidated (${cached.reason})`);
          rc.diagnostics.warn("replay_invalidated");
          resume = { kind: "invalidated", reason: cached.reason };
        }
      } else {
        resume = unverifiedEntryOutcome(rc, unverified) ?? resume;
      }
    }

    assertWorkflowBudgetAvailable(rc.budget, opts.reserve === true);
    admitLiveAgent();
    accountResume(resume);
    let result: unknown;
    try {
      const rawResult = await promptAgentSession({
        rc,
        handle,
        prompt,
        opts,
        label,
        rowId,
        phase,
        lifecycle,
      });
      result = await workspace.wrapResult(rawResult);
    } catch (error) {
      if (input.willRetry?.(error) !== true) {
        // A timeout or skip surfaces as the agent signal's reason, whatever the aborted prompt rejected with.
        await salvageFailedAgent({
          rc,
          runSignal: input.runSignal,
          error: rc.signal?.aborted ? abortReason(rc.signal) : error,
          messages: handle.session.messages,
          workspace,
          label,
        });
      }
      throw error;
    }
    if (!contract) return unverified ? { kind: "live-unverified", result, contract: unverified } : { kind: "live-unrecordable", result };

    const validation = await validateReplayContract(rc, contract, handle, workspace);
    if (validation.ok) {
      return { kind: "live-recordable", result, contract };
    }
    rc.progress.log(`${label}: read-only resume contract was not recorded (${validation.reason})`);
    rc.diagnostics.warn("replay_unrecorded");
    // Not already journaled, so a shared call is journaled unverified like a call with no resume policy.
    return contract.kind === "shared"
      ? { kind: "live-unverified", result, contract: unverifiedContract(contract) }
      : { kind: "live-unrecordable", result };
  } finally {
    try {
      const session = handle?.session;
      if (session) rc.perf.timeSync("agent.dispose_ms", () => session.dispose());
    } finally {
      await workspace?.dispose();
    }
  }
}

/** Re-check a captured replay identity and its repository evidence against the session and workspace as they are now. */
async function validateReplayContract(
  rc: RunContext,
  contract: AgentReplayContract,
  handle: AgentSessionHandle,
  workspace: AgentWorkspace,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const identity = await validateReplayIdentity({
    rc,
    contract,
    selectedSkills: handle.selectedSkills,
    session: handle.session,
    sessionCwd: workspace.cwd,
    workspace,
  });
  if (!identity.ok || contract.kind === "shared") return identity;
  return await validateMutationGuard(rc, contract.mutationGuard);
}
