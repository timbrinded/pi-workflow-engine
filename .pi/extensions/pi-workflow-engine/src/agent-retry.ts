import { abortReason, throwIfAborted } from "./cancellation.ts";
import {
  classifyProviderLimit,
  isRetryableProviderError,
  lastAssistantError,
  WorkflowProviderUsageLimitError,
} from "./provider-usage-limit.ts";

export const AGENT_RETRY_BASE_DELAY_MS = 1_000;
export const AGENT_RETRY_MAX_DELAY_MS = 30_000;
export const WORKFLOW_PROVIDER_ERROR_CODE = "WORKFLOW_PROVIDER_ERROR";

/** The timing the engine's retry and cooldown paths use, injectable so tests run them deterministically. */
export interface AgentRetryScheduler {
  sleep(delayMs: number, signal: AbortSignal | undefined): Promise<void>;
  /** Wall clock for provider reset hints and cooldowns; `Date.now` when absent. */
  now?(): number;
  /** Uniform in [0, 1): the jitter behind retry and cooldown delays; `Math.random` when absent. */
  random?(): number;
}

export interface ProviderErrorDetails {
  readonly stopReason: "error";
  readonly retryable: boolean;
  readonly provider?: string;
  readonly model?: string;
  readonly api?: string;
}

/** Provider failure reconstructed from pi's terminal assistant-message metadata. */
export class WorkflowProviderError extends Error {
  override readonly name = "WorkflowProviderError";
  readonly code = WORKFLOW_PROVIDER_ERROR_CODE;

  constructor(
    message: string,
    readonly details: ProviderErrorDetails,
  ) {
    super(message);
  }

  get retryable(): boolean {
    return this.details.retryable;
  }

  toJSON(): {
    readonly name: string;
    readonly message: string;
    readonly code: string;
    readonly details: ProviderErrorDetails;
  } {
    return { name: this.name, message: this.message, code: this.code, details: this.details };
  }
}

export const defaultAgentRetryScheduler: AgentRetryScheduler = {
  async sleep(delayMs, signal) {
    throwIfAborted(signal);
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        cleanup();
        reject(abortReason(signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  },
};

export function retryClockNow(scheduler: AgentRetryScheduler): number {
  return scheduler.now?.() ?? Date.now();
}

export function retryJitter(scheduler: AgentRetryScheduler): number {
  return scheduler.random?.() ?? Math.random();
}

/**
 * Full-jitter backoff for a whole-agent restart: uniform up to the capped exponential delay, so agents that failed
 * together do not all retry together. `random` is uniform in [0, 1).
 */
export function agentRetryDelayMs(retryAttempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(AGENT_RETRY_MAX_DELAY_MS, AGENT_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, retryAttempt - 1));
  return Math.round(ceiling * Math.min(1, Math.max(0, random())));
}

/**
 * The provider failure the last assistant message ended on. With `pauseOnUsageLimit` (a background run), a usage
 * window becomes the error that pauses the run; a throttle, and any limit in a synchronous run, stays a provider
 * error that pi-ai's classification marks retryable or not.
 */
export function providerErrorFromMessages(
  messages: readonly unknown[],
  options: { readonly pauseOnUsageLimit?: boolean; readonly now?: number } = {},
): WorkflowProviderError | WorkflowProviderUsageLimitError | undefined {
  const failure = lastAssistantError(messages);
  if (!failure) return undefined;
  if (options.pauseOnUsageLimit) {
    const limit = classifyProviderLimit(failure, options.now);
    if (limit?.kind === "usage-window") return new WorkflowProviderUsageLimitError(limit.details);
  }
  return new WorkflowProviderError(
    failure.errorMessage || "Provider session ended with an unspecified error.",
    {
      stopReason: "error",
      retryable: isRetryableProviderError(failure.errorMessage),
      ...failure.details,
    },
  );
}
