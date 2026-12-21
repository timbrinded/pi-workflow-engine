import { performance } from "node:perf_hooks";
import { assertWorkflowBudgetAvailable } from "./budget.ts";
import { WorkflowAgentTimeoutError, WorkflowRunawayLoopError } from "./agent-limits.ts";
import { abortReason, linkAbortSignal, throwIfAborted, WorkflowAgentSkippedError } from "./cancellation.ts";
import { saveFailedAgentPatch } from "./agent-salvage.ts";
import { executeAgentAttempt } from "./agent-attempt.ts";
import { agentIdleAfterMs, agentMaxTurns, agentTimeoutMs, SOFT_DEADLINE_SHARE, type AgentLifecycle } from "./agent-lifecycle.ts";
import { runInGlobalSlot } from "./global-concurrency.ts";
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
import { agentSchemaProblem } from "./structured-output.ts";
import {
  agentRetryDelayMs,
  retryJitter,
  WorkflowProviderError,
} from "./agent-retry.ts";
import { providerCoolingDown, waitForProviderCooldown } from "./provider-cooldown.ts";
import { resolveAgentModelProfile } from "./model-profiles.ts";
import type { AgentWaitReason } from "./progress-types.ts";
import { workflowErrorCode, type AgentErrorCode } from "./error-codes.ts";

/**
 * Pre-queue refusals in a row, with no admitted or replayable call between, after which a run is stopped as a loop
 * spinning on refusals. Far above any fan-out a script sizes from `api.agents.remaining()`, and reached within a
 * second by a loop that retries refused calls.
 */
export const RUNAWAY_REFUSAL_LIMIT = 10_000;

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
  const scriptError = agentCallScriptError(prompt, opts);
  if (scriptError !== undefined) return await endBeforeQueue(rc, failBeforeQueue(rc, opts, label, scriptError, "script"));

  return await rc.perf.time("agent.total_ms", async () => {
    throwIfAborted(rc.signal);
    let routing: ReturnType<typeof resolveAgentRouting>;
    try {
      routing = resolveAgentRouting(rc, opts, label);
    } catch (error) {
      return await endBeforeQueue(rc, error);
    }
    const effectiveOpts = routing.thinkingLevel === opts.thinkingLevel
      ? opts
      : { ...opts, thinkingLevel: routing.thinkingLevel };
    const replay = createAgentReplayPlan(prompt, effectiveOpts);
    const replayable = mayReplay(replay, rc);
    if (!replayable) await refuseBeforeQueue(rc, opts.reserve === true);
    rc.diagnostics.noteAdmissibleCall();

    const rowId = rc.progress.agentQueued(opts.phase, label);
    const timeoutMs = agentTimeoutMs(rc.agentTimeoutMs, opts.timeoutMs);
    const liveScope = createAgentLiveScope(rc, label, timeoutMs);
    const lifecycle: AgentLifecycle = { softDeadline: liveScope.softDeadline, maxTurns: agentMaxTurns(opts.maxTurns) };
    const agentRc: RunContext = { ...rc, signal: liveScope.signal };
    const provider = routing.model?.provider;
    let resumeAccounted = false;
    const accountResume: AccountResume = (outcome) => {
      if (resumeAccounted) return;
      resumeAccounted = true;
      rc.diagnostics.recordResumeOutcome(label, outcome);
    };
    let started = false;
    let slotMs: number | undefined;
    let attemptPlan: AgentReplayPlan = replay;
    let providerRetries = 0;
    // Budget or agent admission can run out before a scheduled retry reaches its first prompt.
    let pendingPatch: string | undefined;
    // A call that may replay learns it runs live only once its journal lookup misses.
    let missedJournal = false;
    const admitLiveAgent = (): void => {
      // A cooldown in force when the call is about to run live sends it back to wait, holding no slot.
      if (providerCoolingDown(rc, provider)) throw new ProviderCooldownBounce();
      liveScope.admit();
      pendingPatch = undefined;
    };
    // Once its row runs, a wait outside the slots shows on it, so a queued agent does not read as idle.
    const waiting = (reason: AgentWaitReason | undefined): void => {
      if (started) rc.progress.agentWaiting(rowId, reason);
    };
    try {
      // A connecting MCP server must not occupy a model slot or delay independent local agents.
      if (rc.hostTools?.waitForTools) await rc.hostTools.waitForTools(effectiveOpts, agentRc.signal);
      // Each pass takes the slots for one stretch of work and gives them back to wait: for a provider cooldown, or
      // for a whole-agent retry's backoff, so other agents run meanwhile.
      while (true) {
        // A call that may replay needs no provider yet; one that runs live waits out its provider's cooldown first.
        const live = !replayable || missedJournal || providerRetries > 0;
        if (live) {
          if (providerCoolingDown(rc, provider)) waiting("provider cooldown");
          await waitForProviderCooldown(rc, provider, agentRc.signal);
        }
        waiting("agent slot");
        // The agent's own signal, so a skip or its time limit ends a wait for its slots too.
        const step = await rc.semaphore.run(
          () => runInGlobalSlot(agentRc, async (): Promise<AgentStep> => {
            waiting(undefined);
            const enteredAt = performance.now();
            try {
              throwIfAborted(agentRc.signal);
              // A cooldown that began while this call queued sends it back to wait, holding no slot.
              if (live && providerCoolingDown(rc, provider)) return { kind: "cooldown" };
              if (!started) {
                // Checked again once the call holds its slots: what it waited behind may have spent the budget or the agents.
                if (!replayable) assertAdmissible(agentRc, opts.reserve === true);
                started = true;
                rc.progress.agentStart(rowId, liveScope.skip, agentIdleAfterMs(timeoutMs));
                if (replay.kind === "disabled") {
                  rc.progress.log(`${label}: resume disabled for this call (${replay.reason})`);
                  rc.diagnostics.warn("replay_disabled");
                }
              }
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
                    admitLiveAgent,
                    accountResume,
                    lifecycle,
                    runSignal: rc.signal,
                    onFailedPatch: (patch) => { pendingPatch = patch; },
                  });
                } catch (error) {
                  if (error instanceof ProviderCooldownBounce) {
                    missedJournal = true;
                    return { kind: "cooldown" };
                  }
                  if (!(error instanceof WorkflowProviderError) || !error.retryable) throw error;
                  if (providerRetries >= agentRc.agentRetries) {
                    if (agentRc.agentRetries > 0) {
                      rc.progress.log(`${label}: transient provider failure after ${providerRetries} retries; giving up`);
                    }
                    throw error;
                  }

                  assertWorkflowBudgetAvailable(agentRc.budget, opts.reserve === true);
                  providerRetries++;
                  const delayMs = agentRetryDelayMs(providerRetries, () => retryJitter(rc.retryScheduler));
                  rc.progress.log(`${label}: transient provider failure; retry ${providerRetries}/${agentRc.agentRetries} in ${delayMs}ms`);
                  rc.perf.counter("agent.provider_retry");
                  rc.diagnostics.warn("provider_retry");
                  rc.perf.observe("agent.provider_retry_delay_ms", delayMs);
                  // Keep the replay plan: the failed attempt recorded nothing, and the restart recaptures identity.
                  return { kind: "retry", delayMs };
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
                return { kind: "done", result: settlement.result };
              }
            } finally {
              slotMs = (slotMs ?? 0) + performance.now() - enteredAt;
            }
          }),
          {
            onQueueWaitMs: (durationMs) => rc.perf.observe("agent.queue_wait_ms", durationMs),
            signal: agentRc.signal,
          },
        );
        if (step.kind === "done") return step.result;
        // The skip, timeout and abort that end the agent end its backoff too.
        if (step.kind === "retry") {
          waiting("retry backoff");
          await agentRc.retryScheduler.sleep(step.delayMs, agentRc.signal);
        }
      }
    } catch (error) {
      let failure = error;
      if (liveScope.signal.aborted) failure = abortReason(liveScope.signal);
      if (rc.signal?.aborted) failure = abortReason(rc.signal);
      if (pendingPatch !== undefined && !rc.signal?.aborted) await saveFailedAgentPatch(rc, label, pendingPatch, failure);
      if (failure instanceof WorkflowAgentSkippedError) {
        rc.progress.agentSkipped(rowId);
        rc.progress.log(`${label} skipped`);
      } else if (rc.signal?.aborted && (workflowErrorCode(failure) === undefined || failure instanceof WorkflowRunawayLoopError)) {
        // Cut off because the run stopped or paused, not failed on its own. An engine reason, such as a
        // provider usage limit, keeps its code; a runaway loop is the script's, so the agents it cut off only stopped.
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
      if (slotMs !== undefined) rc.diagnostics.recordAgentTime(label, slotMs);
    }
  });
}

/** A call about to run live found its provider cooling down; it gives its slots back and waits. Never escapes runAgent. */
class ProviderCooldownBounce extends Error {
  override readonly name = "ProviderCooldownBounce";
}

/** What one pass through the slots ended with: the result, or a wait outside them before the next pass. */
type AgentStep =
  | { readonly kind: "done"; readonly result: unknown }
  | { readonly kind: "retry"; readonly delayMs: number }
  | { readonly kind: "cooldown" };

/**
 * The admission checks before a call is queued, so an exhausted or usage-limited run builds no workspace or session
 * just to refuse it. Their refusal gets no row: a spent budget, agent limit or usage window refuses every later
 * call, so the run counts refusals and logs the first instead of filling the tree with them.
 */
async function refuseBeforeQueue(rc: RunContext, reserve: boolean): Promise<void> {
  try {
    assertAdmissible(rc, reserve);
  } catch (error) {
    rc.diagnostics.recordRefusal(error, rc.progress);
    rc.diagnostics.markReported(error);
    await endBeforeQueue(rc, error);
  }
}

/**
 * End a call that failed before it queued (refused, or a script error such as a bad schema) with `error`. Such a call
 * awaits nothing, so a script retrying it in a loop would never yield and a stop could never land: let timers, I/O
 * and the stop run before the script sees the failure, and stop the run once the calls ending this way are a loop.
 */
async function endBeforeQueue(rc: RunContext, error: unknown): Promise<never> {
  const runaway = noteCallEndedBeforeQueue(rc);
  if (runaway !== undefined) throw runaway;
  await yieldToEventLoop();
  throw error;
}

/**
 * Count one call, or one fan-out, that ended before any of its agents queued, and stop the run as a runaway loop once
 * {@link RUNAWAY_REFUSAL_LIMIT} came in a row; returns the error the run stopped with. A fan-out counts once, so one
 * over more items than the run admits is not a loop (`RunDiagnostics.noteRefusal`).
 */
export function noteCallEndedBeforeQueue(rc: RunContext): WorkflowRunawayLoopError | undefined {
  const streak = rc.diagnostics.noteRefusal();
  if (streak === undefined || streak < RUNAWAY_REFUSAL_LIMIT || !rc.stopRun) return undefined;
  const runaway = new WorkflowRunawayLoopError(streak);
  rc.diagnostics.markReported(runaway);
  rc.diagnostics.warn("runaway_loop");
  rc.progress.log(runaway.message);
  rc.stopRun(runaway);
  return runaway;
}

/** A script bug in the call itself: a prompt that is not a string, or a schema no agent can answer. */
function agentCallScriptError(prompt: unknown, opts: AgentExecutionOptions): Error | undefined {
  if (typeof prompt !== "string") return new Error(`agent() prompt must be a string; received ${describeAgentPrompt(prompt)}`);
  // As everywhere downstream, a falsy schema means none: `schema: wantJson ? Findings : null` asks for text.
  const schema: unknown = opts.schema;
  if (schema === undefined || schema === null || schema === false) return undefined;
  const problem = agentSchemaProblem(schema);
  return problem === undefined ? undefined : new TypeError(problem);
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * A call that will run live needs output budget left for it, an agent admission, and a run no usage window has
 * stopped; one that may replay needs none of them yet.
 */
function assertAdmissible(rc: RunContext, reserve: boolean): void {
  if (rc.usageLimit?.kind === "breaker") rc.usageLimit.breaker.assertClosed();
  assertWorkflowBudgetAvailable(rc.budget, reserve);
  rc.agentLimiter.assertAvailable();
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

/**
 * One agent's own abort scope: its time limit, counted from its admission, the soft deadline before it, and the
 * user's skip.
 */
function createAgentLiveScope(rc: RunContext, label: string, timeoutMs: number) {
  const controller = new AbortController();
  const softDeadline = new AbortController();
  const unlink = linkAbortSignal(rc.signal, controller);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let softTimer: ReturnType<typeof setTimeout> | undefined;
  let timerStarted = false;

  return {
    signal: controller.signal,
    /** Aborts at {@link SOFT_DEADLINE_SHARE} of the time limit, when the agent is asked to wrap up. */
    softDeadline: softDeadline.signal,
    admit() {
      // A call that missed its journal entry is checked here, since it skipped the checks before its queue.
      if (rc.usageLimit?.kind === "breaker") rc.usageLimit.breaker.assertClosed();
      rc.agentLimiter.admit(controller.signal);
      if (timerStarted) return;
      timerStarted = true;
      softTimer = setTimeout(() => softDeadline.abort(), Math.round(timeoutMs * SOFT_DEADLINE_SHARE));
      timer = setTimeout(() => controller.abort(new WorkflowAgentTimeoutError(label, timeoutMs)), timeoutMs);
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
      if (softTimer) clearTimeout(softTimer);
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
