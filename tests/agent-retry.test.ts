import assert from "node:assert/strict";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import type { AssistantMessage, StopReason } from "@earendil-works/pi-ai";
import type { AgentSessionEvent, AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  WorkflowAgentLimitError,
  WorkflowAgentLimiter,
  WorkflowAgentTimeoutError,
} from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import {
  agentRetryDelayMs,
  providerErrorFromMessages,
  WorkflowProviderError,
  type AgentRetryScheduler,
} from "../.pi/extensions/pi-workflow-engine/src/agent-retry.ts";
import { WorkflowBudgetExceededError, createBudget } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { WorkflowAbortError, WorkflowAgentSkippedError } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import { parallel } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { WorkflowStructuredOutputError } from "../.pi/extensions/pi-workflow-engine/src/structured-output.ts";
import { ProviderCooldowns } from "../.pi/extensions/pi-workflow-engine/src/provider-cooldown.ts";
import {
  UsageLimitBreaker,
  WorkflowProviderUsageLimitError,
  WorkflowUsageLimitReachedError,
} from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import { createWorkflowUsageRecorder } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import type { AgentRunnerSession, CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import {
  createProgress,
  createRunContext,
  runAgent,
  testModel,
} from "./agent-runner-fixtures.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { createGitRepo } from "./resume-fixtures.ts";

interface SessionScript {
  readonly messages: readonly AssistantMessage[];
  readonly events?: readonly AgentSessionEvent[];
  readonly onPrompt?: () => void | Promise<void>;
}

interface ScriptedSessions {
  readonly createSession: CreateAgentSession;
  readonly sessionsCreated: () => number;
  readonly promptCalls: () => number;
  readonly disposeCalls: () => number;
  readonly abortCalls: () => number;
}

function assistantMessage(input: {
  readonly stopReason?: StopReason;
  readonly errorMessage?: string;
  readonly text?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
} = {}): AssistantMessage {
  const inputTokens = input.inputTokens ?? 2;
  const outputTokens = input.outputTokens ?? 3;
  return {
    role: "assistant",
    content: [{ type: "text", text: input.text ?? "done" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-test",
    usage: {
      input: inputTokens,
      output: outputTokens,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: inputTokens + outputTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: input.stopReason ?? "stop",
    ...(input.errorMessage === undefined ? {} : { errorMessage: input.errorMessage }),
    timestamp: 1,
  };
}

function scriptedSessions(scripts: readonly SessionScript[]): ScriptedSessions {
  let sessionsCreated = 0;
  let promptCalls = 0;
  let disposeCalls = 0;
  let abortCalls = 0;
  const createSession: CreateAgentSession = async () => {
    const script = scripts[sessionsCreated];
    if (!script) throw new Error(`Missing session script ${sessionsCreated + 1}.`);
    sessionsCreated++;
    let messages: AssistantMessage[] = [];
    const listeners = new Set<AgentSessionEventListener>();
    const session: AgentRunnerSession = {
      get messages() {
        return messages;
      },
      systemPrompt: "Agent retry test",
      model: undefined,
      thinkingLevel: "low",
      async prompt() {
        promptCalls++;
        await script.onPrompt?.();
        for (const event of script.events ?? []) for (const listener of listeners) listener(event);
        messages = [...script.messages];
      },
      async steer() {
        return "queued";
      },
      getLastAssistantText() {
        const last = messages.at(-1);
        if (!last) return undefined;
        return last.content
          .filter((part): part is Extract<(typeof last.content)[number], { type: "text" }> => part.type === "text")
          .map((part) => part.text)
          .join("") || undefined;
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispose() {
        disposeCalls++;
      },
      async abort() {
        abortCalls++;
      },
      getAllTools: () => [],
      getActiveToolNames: () => [],
      getToolDefinition: () => undefined,
      setActiveToolsByName() {},
    };
    return { session };
  };
  return {
    createSession,
    sessionsCreated: () => sessionsCreated,
    promptCalls: () => promptCalls,
    disposeCalls: () => disposeCalls,
    abortCalls: () => abortCalls,
  };
}

function immediateScheduler(delays: number[]): AgentRetryScheduler {
  return {
    async sleep(delayMs, signal) {
      if (signal?.aborted) throw signal.reason;
      delays.push(delayMs);
    },
    random: () => 0.5,
  };
}

test("provider classification requires failed assistant metadata", () => {
  const matchingTextWithoutFailure = assistantMessage({ text: "529 overloaded" });
  assert.equal(providerErrorFromMessages([matchingTextWithoutFailure]), undefined);
  assert.equal(providerErrorFromMessages([
    assistantMessage({ stopReason: "error", errorMessage: "503 old failure" }),
    assistantMessage({ text: "later success" }),
  ]), undefined);

  const transient = providerErrorFromMessages([
    assistantMessage({ stopReason: "error", errorMessage: "529 overloaded" }),
  ]);
  assert.ok(transient instanceof WorkflowProviderError);
  assert.equal(transient.message, "529 overloaded");
  assert.equal(transient.retryable, true);
  assert.deepEqual(transient.details, {
    stopReason: "error",
    retryable: true,
    provider: "anthropic",
    model: "claude-test",
    api: "anthropic-messages",
  });

  const quota = providerErrorFromMessages([
    assistantMessage({ stopReason: "error", errorMessage: "429 insufficient_quota" }),
  ]);
  assert.ok(quota instanceof WorkflowProviderError);
  assert.equal(quota.retryable, false);
});

test("retry delays are full jitter under a capped exponential ceiling", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 20].map((attempt) => agentRetryDelayMs(attempt, () => 0.5)),
    [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000],
  );
  // Agents that failed together draw different delays, anywhere from none up to the ceiling.
  assert.deepEqual([0, 0.25, 0.999].map((draw) => agentRetryDelayMs(3, () => draw)), [0, 1_000, 3_996]);
});

test("runAgent retries a transient provider failure in the same progress row", async () => {
  const sessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "503 service unavailable", outputTokens: 4 })] },
    { messages: [assistantMessage({ text: "recovered", outputTokens: 2 })] },
  ]);
  const delays: number[] = [];
  const progress = createProgress();
  const usage = createWorkflowUsageRecorder();
  const rc = createRunContext({
    createSession: sessions.createSession,
    agentRetries: 1,
    retryScheduler: immediateScheduler(delays),
    progress,
    usage,
  });
  const result = await runAgent(rc, "hello", { label: "retrying", phase: "Find" });

  assert.equal(result, "recovered");
  assert.deepEqual(rc.diagnostics.snapshot().warnings, { provider_retry: 1 });
  assert.deepEqual(delays, [500]);
  assert.equal(sessions.sessionsCreated(), 2);
  assert.equal(sessions.promptCalls(), 2);
  assert.equal(sessions.disposeCalls(), 2);
  assert.equal(progress.events.filter((event) => event === "queued:retrying").length, 1);
  assert.equal(progress.events.filter((event) => event === "start:retrying").length, 1);
  assert.equal(progress.events.filter((event) => event === "done:retrying").length, 1);
  assert.equal(progress.events.some((event) => event.startsWith("failed:retrying")), false);
  assert.equal(progress.events.some((event) => event.includes("retry 1/1 in 500ms")), true);
  assert.equal(usage.snapshot().agents.length, 2);
  assert.equal(usage.snapshot().totals.output, 6);
});

test("runAgent logs pi's in-session turn retries and records the dropped failed attempt's usage", async () => {
  const failed = assistantMessage({ stopReason: "error", errorMessage: "404 Provider returned error", outputTokens: 4 });
  const sessions = scriptedSessions([
    {
      // pi removes a retried turn's failed message from session.messages before retrying it.
      events: [
        { type: "message_end", message: failed },
        { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2_000, errorMessage: "404 Provider returned error" },
      ],
      messages: [assistantMessage({ text: "recovered", outputTokens: 2 })],
    },
  ]);
  const progress = createProgress();
  const usage = createWorkflowUsageRecorder();
  const rc = createRunContext({ createSession: sessions.createSession, progress, usage });
  const result = await runAgent(rc, "hello", { label: "turn-retry", phase: "Find" });

  assert.equal(result, "recovered");
  assert.deepEqual(rc.diagnostics.snapshot().warnings, { turn_retry: 1 });
  assert.ok(progress.events.includes(
    "log:turn-retry: transient provider failure (404 Provider returned error); retrying turn 1/3 in 2000ms",
  ));
  assert.equal(usage.snapshot().totals.output, 6);
});

test("runAgent surfaces the final typed provider failure after retry exhaustion", async () => {
  const sessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "network error: reset" })] },
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "503 still unavailable" })] },
  ]);
  const delays: number[] = [];
  const progress = createProgress();
  let failure: unknown;
  try {
    await runAgent(
      createRunContext({
        createSession: sessions.createSession,
        agentRetries: 1,
        retryScheduler: immediateScheduler(delays),
        progress,
      }),
      "hello",
      { label: "exhausted" },
    );
  } catch (error) {
    failure = error;
  }

  assert.ok(failure instanceof WorkflowProviderError);
  assert.equal(failure.message, "503 still unavailable");
  assert.equal(failure.retryable, true);
  assert.deepEqual(delays, [500]);
  assert.equal(progress.events.filter((event) => event.startsWith("failed:exhausted")).length, 1);
  assert.equal(progress.events.some((event) => event.includes("after 1 retries; giving up")), true);
});

test("runAgent does not retry non-transient provider or schema failures", async () => {
  const quotaSessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "429 insufficient_quota" })] },
  ]);
  const quotaDelays: number[] = [];
  await assert.rejects(
    () => runAgent(
      createRunContext({
        createSession: quotaSessions.createSession,
        agentRetries: 3,
        retryScheduler: immediateScheduler(quotaDelays),
      }),
      "hello",
      { label: "quota" },
    ),
    (error) => error instanceof WorkflowProviderError && error.retryable === false,
  );
  assert.deepEqual(quotaDelays, []);
  assert.equal(quotaSessions.sessionsCreated(), 1);

  const schemaSessions = scriptedSessions([
    { messages: [assistantMessage({ text: "plain text only" })] },
  ]);
  const schemaDelays: number[] = [];
  await assert.rejects(
    () => runAgent(
      createRunContext({
        createSession: schemaSessions.createSession,
        agentRetries: 3,
        retryScheduler: immediateScheduler(schemaDelays),
      }),
      "hello",
      { label: "schema", schema: Type.Object({ ok: Type.Boolean() }) },
    ),
    WorkflowStructuredOutputError,
  );
  assert.deepEqual(schemaDelays, []);
  assert.equal(schemaSessions.sessionsCreated(), 1);
  assert.equal(schemaSessions.promptCalls(), 3);
});

test("provider retries remain inside the original abort scope", async () => {
  const sessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "network timeout" })] },
  ]);
  const controller = new AbortController();
  const abortError = new WorkflowAbortError("host cancelled during retry delay");
  const scheduler: AgentRetryScheduler = {
    async sleep(_delayMs, signal) {
      controller.abort(abortError);
      assert.equal(signal?.aborted, true);
      throw signal?.reason;
    },
  };

  await assert.rejects(
    () => runAgent(
      createRunContext({
        createSession: sessions.createSession,
        agentRetries: 2,
        retryScheduler: scheduler,
        signal: controller.signal,
      }),
      "hello",
      { label: "cancelled" },
    ),
    (error) => error === abortError,
  );
  assert.equal(sessions.sessionsCreated(), 1);
});

test("retry backoff cannot outlive the original agent timeout", async () => {
  const sessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "network timeout" })] },
  ]);
  const scheduler: AgentRetryScheduler = {
    async sleep(_delayMs, signal) {
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    },
  };

  await assert.rejects(
    () => runAgent(
      createRunContext({
        createSession: sessions.createSession,
        agentRetries: 1,
        agentTimeoutMs: 5,
        retryScheduler: scheduler,
      }),
      "hello",
      { label: "timed-out" },
    ),
    WorkflowAgentTimeoutError,
  );
  assert.equal(sessions.sessionsCreated(), 1);
});

test("failed-attempt usage can exhaust the budget before a retry starts", async () => {
  const usage = createWorkflowUsageRecorder();
  const sessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "503 overloaded", outputTokens: 5 })] },
  ]);
  const delays: number[] = [];
  await assert.rejects(
    () => runAgent(
      createRunContext({
        createSession: sessions.createSession,
        agentRetries: 2,
        retryScheduler: immediateScheduler(delays),
        usage,
        budget: createBudget(5, usage),
      }),
      "hello",
      { label: "budgeted" },
    ),
    WorkflowBudgetExceededError,
  );
  assert.deepEqual(delays, []);
  assert.equal(sessions.sessionsCreated(), 1);
  assert.equal(usage.snapshot().totals.output, 5);
});

for (const outcome of ["budget exhausted", "last admission used during backoff", "retry succeeds"] as const) {
  test(`an isolated retry keeps changes until a replacement starts (${outcome})`, async () => {
    const cwd = await createGitRepo();
    try {
      let isolated: string | undefined;
      const sessions = scriptedSessions([
        {
          async onPrompt() {
            assert.ok(isolated && isolated !== cwd);
            await writeFile(join(isolated, "tracked.txt"), "work before interruption\n");
          },
          messages: [assistantMessage({ stopReason: "error", errorMessage: "503 overloaded", outputTokens: 5 })],
        },
        { messages: [assistantMessage({ text: "recovered" })] },
      ]);
      const agentLimiter = new WorkflowAgentLimiter(2);
      const usage = createWorkflowUsageRecorder();
      const rc = createRunContext({
        cwd,
        runId: "partial-review",
        agentRetries: 2,
        agentLimiter,
        retryScheduler: {
          async sleep() {
            if (outcome === "last admission used during backoff") agentLimiter.admit(undefined);
          },
        },
        usage,
        budget: createBudget(outcome === "budget exhausted" ? 5 : 100, usage),
        createSession: async (options) => {
          isolated ??= options.cwd;
          return sessions.createSession(options);
        },
      });
      const attempt = runAgent(rc, "fix", { label: "repair", isolation: "worktree" });
      const patch = join(cwd, ".pi", ".workflow-runs", "partial-review.repair.patch");
      if (outcome === "retry succeeds") {
        await attempt;
        assert.equal(sessions.promptCalls(), 2);
        await assert.rejects(access(patch), { code: "ENOENT" });
      } else {
        await assert.rejects(attempt, outcome === "budget exhausted" ? WorkflowBudgetExceededError : WorkflowAgentLimitError);
        assert.equal(sessions.promptCalls(), 1);
        assert.ok((await readFile(patch, "utf8")).includes("+work before interruption"));
      }
      assert.ok(isolated);
      await assert.rejects(access(isolated), { code: "ENOENT" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test("each retry consumes live-agent admission", async () => {
  const sessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "503 overloaded" })] },
    { messages: [assistantMessage({ text: "must not be prompted" })] },
  ]);
  const delays: number[] = [];
  await assert.rejects(
    () => runAgent(
      createRunContext({
        createSession: sessions.createSession,
        agentRetries: 1,
        retryScheduler: immediateScheduler(delays),
        agentLimiter: new WorkflowAgentLimiter(1),
      }),
      "hello",
      { label: "limited" },
    ),
    WorkflowAgentLimitError,
  );
  assert.deepEqual(delays, [500]);
  assert.equal(sessions.sessionsCreated(), 2);
  assert.equal(sessions.promptCalls(), 1);
  assert.equal(sessions.disposeCalls(), 2);
});

test("exhausted provider failures keep parallel default and settled semantics", async () => {
  const defaultSessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "503 overloaded" })] },
  ]);
  const defaults = await parallel([
    () => runAgent(
      createRunContext({ createSession: defaultSessions.createSession }),
      "hello",
      { label: "default" },
    ),
  ]);
  assert.deepEqual(defaults, [null]);

  const settledSessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "503 overloaded" })] },
  ]);
  const settled = await parallel([
    () => runAgent(
      createRunContext({ createSession: settledSessions.createSession }),
      "hello",
      { label: "settled" },
    ),
  ], { settled: true });
  assert.deepEqual(settled, [{
    ok: false,
    error: {
      name: "WorkflowProviderError",
      message: "503 overloaded",
      code: "WORKFLOW_PROVIDER_ERROR",
      details: {
        stopReason: "error",
        retryable: true,
        provider: "anthropic",
        model: "claude-test",
        api: "anthropic-messages",
      },
    },
  }]);
});

test("a background run treats a short 429 as a retryable throttle, not a usage-window pause", async () => {
  const sessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "HTTP 429 Too Many Requests; retry-after: 60" })] },
    { messages: [assistantMessage({ text: "still runs" })] },
  ]);
  const controller = new AbortController();
  const rc = createRunContext({
    createSession: sessions.createSession,
    usageLimit: { kind: "pause" },
    signal: controller.signal,
  });

  const settled = await parallel([
    () => runAgent(rc, "first", { label: "throttled" }),
    () => runAgent(rc, "second", { label: "sibling" }),
  ], { limit: 1, signal: controller.signal, abortController: controller, settled: true });

  assert.equal(controller.signal.aborted, false);
  assert.deepEqual(settled, [
    {
      ok: false,
      error: {
        name: "WorkflowProviderError",
        message: "HTTP 429 Too Many Requests; retry-after: 60",
        code: "WORKFLOW_PROVIDER_ERROR",
        details: { stopReason: "error", retryable: true, provider: "anthropic", model: "claude-test", api: "anthropic-messages" },
      },
    },
    { ok: true, value: "still runs" },
  ]);
  assert.equal(sessions.sessionsCreated(), 2);
});

test("a background run pauses on a subscription window whose reset is hours away, aborting queued work", async () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const sessions = scriptedSessions([
    {
      messages: [assistantMessage({
        stopReason: "error",
        // Subscription windows arrive as retryable 429 rate_limit_errors: only the reset says it is not a throttle.
        errorMessage: "429 rate_limit_error: This request would exceed your account's rate limit. anthropic-ratelimit-unified-reset: 2026-12-10T15:00:00Z",
      })],
    },
    { messages: [assistantMessage({ text: "must not start" })] },
  ]);
  const controller = new AbortController();
  const rc = createRunContext({
    createSession: sessions.createSession,
    usageLimit: { kind: "pause" },
    retryScheduler: { async sleep() {}, now: () => now },
    signal: controller.signal,
  });

  await assert.rejects(
    () => parallel([
      () => runAgent(rc, "first", { label: "limited" }),
      () => runAgent(rc, "second", { label: "queued" }),
    ], { limit: 1, signal: controller.signal, abortController: controller }),
    (error) => error instanceof WorkflowProviderUsageLimitError && error.details.resetAt === Date.parse("2026-12-10T15:00:00Z"),
  );
  assert.equal(controller.signal.aborted, true);
  assert.equal(sessions.sessionsCreated(), 1);
  assert.equal(sessions.promptCalls(), 1);
});

/** A clock that only moves when a backoff or cooldown sleeps, so waits are exact. */
function steppedClock(start: number): AgentRetryScheduler & { readonly sleeps: number[] } {
  let now = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => now,
    random: () => 0.5,
    async sleep(delayMs, signal) {
      if (signal?.aborted) throw signal.reason;
      sleeps.push(delayMs);
      now += delayMs;
    },
  };
}

function failedTurn(errorMessage: string): { messages: AssistantMessage[]; events: AgentSessionEvent[] } {
  const message = assistantMessage({ stopReason: "error", errorMessage });
  return { messages: [message], events: [{ type: "message_end", message }] };
}

test("a whole-agent retry backs off outside the concurrency slot, so a queued agent runs meanwhile", async () => {
  let queuedRan!: () => void;
  const queuedDone = new Promise<void>((resolve) => {
    queuedRan = resolve;
  });
  const sessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "529 overloaded" })] },
    { messages: [assistantMessage({ text: "queued" })], onPrompt: () => queuedRan() },
    { messages: [assistantMessage({ text: "retried" })] },
  ]);
  const delays: number[] = [];
  const progress = createProgress();
  const rc = createRunContext({
    createSession: sessions.createSession,
    progress,
    semaphore: new Semaphore(1),
    agentRetries: 1,
    retryScheduler: {
      // The backoff ends only once the queued agent has run, which it can only do in the slot this one gave back.
      async sleep(delayMs) {
        delays.push(delayMs);
        await queuedDone;
      },
      random: () => 0.5,
    },
  });

  const results = await Promise.all([
    runAgent(rc, "first", { label: "retried" }),
    runAgent(rc, "second", { label: "queued" }),
  ]);

  assert.deepEqual(results, ["retried", "queued"]);
  assert.deepEqual(delays, [500]);
  assert.deepEqual(progress.events.filter((event) => event.startsWith("done:")), ["done:queued", "done:retried"]);
});

test("a throttle cools its provider down, and an agent queued behind it gives its slot back and waits", async () => {
  const clock = steppedClock(Date.parse("2026-12-10T12:00:00Z"));
  const sessions = scriptedSessions([
    failedTurn("HTTP 429 Too Many Requests; retry-after: 30"),
    { messages: [assistantMessage({ text: "after cooldown" })] },
  ]);
  const progress = createProgress();
  const rc = createRunContext({
    createSession: sessions.createSession,
    progress,
    hostModel: testModel("anthropic", "claude-test"),
    semaphore: new Semaphore(1),
    agentRetries: 0,
    providerCooldowns: new ProviderCooldowns(),
    retryScheduler: clock,
  });

  const results = await parallel([
    () => runAgent(rc, "first", { label: "throttled" }),
    () => runAgent(rc, "second", { label: "waiting" }),
  ]);

  assert.deepEqual(results, [null, "after cooldown"]);
  // The waiting agent opened no session while the provider cooled down.
  assert.equal(sessions.sessionsCreated(), 2);
  assert.deepEqual(clock.sleeps, [30_000]);
  // The run that started the cooldown logs it once, not again for its own waiting agents.
  assert.deepEqual(progress.events.filter((event) => event.startsWith("log:anthropic")), ["log:anthropic throttled: cooldown 30s"]);
  assert.deepEqual(rc.diagnostics.snapshot().providerCooldowns, [{ provider: "anthropic", throttles: 1, waitMs: 30_000 }]);
});

test("a cooldown another run started holds back this run's new agents, and this run logs the wait", async () => {
  const start = Date.parse("2026-12-10T12:00:00Z");
  const clock = steppedClock(start);
  const cooldowns = new ProviderCooldowns();
  cooldowns.throttle("anthropic", start, 45_000);
  const sessions = scriptedSessions([{ messages: [assistantMessage({ text: "after cooldown" })] }]);
  const progress = createProgress();
  const rc = createRunContext({
    createSession: sessions.createSession,
    progress,
    hostModel: testModel("anthropic", "claude-test"),
    providerCooldowns: cooldowns,
    retryScheduler: clock,
  });

  assert.equal(await runAgent(rc, "prompt", { label: "waiting" }), "after cooldown");
  assert.deepEqual(clock.sleeps, [45_000]);
  assert.deepEqual(progress.events.filter((event) => event.startsWith("log:")), [
    "log:anthropic is cooling down after a rate limit: new agents wait 45s before starting",
  ]);
  assert.deepEqual(rc.diagnostics.snapshot().providerCooldowns, [{ provider: "anthropic", throttles: 0, waitMs: 45_000 }]);
});

test("a retry waits out its provider's cooldown after its own backoff", async () => {
  const clock = steppedClock(Date.parse("2026-12-10T12:00:00Z"));
  const sessions = scriptedSessions([
    failedTurn("429 rate_limit_error"),
    { messages: [assistantMessage({ text: "recovered" })] },
  ]);
  const cooldowns = new ProviderCooldowns();
  const rc = createRunContext({
    createSession: sessions.createSession,
    hostModel: testModel("anthropic", "claude-test"),
    agentRetries: 1,
    providerCooldowns: cooldowns,
    retryScheduler: clock,
  });

  assert.equal(await runAgent(rc, "prompt", { label: "throttled" }), "recovered");
  // No reset hint: the first episode cools down for the equal-jitter backoff (5s + 5s × 0.5). The retry's own
  // backoff (500ms) comes off it.
  assert.deepEqual(clock.sleeps, [500, 7_000]);
  assert.equal(cooldowns.active("anthropic", Date.parse("2026-12-10T12:00:00Z") + 7_500), undefined);
});

test("a running agent between retry passes shows what it waits for, so its row does not read as idle", async () => {
  const clock = steppedClock(Date.parse("2026-12-10T12:00:00Z"));
  const sessions = scriptedSessions([
    failedTurn("429 rate_limit_error"),
    { messages: [assistantMessage({ text: "recovered" })] },
  ]);
  const progress = createProgress();
  const rc = createRunContext({
    createSession: sessions.createSession,
    progress,
    hostModel: testModel("anthropic", "claude-test"),
    agentRetries: 1,
    providerCooldowns: new ProviderCooldowns(),
    retryScheduler: clock,
  });

  assert.equal(await runAgent(rc, "prompt", { label: "throttled" }), "recovered");
  assert.deepEqual(progress.events.filter((event) => event.startsWith("waiting:")), [
    "waiting:throttled:retry backoff",
    "waiting:throttled:provider cooldown",
    "waiting:throttled:agent slot",
    "waiting:throttled:none",
  ]);
});

test("a skip ends a retrying agent's wait for a concurrency slot, without waiting for the agent that holds it", async () => {
  const holderStarted = Promise.withResolvers<void>();
  const holding = Promise.withResolvers<void>();
  const sessions = scriptedSessions([
    { messages: [assistantMessage({ stopReason: "error", errorMessage: "529 overloaded" })] },
    {
      messages: [assistantMessage({ text: "held" })],
      onPrompt: async () => {
        holderStarted.resolve();
        await holding.promise;
      },
    },
  ]);
  const base = createProgress();
  const skips = new Map<number, () => void>();
  const rc = createRunContext({
    createSession: sessions.createSession,
    progress: {
      ...base,
      agentStart(id, skip, idleAfterMs) {
        base.agentStart(id, skip, idleAfterMs);
        if (skip) skips.set(id, skip);
      },
    },
    semaphore: new Semaphore(1),
    agentRetries: 1,
    retryScheduler: {
      // The holder takes the slot during the backoff and keeps it.
      async sleep() {
        await holderStarted.promise;
      },
      random: () => 0.5,
    },
  });

  const retried = runAgent(rc, "first", { label: "retried" });
  const holder = runAgent(rc, "second", { label: "holder" });
  await holderStarted.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(base.events.includes("waiting:retried:agent slot"));
  skips.get(1)?.();

  await assert.rejects(retried, WorkflowAgentSkippedError);
  assert.ok(base.events.includes("skipped:retried"));
  holding.resolve();
  assert.equal(await holder, "held");
});

test("a synchronous run that reaches a usage window admits no new agents, while agents already running finish", async () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const resetAt = Date.parse("2026-12-10T15:00:00Z");
  let limitHit!: () => void;
  const limited = new Promise<void>((resolve) => {
    limitHit = resolve;
  });
  const window = failedTurn("429 rate_limit_error: anthropic-ratelimit-unified-reset: 2026-12-10T15:00:00Z");
  const sessions = scriptedSessions([
    { ...window, onPrompt: () => limitHit() },
    // Already running when the window is reached: it finishes.
    { messages: [assistantMessage({ text: "finished" })], onPrompt: async () => await limited },
  ]);
  const progress = createProgress();
  const controller = new AbortController();
  const rc = createRunContext({
    createSession: sessions.createSession,
    progress,
    semaphore: new Semaphore(2),
    usageLimit: { kind: "breaker", breaker: new UsageLimitBreaker() },
    retryScheduler: { async sleep() {}, now: () => now },
    signal: controller.signal,
  });

  const results = await parallel([
    () => runAgent(rc, "first", { label: "limited" }),
    () => runAgent(rc, "second", { label: "running" }),
    () => runAgent(rc, "third", { label: "queued" }),
  ], { signal: controller.signal, abortController: controller });
  const later = await runAgent(rc, "fourth", { label: "later" }).catch((error: unknown) => error);

  assert.deepEqual(results, [null, "finished", null]);
  assert.equal(controller.signal.aborted, false);
  // The queued agent and the later call failed fast, without a session.
  assert.equal(sessions.sessionsCreated(), 2);
  assert.ok(later instanceof WorkflowUsageLimitReachedError);
  assert.equal(later.refused, true);
  assert.equal(later.code, "WORKFLOW_PROVIDER_USAGE_LIMIT");
  assert.equal(
    later.message,
    "The anthropic usage limit was reached (resets 2026-12-10T15:00:00.000Z), so this run starts no new agents; resume it once the limit lifts.",
  );
  assert.deepEqual(progress.events.filter((event) => event.startsWith("log:")), [
    "log:anthropic usage limit reached (resets 2026-12-10T15:00:00.000Z); starting no new agents, running ones finish",
  ]);
  const snapshot = rc.diagnostics.snapshot();
  assert.equal(snapshot.counts.refusedUsageLimit, 3);
  assert.deepEqual(snapshot.usageLimit, { provider: "anthropic", resetAt });
});

test("a synchronous run without the breaker keeps a usage window an ordinary provider failure", async () => {
  const sessions = scriptedSessions([failedTurn("429 insufficient_quota")]);
  const rc = createRunContext({ createSession: sessions.createSession, agentRetries: 1 });

  await assert.rejects(
    () => runAgent(rc, "prompt", { label: "quota" }),
    (error) => error instanceof WorkflowProviderError && !error.retryable,
  );
  assert.equal(sessions.sessionsCreated(), 1);
});

test("a turn that hits a usage window stops its session's own retries, and the window still decides the outcome", async () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const window = failedTurn("429 rate_limit_error: anthropic-ratelimit-unified-reset: 2026-12-10T15:00:00Z");
  // pi drops a turn it retries from the session's messages, so the failure is visible only as it ends.
  const omitted = { messages: [], events: window.events };

  const sync = scriptedSessions([omitted]);
  await assert.rejects(
    () => runAgent(createRunContext({
      createSession: sync.createSession,
      usageLimit: { kind: "breaker", breaker: new UsageLimitBreaker() },
      retryScheduler: { async sleep() {}, now: () => now },
    }), "prompt", { label: "sync" }),
    (error) => error instanceof WorkflowUsageLimitReachedError && !error.refused,
  );
  assert.equal(sync.abortCalls(), 1);

  const background = scriptedSessions([omitted]);
  await assert.rejects(
    () => runAgent(createRunContext({
      createSession: background.createSession,
      usageLimit: { kind: "pause" },
      retryScheduler: { async sleep() {}, now: () => now },
    }), "prompt", { label: "background" }),
    (error) => error instanceof WorkflowProviderUsageLimitError && error.details.resetAt === Date.parse("2026-12-10T15:00:00Z"),
  );
  assert.equal(background.abortCalls(), 1);

  // A run that acts on no usage window leaves pi's retries alone.
  const neither = scriptedSessions([{ messages: window.messages, events: window.events }]);
  await assert.rejects(
    () => runAgent(createRunContext({ createSession: neither.createSession, retryScheduler: { async sleep() {}, now: () => now } }), "prompt"),
    WorkflowProviderError,
  );
  assert.equal(neither.abortCalls(), 0);
});
