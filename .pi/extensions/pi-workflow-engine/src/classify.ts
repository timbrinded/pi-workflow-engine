import type { ClassifierAnswer, ClassifierApi, ClassifierContext, ClassifierModel } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { RunContext } from "./agent-runner-types.ts";
import { agentRetryDelayMs, retryJitter } from "./agent-retry.ts";
import { parseAgentModelRef } from "./model-ref.ts";
import { assertWorkflowBudgetAvailable } from "./budget.ts";
import { isFatalWorkflowError, throwIfAborted } from "./cancellation.ts";
import { runInGlobalSlot } from "./global-concurrency.ts";
import { isRetryableProviderError } from "./provider-usage-limit.ts";
import type { ClassifyOptions } from "./types.ts";

type ClassifierRegistry = Pick<ModelRegistry, "classify" | "getAvailableOfType" | "getModelOfType">;

/** A classifier call that failed on a transient provider error is asked again this many times. */
export const CLASSIFY_RETRIES = 1;

/** No classifier model is configured, or the requested one is unknown. Recoverable inside `parallel`. */
export class WorkflowClassifierUnavailableError extends Error {
  readonly code = "WORKFLOW_CLASSIFIER_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "WorkflowClassifierUnavailableError";
  }
}

/** The classifier answered with an error or no answer. Recoverable inside `parallel`. */
export class WorkflowClassifierError extends Error {
  readonly code = "WORKFLOW_CLASSIFIER_FAILED";

  constructor(message: string) {
    super(message);
    this.name = "WorkflowClassifierError";
  }
}

/**
 * `api.classify()`: answer typed questions about JSON state with a classifier model through the host's
 * credentials, without a chat session. It shares the run's concurrency cap and process-wide agent slots, budget,
 * and per-agent timeout, records usage like an agent, and is not journaled, so a resumed run asks again. A transient
 * provider failure is retried once after a jittered backoff, slept outside the slots.
 */
export async function runClassifier(
  rc: RunContext,
  context: ClassifierContext,
  opts: ClassifyOptions = {},
): Promise<Record<string, ClassifierAnswer>> {
  try {
    return await classifyWithinRun(rc, context, opts);
  } catch (error) {
    // Attributed here, so a fallback inside `parallel` is not mistaken for a script error and is still counted.
    if (!rc.diagnostics.recordRefusal(error, rc.progress) && !isFatalWorkflowError(error, rc.signal)) {
      rc.diagnostics.recordClassifierFailure(error, rc.progress);
    }
    rc.diagnostics.markReported(error);
    throw error;
  }
}

async function classifyWithinRun(
  rc: RunContext,
  context: ClassifierContext,
  opts: ClassifyOptions,
): Promise<Record<string, ClassifierAnswer>> {
  for (let retries = 0; ; retries++) {
    const attempt = await classifyOnce(rc, context, opts, retries < CLASSIFY_RETRIES);
    if (attempt.kind === "answered") return attempt.answers;
    const delayMs = agentRetryDelayMs(retries + 1, () => retryJitter(rc.retryScheduler));
    rc.progress.log(`${attempt.label}: transient classifier failure; retry ${retries + 1}/${CLASSIFY_RETRIES} in ${delayMs}ms`);
    rc.diagnostics.warn("classify_retry");
    await rc.retryScheduler.sleep(delayMs, rc.signal);
  }
}

type ClassifyAttempt =
  | { readonly kind: "answered"; readonly answers: Record<string, ClassifierAnswer> }
  | { readonly kind: "retry"; readonly label: string };

/** One classifier request inside the run's slots; a transient provider failure asks for a retry when `retryable`. */
async function classifyOnce(
  rc: RunContext,
  context: ClassifierContext,
  opts: ClassifyOptions,
  retryable: boolean,
): Promise<ClassifyAttempt> {
  const registry = rc.modelRegistry;
  return await rc.semaphore.run(() => runInGlobalSlot(rc, async (): Promise<ClassifyAttempt> => {
    assertWorkflowBudgetAvailable(rc.budget);
    const model = await cachedClassifierModel(rc, registry, opts.model);
    // An untyped script may pass an index.
    const label = String(opts.label ?? `classify:${model.provider}/${model.id}`);
    // A stalled classifier must not hold a concurrency slot past the limit agents get.
    const timeout = AbortSignal.timeout(rc.agentTimeoutMs);
    const result = await registry.classify(model, context, { signal: rc.signal ? AbortSignal.any([rc.signal, timeout]) : timeout });
    // One classifier response is one model response: recording it like one keeps per-model usage and the budget
    // whole. Record before the abort check, since the provider charged for a call that returned as the run stopped.
    rc.usage.recordAgentSession({
      label,
      phase: opts.phase,
      messages: [{ role: "assistant", provider: result.provider, model: result.model, usage: result.usage }],
    });
    throwIfAborted(rc.signal);
    if (result.stopReason !== "stop" && timeout.aborted) {
      throw new WorkflowClassifierError(`${label}: classifier timed out after ${rc.agentTimeoutMs}ms`);
    }
    if (result.stopReason === "error" && retryable && isRetryableProviderError(result.errorMessage ?? "")) {
      return { kind: "retry", label };
    }
    if (result.stopReason !== "stop") {
      throw new WorkflowClassifierError(`${label}: classifier ${result.stopReason}${result.errorMessage ? `: ${result.errorMessage}` : ""}`);
    }
    return { kind: "answered", answers: result.answers };
  }), { signal: rc.signal });
}

/** One credential lookup per route and run; a route that failed to resolve keeps failing for the run. */
function cachedClassifierModel(
  rc: RunContext,
  registry: ClassifierRegistry,
  ref: string | readonly string[] | undefined,
): Promise<ClassifierModel<ClassifierApi>> {
  const key = JSON.stringify(ref ?? null);
  const cached = rc.classifierRoutes?.get(key);
  if (cached) return cached;
  const resolved = resolveClassifierModel(registry, ref);
  rc.classifierRoutes?.set(key, resolved);
  return resolved;
}

async function resolveClassifierModel(
  registry: ClassifierRegistry,
  ref: string | readonly string[] | undefined,
): Promise<ClassifierModel<ClassifierApi>> {
  if (ref !== undefined && typeof ref !== "string") {
    const available = await registry.getAvailableOfType("classifier");
    const preferred = ref.map((candidate) => parseAgentModelRef(candidate))
      .map(({ provider, id }) => available.find((model) => model.provider === provider && model.id === id))
      .find((model) => model !== undefined);
    if (!preferred) throw new WorkflowClassifierUnavailableError(`None of the classifier models ${ref.join(", ")} has working credentials.`);
    return preferred;
  }
  if (ref === undefined) {
    const [available] = await registry.getAvailableOfType("classifier");
    if (!available) {
      throw new WorkflowClassifierUnavailableError(
        "No classifier model has working credentials. Configure one (for example TypeSafe Jev via OpenRouter) or pass { model: \"provider/id\" }.",
      );
    }
    return available;
  }
  // Same ref rules as agent({ model }): malformed refs throw, bare ids mean Anthropic.
  const { provider, id } = parseAgentModelRef(ref);
  const model = registry.getModelOfType("classifier", provider, id);
  if (!model) throw new WorkflowClassifierUnavailableError(`Classifier model "${ref}" not found (resolved as ${provider}/${id}).`);
  return model;
}
