import { performance } from "node:perf_hooks";
import { assertWorkflowBudgetAvailable } from "./budget.ts";
import { WorkflowAgentTimeoutError } from "./agent-limits.ts";
import { abortReason, linkAbortSignal, throwIfAborted, WorkflowAgentSkippedError } from "./cancellation.ts";
import { executeAgentAttempt } from "./agent-attempt.ts";
import {
  createAgentReplayPlan,
  mayReplay,
  settleAgentAttempt,
  type AccountResume,
  type AgentAttemptResult,
  type AgentReplayPlan,
} from "./agent-replay.ts";
import { resolveAgentModel } from "./agent-session.ts";
import type {
  AgentExecutionOptions,
  RunContext,
} from "./agent-runner-types.ts";
import type { AgentResumeBaseContext } from "./resume-context.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import {
  agentRetryDelayMs,
  WorkflowProviderError,
} from "./agent-retry.ts";
import { resolveAgentModelProfile } from "./model-profiles.ts";
import { workflowErrorCode, type AgentErrorCode } from "./error-codes.ts";

export type {
  AgentExecutionOptions,
  AgentProgress,
  AgentRunnerSession,
  CreateAgentSession,
  RunContext,
} from "./agent-runner-types.ts";

/**
 * Run one subagent to completion in an isolated in-memory session.
 *
 * Session construction, replay validation, and workspace cleanup live in focused
 * modules; this boundary owns admission, progress, and bounded cache/provider retries.
 */
export async function runAgent(
  rc: RunContext,
  prompt: string,
  opts: AgentExecutionOptions,
  resumeBaseContext: AgentResumeBaseContext,
): Promise<unknown> {
  const label = opts.label ?? "agent";
  const phase = opts.phase ?? "Workflow";
  if (typeof prompt !== "string") {
    const error = new Error(`agent() prompt must be a string; received ${describeAgentPrompt(prompt)}`);
    throw failBeforeQueue(rc, opts, label, error, "script");
  }

  return await rc.perf.time("agent.total_ms", async () => {
    throwIfAborted(rc.signal);
    const routing = resolveAgentRouting(rc, opts, label);
    const effectiveOpts = routing.thinkingLevel === opts.thinkingLevel
      ? opts
      : { ...opts, thinkingLevel: routing.thinkingLevel };
    const replay = createAgentReplayPlan(prompt, effectiveOpts);
    const replayable = mayReplay(replay, rc);
    if (!replayable) assertBudgetBeforeQueue(rc);

    const rowId = rc.progress.agentQueued(opts.phase, label);
    const liveScope = createAgentLiveScope(rc, label);
    let resumeAccounted = false;
    const accountResume: AccountResume = (outcome) => {
      if (resumeAccounted) return;
      resumeAccounted = true;
      rc.diagnostics.recordResumeOutcome(label, outcome);
    };
    let slotAcquiredAt: number | undefined;
    try {
      return await rc.semaphore.run(
        async () => {
          const agentRc: RunContext = { ...rc, signal: liveScope.signal };
          throwIfAborted(agentRc.signal);
          if (!replayable) assertWorkflowBudgetAvailable(agentRc.budget);
          rc.progress.agentStart(rowId, liveScope.skip);
          if (replay.kind === "disabled") {
            rc.progress.log(`${label}: resume disabled for this call (${replay.reason})`);
            rc.diagnostics.warn("replay_disabled");
          }

          let attemptPlan: AgentReplayPlan = replay;
          let providerRetries = 0;
          while (true) {
            let outcome: AgentAttemptResult;
            try {
              outcome = await executeAgentAttempt({
                rc: agentRc,
                prompt,
                opts: effectiveOpts,
                resumeBaseContext,
                model: routing.model,
                replay: attemptPlan,
                label,
                rowId,
                phase,
                admitLiveAgent: liveScope.admit,
                accountResume,
              });
            } catch (error) {
              if (!(error instanceof WorkflowProviderError) || !error.retryable) throw error;
              if (providerRetries >= agentRc.agentRetries) {
                if (agentRc.agentRetries > 0) {
                  rc.progress.log(`${label}: transient provider failure after ${providerRetries} retries; giving up`);
                }
                throw error;
              }

              assertWorkflowBudgetAvailable(agentRc.budget);
              providerRetries++;
              const delayMs = agentRetryDelayMs(providerRetries);
              rc.progress.log(`${label}: transient provider failure; retry ${providerRetries}/${agentRc.agentRetries} in ${delayMs}ms`);
              rc.perf.counter("agent.provider_retry");
              rc.diagnostics.warn("provider_retry");
              rc.perf.observe("agent.provider_retry_delay_ms", delayMs);
              // Keep the replay plan: the failed attempt recorded nothing, and the restart recaptures identity.
              await agentRc.retryScheduler.sleep(delayMs, agentRc.signal);
              continue;
            }
            // A skip that lands as the attempt finishes still wins, so its result is neither returned nor journaled.
            liveScope.throwIfSkipped();
            const settlement = await settleAgentAttempt({ rc: agentRc, label, phase, outcome, accountResume });
            if (settlement.kind === "retry-live") {
              attemptPlan = { kind: "off" };
              continue;
            }
            // Only a resume with resumeTrust replays it; the Health block names it when nothing else replays.
            if (replay.kind === "unverified") rc.diagnostics.recordUnpoliciedCall(label);
            rc.progress.agentDone(rowId);
            return settlement.result;
          }
        },
        {
          onQueueWaitMs: (durationMs) => {
            slotAcquiredAt = performance.now();
            rc.perf.observe("agent.queue_wait_ms", durationMs);
          },
          signal: rc.signal,
        },
      );
    } catch (error) {
      let failure = error;
      if (liveScope.signal.aborted) failure = abortReason(liveScope.signal);
      if (rc.signal?.aborted) failure = abortReason(rc.signal);
      if (failure instanceof WorkflowAgentSkippedError) {
        rc.progress.agentSkipped(rowId);
        rc.progress.log(`${label} skipped`);
      } else if (rc.signal?.aborted && workflowErrorCode(failure) === undefined) {
        // Cut off because the run stopped or paused, not failed on its own. An engine reason, such as a
        // provider usage limit, keeps its code.
        rc.progress.agentFailed(rowId, failure, "stopped");
        rc.progress.log(`${label} stopped`);
      } else {
        rc.progress.agentFailed(rowId, failure);
        // A refusal is logged once per run; its row still fails with the refusal's code.
        if (!rc.diagnostics.recordRefusal(failure, rc.progress)) {
          rc.progress.log(`${label} failed: ${unknownErrorMessage(failure)}`);
        }
      }
      rc.diagnostics.markReported(failure);
      throw failure;
    } finally {
      liveScope.dispose();
      if (slotAcquiredAt !== undefined) rc.diagnostics.recordAgentTime(label, performance.now() - slotAcquiredAt);
    }
  });
}

/**
 * The budget check before a call is queued. Its refusal gets no row: a spent budget refuses every later
 * call, so the run counts refusals and logs the first instead of filling the tree with them.
 */
function assertBudgetBeforeQueue(rc: RunContext): void {
  try {
    assertWorkflowBudgetAvailable(rc.budget);
  } catch (error) {
    rc.diagnostics.recordRefusal(error, rc.progress);
    rc.diagnostics.markReported(error);
    throw error;
  }
}

/** A failure before the call has a row gets its own, so it cannot land on a same-label sibling or vanish into a null slot. */
function failBeforeQueue(
  rc: RunContext,
  opts: AgentExecutionOptions,
  label: string,
  error: unknown,
  code?: AgentErrorCode,
): unknown {
  rc.progress.agentFailed(rc.progress.agentQueued(opts.phase, label), error, code);
  rc.progress.log(`${label} failed: ${unknownErrorMessage(error)}`);
  rc.diagnostics.markReported(error);
  return error;
}

function createAgentLiveScope(rc: RunContext, label: string) {
  const controller = new AbortController();
  const unlink = linkAbortSignal(rc.signal, controller);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerStarted = false;

  return {
    signal: controller.signal,
    admit() {
      rc.agentLimiter.admit(controller.signal);
      if (timerStarted) return;
      timerStarted = true;
      timer = setTimeout(
        () => controller.abort(new WorkflowAgentTimeoutError(label, rc.agentTimeoutMs)),
        rc.agentTimeoutMs,
      );
    },
    /** Aborts only this agent; the run and its siblings carry on. */
    skip() {
      controller.abort(new WorkflowAgentSkippedError(label));
    },
    throwIfSkipped() {
      if (controller.signal.reason instanceof WorkflowAgentSkippedError) throw controller.signal.reason;
    },
    dispose() {
      if (timer) clearTimeout(timer);
      unlink();
    },
  };
}

function resolveAgentRouting(
  rc: RunContext,
  opts: AgentExecutionOptions,
  label: string,
): ReturnType<typeof resolveAgentModelProfile> {
  try {
    return resolveAgentModelProfile(
      {
        request: opts,
        profiles: rc.modelProfiles,
        resolveExplicitModel: (modelRef) => resolveAgentModel(modelRef, rc.modelRegistry),
        hostModel: rc.hostModel,
      },
    );
  } catch (error) {
    throw failBeforeQueue(rc, opts, label, error);
  }
}

function describeAgentPrompt(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
