import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  providerErrorFromMessages,
  WorkflowProviderError,
} from "../.pi/extensions/pi-workflow-engine/src/agent-retry.ts";
import {
  createProviderUsageLimitPauseRecord,
  parseProviderResetHint,
  providerLimitFromMessages,
  providerUsageLimitFromMessages,
  USAGE_WINDOW_MIN_RESET_MS,
  WorkflowProviderUsageLimitError,
} from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import { resolveWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";

const NOW = Date.parse("2026-07-17T12:00:00Z");

function failed(errorMessage: string): unknown {
  return {
    role: "assistant",
    stopReason: "error",
    errorMessage,
    provider: "openai",
    model: "gpt-test",
    api: "openai-responses",
  };
}

test("provider usage limits require terminal failure metadata and an explicit background policy", () => {
  assert.equal(providerUsageLimitFromMessages([{ role: "assistant", stopReason: "stop", errorMessage: "rate limit" }]), undefined);
  assert.equal(providerUsageLimitFromMessages([
    failed("rate_limit_error: retry-after: 60"),
    { role: "assistant", stopReason: "stop" },
  ]), undefined);

  const foreground = providerErrorFromMessages([failed("429 insufficient_quota")]);
  assert.ok(foreground instanceof WorkflowProviderError);
  assert.equal(foreground.retryable, false);

  const background = providerErrorFromMessages(
    [failed("rate_limit_error: x-ratelimit-reset-tokens: 6m0s")],
    { pauseOnUsageLimit: true },
  );
  assert.ok(background instanceof WorkflowProviderUsageLimitError);
  assert.equal(background.details.provider, "openai");
  assert.equal(background.details.providerMessage, "rate_limit_error: x-ratelimit-reset-tokens: 6m0s");
});

test("provider reset hints parse OpenAI durations, Anthropic seconds, and RFC3339 timestamps", () => {
  assert.deepEqual(
    parseProviderResetHint("x-ratelimit-reset-tokens: 6m0s", NOW),
    { resetHint: "x-ratelimit-reset-tokens: 6m0s", resetAt: NOW + 360_000 },
  );
  assert.deepEqual(
    parseProviderResetHint("retry-after: 60", NOW),
    { resetHint: "retry-after: 60", resetAt: NOW + 60_000 },
  );
  assert.deepEqual(
    parseProviderResetHint("limit resets at 2026-07-17T13:15:30Z", NOW),
    { resetHint: "2026-07-17T13:15:30Z", resetAt: Date.parse("2026-07-17T13:15:30Z") },
  );
});

test("reset hint durations require whole unit words on the same line", () => {
  assert.deepEqual(parseProviderResetHint("Monthly usage limit reached. Your quota resets in 1 month.", NOW), {});
  assert.deepEqual(parseProviderResetHint("Please try again in 10 more seconds.", NOW), {});
  assert.deepEqual(
    parseProviderResetHint("429 rate_limit_error retry-after: 30\nmessage: slow down", NOW),
    { resetHint: "retry-after: 30", resetAt: NOW + 30_000 },
  );
  assert.deepEqual(
    parseProviderResetHint("Rate limited; try again in 1h30m.", NOW),
    { resetHint: "try again in 1h30m", resetAt: NOW + 5_400_000 },
  );
});

test("malformed reset hints retain diagnostic text without inventing a deadline", () => {
  assert.deepEqual(
    parseProviderResetHint("retry-after: sometime-later", NOW),
    { resetHint: "retry-after: sometime-later" },
  );
  assert.deepEqual(
    parseProviderResetHint("reset at 2025-01-01T00:00:00Z", NOW),
    { resetHint: "2025-01-01T00:00:00Z" },
  );
});

test("pause scheduling clamps reset delays and stops at the total-attempt bound", () => {
  const error = new WorkflowProviderUsageLimitError({
    stopReason: "error",
    providerMessage: "rate limit",
    resetAt: NOW + 120_000,
  });
  const first = createProviderUsageLimitPauseRecord(error, resolveWorkflowRunOptions({
    autoResumeOnUsageLimit: true,
    usageLimitMaxAttempts: 3,
    usageLimitMaxDelayMs: 30_000,
  }, {}), undefined, NOW);
  assert.equal(first.pause.attempt, 1);
  assert.equal(first.pause.nextEligibleAt, NOW + 30_000);
  assert.equal(first.pause.autoResume, true);
  // The message says when, so a delivery that shows only the message still names the time.
  assert.equal(
    first.message,
    `Provider usage limit paused this run; automatic attempt 2/3 is scheduled for ${new Date(NOW + 30_000).toISOString()}.`,
  );

  const exhausted = createProviderUsageLimitPauseRecord(error, resolveWorkflowRunOptions({
    autoResumeOnUsageLimit: true,
    usageLimitMaxAttempts: 3,
    usageLimitAttempt: 2,
  }, {}), undefined, NOW);
  assert.equal(exhausted.pause.attempt, 3);
  assert.equal(exhausted.pause.autoResume, false);
  assert.equal(
    exhausted.message,
    `Provider usage limit paused this run at attempt 3/3; it can resume from ${new Date(exhausted.pause.nextEligibleAt).toISOString()}.`,
  );

  // A refused opt-in says why, so the host does not wait for a resume that will not come.
  const unsafeReplay = createProviderUsageLimitPauseRecord(error, resolveWorkflowRunOptions({
    autoResumeOnUsageLimit: true,
  }, {}), "its arguments were not retained", NOW);
  assert.equal(unsafeReplay.pause.autoResume, false);
  assert.equal(
    unsafeReplay.message,
    `Provider usage limit paused this run at attempt 1/3; it can resume from ${new Date(unsafeReplay.pause.nextEligibleAt).toISOString()}. No automatic resume: its arguments were not retained.`,
  );
  // Without the opt-in nothing was refused, so the message names no reason.
  const notAsked = createProviderUsageLimitPauseRecord(error, resolveWorkflowRunOptions({}, {}), "its arguments were not retained", NOW);
  assert.doesNotMatch(notAsked.message, /No automatic resume/);
});

test("ordinary transport, billing, context, and unrelated numeric failures are not usage limits", () => {
  const falsePositives = [
    "503 service unavailable",
    "network connection reset",
    "billing account is disabled",
    "context length limit exceeded",
    "invalid configuration: rate limit must be positive",
    "invalid model",
    "failed while processing 429 records",
  ];
  for (const message of falsePositives) {
    assert.equal(providerUsageLimitFromMessages([failed(message)], NOW), undefined, message);
  }

  for (const message of [
    "ResourceExhausted: quota exceeded",
    "FreeUsageLimitError: weekly limit reached",
    "monthly usage limit reached",
    "You exceeded your current quota",
  ]) {
    assert.ok(providerUsageLimitFromMessages([failed(message)], NOW) instanceof WorkflowProviderUsageLimitError, message);
  }
});

test("a provider limit is a usage window when pi-ai would not retry it, it reads as a quota, or its reset is far off", () => {
  const kind = (message: string) => providerLimitFromMessages([failed(message)], NOW)?.kind;

  // Throttles: retryable rate limits that reset soon, or name no reset.
  assert.equal(kind("HTTP 429 Too Many Requests"), "throttle");
  assert.equal(kind("429 rate_limit_error retry-after: 30"), "throttle");
  assert.equal(kind("ResourceExhausted: rate limit reached, try again in 4m59s"), "throttle");
  assert.equal(kind("503 service unavailable"), undefined);

  // Usage windows: non-retryable per pi-ai, quota wording, or a reset beyond the threshold.
  assert.equal(kind("429 insufficient_quota"), "usage-window");
  assert.equal(kind("rate limit: weekly usage limit reached"), "usage-window");
  assert.equal(kind("429 rate_limit_error: x-ratelimit-reset-requests: 5m1s"), "usage-window");
  assert.equal(
    kind("429 rate_limit_error: anthropic-ratelimit-unified-reset: 2026-07-17T15:00:00Z"),
    "usage-window",
  );
  assert.equal(USAGE_WINDOW_MIN_RESET_MS, 300_000);

  const window = providerLimitFromMessages([failed("429 rate_limit_error: anthropic-ratelimit-unified-reset: 2026-07-17T15:00:00Z")], NOW);
  assert.deepEqual(window?.details, {
    stopReason: "error",
    providerMessage: "429 rate_limit_error: anthropic-ratelimit-unified-reset: 2026-07-17T15:00:00Z",
    provider: "openai",
    model: "gpt-test",
    api: "openai-responses",
    resetHint: "2026-07-17T15:00:00Z",
    resetAt: Date.parse("2026-07-17T15:00:00Z"),
  });
  // Only a usage window becomes the error that pauses a background run.
  assert.equal(providerUsageLimitFromMessages([failed("HTTP 429 Too Many Requests; retry-after: 60")], NOW), undefined);
  const throttle = providerErrorFromMessages([failed("HTTP 429 Too Many Requests; retry-after: 60")], { pauseOnUsageLimit: true, now: NOW });
  assert.ok(throttle instanceof WorkflowProviderError);
  assert.equal(throttle.retryable, true);
});
