import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  WorkflowAgentLimiter,
  WorkflowAgentLimitError,
  WorkflowAgentTimeoutError,
} from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import { WorkflowAbortError } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import { UsageLimitBreaker, WorkflowUsageLimitReachedError } from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import type { JournalIdentity, WorkflowJournal } from "../.pi/extensions/pi-workflow-engine/src/journal.ts";
import type { AgentRunnerSession, CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import {
  DEFAULT_SESSION_MODEL,
  assistantTextMessage,
  commandNames,
  createAgentRunnerSession,
  createFakeWorktreeRegistry,
  createProgress,
  createRunContext,
  runAgent,
} from "./agent-runner-fixtures.ts";

function textSession(
  overrides: Partial<Pick<AgentRunnerSession, "prompt" | "abort" | "dispose">> = {},
): Awaited<ReturnType<CreateAgentSession>> {
  return {
    session: createAgentRunnerSession({
      messages: [assistantTextMessage("done")],
      model: DEFAULT_SESSION_MODEL,
      getLastAssistantText: () => "done",
      ...overrides,
    }),
  };
}

test("queued agents share the run limit and excess work never reaches the model", async () => {
  let releaseFirst: (() => void) | undefined;
  let firstStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  let promptCalls = 0;
  const createSession: CreateAgentSession = async () =>
    textSession({
      async prompt() {
        promptCalls++;
        if (promptCalls === 1) {
          firstStarted?.();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      },
    });
  const limiter = new WorkflowAgentLimiter(1);
  const rc = createRunContext({ createSession, agentLimiter: limiter });

  const first = runAgent(rc, "first");
  await started;
  const queued = runAgent(rc, "queued");
  releaseFirst?.();

  assert.equal(await first, "done");
  await assert.rejects(
    queued,
    (error: unknown) =>
      error instanceof WorkflowAgentLimitError && error.code === "WORKFLOW_AGENT_LIMIT_EXCEEDED" && error.maxAgents === 1,
  );
  assert.equal(promptCalls, 1);
});

test("agent timeout aborts and disposes the session, then releases the semaphore", async () => {
  let sessions = 0;
  let aborts = 0;
  let disposals = 0;
  const createSession: CreateAgentSession = async () => {
    sessions++;
    if (sessions === 1) {
      return textSession({
        prompt: async () => await new Promise<void>(() => {}),
        abort: async () => {
          aborts++;
        },
        dispose: () => {
          disposals++;
        },
      });
    }
    return textSession({ dispose: () => disposals++ });
  };
  const rc = createRunContext({
    createSession,
    agentLimiter: new WorkflowAgentLimiter(2),
    agentTimeoutMs: 10,
  });

  await assert.rejects(
    () => runAgent(rc, "hang", { label: "slow" }),
    (error: unknown) =>
      error instanceof WorkflowAgentTimeoutError &&
      error.code === "WORKFLOW_AGENT_TIMEOUT" &&
      error.label === "slow" &&
      error.timeoutMs === 10,
  );
  assert.equal(await runAgent(rc, "after timeout"), "done");
  assert.equal(aborts, 1);
  assert.equal(disposals, 2);
});

test("timed-out isolated agents remove their disposable worktree", async () => {
  const fake = createFakeWorktreeRegistry({ repoCwd: process.cwd() });
  const rc = createRunContext({
    cwd: process.cwd(),
    createSession: async () => textSession({ prompt: async () => await new Promise<void>(() => {}) }),
    agentLimiter: new WorkflowAgentLimiter(1),
    agentTimeoutMs: 10,
    worktrees: fake.registry,
  });

  await assert.rejects(
    () => runAgent(rc, "isolated hang", { isolation: "worktree", resume: "off" }),
    WorkflowAgentTimeoutError,
  );
  assert.ok(commandNames(fake.calls).includes("worktree remove"));
});

test("host cancellation takes precedence over the per-agent timeout", async () => {
  const controller = new AbortController();
  const hostError = new WorkflowAbortError("host cancelled");
  const rc = createRunContext({
    createSession: async () => textSession({ prompt: async () => await new Promise<void>(() => {}) }),
    agentLimiter: new WorkflowAgentLimiter(1),
    agentTimeoutMs: 50,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(hostError), 5);

  await assert.rejects(
    () => runAgent(rc, "cancel me"),
    (error: unknown) => error === hostError,
  );
});

test("a replay hit consumes neither a live-agent admission nor provider work", async () => {
  let recorded:
    | { readonly key: string; readonly result: unknown; readonly identity: JournalIdentity }
    | undefined;
  const recordingJournal: WorkflowJournal = {
    has: () => true,
    lookup: () => ({ hit: false }),
    async record(key, result, identity) {
      recorded = { key, result, identity };
      return { ok: true };
    },
  };
  const first = createRunContext({
    cwd: process.cwd(),
    createSession: async () => textSession(),
    journal: recordingJournal,
  });
  await runAgent(first, "cache me", { resume: "read-only" });
  assert.ok(recorded);

  const replayJournal: WorkflowJournal = {
    has: () => true,
    lookup: (key) => key === recorded?.key ? { hit: true, value: recorded.result } : { hit: false },
    async record() {
      return { ok: true };
    },
  };
  const limiter = new WorkflowAgentLimiter(1);
  const replayPrompts: string[] = [];
  const replay = createRunContext({
    cwd: process.cwd(),
    createSession: async () =>
      textSession({
        prompt: async () => {
          replayPrompts.push("prompt");
        },
      }),
    agentLimiter: limiter,
    journal: replayJournal,
  });

  assert.equal(await runAgent(replay, "cache me", { resume: "read-only" }), "done");
  assert.equal(await runAgent(replay, "one live call", { resume: "off" }), "done");
  assert.deepEqual(replayPrompts, ["prompt"]);
});

test("an exhausted agent limit refuses a live call before it is queued, so no session is built", async () => {
  let sessionsBuilt = 0;
  const progress = createProgress();
  const limiter = new WorkflowAgentLimiter(1);
  limiter.admit(undefined);
  const rc = createRunContext({
    createSession: async () => {
      sessionsBuilt++;
      return textSession();
    },
    agentLimiter: limiter,
    progress,
  });

  await assert.rejects(runAgent(rc, "refused", { label: "refused" }), WorkflowAgentLimitError);

  assert.equal(sessionsBuilt, 0);
  // Refused before it was queued, so it has no row, like a spent budget's refusals.
  assert.deepEqual(progress.events, ["log:agent limit of 1 reached; refusing further agents"]);
  assert.equal(rc.diagnostics.snapshot().counts.refusedLimit, 1);
});

test("a call queued while the agent limit runs out is refused on slot entry, before it builds a session", async () => {
  let sessionsBuilt = 0;
  const progress = createProgress();
  const rc = createRunContext({
    createSession: async () => {
      sessionsBuilt++;
      return textSession();
    },
    agentLimiter: new WorkflowAgentLimiter(1),
    progress,
  });

  // Both pass the check before queueing; the second waits for the slot while the first takes the last admission.
  const first = runAgent(rc, "first", { label: "first" });
  const second = runAgent(rc, "second", { label: "second" });

  assert.equal(await first, "done");
  await assert.rejects(second, WorkflowAgentLimitError);
  assert.equal(sessionsBuilt, 1);
  assert.ok(progress.events.some((event) => event.startsWith("failed:second:WorkflowAgentLimitError")), progress.events.join("\n"));
  assert.equal(progress.events.includes("start:second"), false);
});

test("outside a resume, a call that could replay is refused before it queues, so it builds no session or row", async () => {
  let sessionsBuilt = 0;
  const createSession: CreateAgentSession = async () => {
    sessionsBuilt++;
    return textSession();
  };
  const progress = createProgress();
  const exhausted = new WorkflowAgentLimiter(1);
  exhausted.admit(undefined);
  // A call with no tools replays on its prompt alone, but a run that resumes nothing has no journal to replay from.
  await assert.rejects(
    runAgent(createRunContext({ cwd: process.cwd(), createSession, agentLimiter: exhausted, progress }), "summarize", { label: "toolless", tools: [] }),
    WorkflowAgentLimitError,
  );
  const breaker = new UsageLimitBreaker();
  breaker.trip({ stopReason: "error", providerMessage: "usage window", provider: "anthropic" });
  await assert.rejects(
    runAgent(createRunContext({ cwd: process.cwd(), createSession, usageLimit: { kind: "breaker", breaker }, progress }), "summarize", { label: "toolless", tools: [] }),
    WorkflowUsageLimitReachedError,
  );

  assert.equal(sessionsBuilt, 0);
  assert.equal(progress.events.some((event) => event.startsWith("queued:")), false);
});

test("a call that may replay in a resumed run is not refused early once the agent limit is spent", async () => {
  let recorded: { readonly key: string; readonly result: unknown } | undefined;
  const recordingJournal: WorkflowJournal = {
    has: () => true,
    lookup: () => ({ hit: false }),
    async record(key, result) {
      recorded = { key, result };
      return { ok: true };
    },
  };
  await runAgent(createRunContext({ cwd: process.cwd(), createSession: async () => textSession(), journal: recordingJournal }), "replay me", {
    resume: "read-only",
  });
  assert.ok(recorded);

  const exhausted = new WorkflowAgentLimiter(1);
  exhausted.admit(undefined);
  const replay = createRunContext({
    cwd: process.cwd(),
    createSession: async () => textSession(),
    agentLimiter: exhausted,
    resuming: true,
    journal: {
      has: () => true,
      lookup: (key) => key === recorded?.key ? { hit: true, value: recorded.result } : { hit: false },
      async record() {
        return { ok: true };
      },
    },
  });

  assert.equal(await runAgent(replay, "replay me", { resume: "read-only" }), "done");
  await assert.rejects(runAgent(replay, "live", { resume: "off" }), WorkflowAgentLimitError);
});

test("in a resumed run, a call the journal has no entry for is refused before it builds a session", async () => {
  const exhausted = new WorkflowAgentLimiter(1);
  exhausted.admit(undefined);
  const rc = createRunContext({
    cwd: process.cwd(),
    createSession: async () => assert.fail("a refused call must not build a session"),
    agentLimiter: exhausted,
    resuming: true,
    journal: {
      has: () => false,
      lookup: () => assert.fail("a call with no entry has nothing to look up"),
      async record() {
        return { ok: true };
      },
    },
  });

  await assert.rejects(runAgent(rc, "new work", { resume: "read-only" }), WorkflowAgentLimitError);
});

test("a sub-workflow allotment admits against its own cap first, then its parent's", () => {
  const parent = new WorkflowAgentLimiter(3);
  const child = new WorkflowAgentLimiter(2, parent);

  child.admit(undefined);
  child.admit(undefined);
  assert.deepEqual([child.remaining(), parent.remaining()], [0, 1]);
  assert.throws(
    () => child.assertAvailable(),
    (error: unknown) => error instanceof WorkflowAgentLimitError && error.allotment && /Sub-workflow agent allotment of 2/.test(error.message),
  );

  // A slice larger than what the parent has left stops at the parent's limit, which its error names.
  const wide = new WorkflowAgentLimiter(5, parent);
  wide.admit(undefined);
  assert.deepEqual([wide.remaining(), parent.remaining()], [0, 0]);
  assert.throws(
    () => wide.admit(undefined),
    (error: unknown) => error instanceof WorkflowAgentLimitError && !error.allotment && error.maxAgents === 3,
  );
  assert.equal(wide.remaining(), 0);
});
