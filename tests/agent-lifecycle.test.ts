import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  agentIdleAfterMs,
  agentMaxOutputTokens,
  agentMaxTurns,
  agentTimeoutMs,
  AgentTurnWatch,
} from "../.pi/extensions/pi-workflow-engine/src/agent-lifecycle.ts";
import { WorkflowAgentTimeoutError } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import { wrapUpMessage } from "../.pi/extensions/pi-workflow-engine/src/agent-output-limit.ts";
import type { AgentRunnerSession, CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { promptAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-session.ts";
import { createBudget } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import {
  AGENT_TEXT_EXCERPT_CHARS,
  completeStructuredAnswer,
  jsonCandidates,
  patchFileLabel,
  writeSalvagedPatch,
} from "../.pi/extensions/pi-workflow-engine/src/agent-salvage.ts";
import { WorkflowAgentSkippedError } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import { formatRunHealth } from "../.pi/extensions/pi-workflow-engine/src/run-health.ts";
import { WorkflowStructuredOutputError } from "../.pi/extensions/pi-workflow-engine/src/structured-output.ts";
import { createWorkflowUsageRecorder } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import {
  assistantTextMessage,
  createAgentRunnerSession,
  createFakeWorktreeRegistry,
  createProgress,
  createRunContext,
  executeTestFinalAnswer,
  runAgent,
} from "./agent-runner-fixtures.ts";

type SessionMessage = AgentRunnerSession["messages"][number];

interface ScriptedAgent {
  /** Tool turns it takes before it answers on its own. */
  readonly toolTurns: number;
  /** Whether it answers once a steered request reaches it. */
  readonly obeys: boolean;
  /** Each tool turn's call; by default a new file each turn. */
  readonly call?: (turn: number) => { readonly name: string; readonly args: Readonly<Record<string, string>> };
  /** Text it writes beside each tool call. */
  readonly note?: (turn: number) => string;
  /** Pause between its turns, so timers can fire. */
  readonly turnDelayMs?: number;
  readonly onTurn?: (turn: number) => void;
}

interface ScriptedLog {
  readonly steered: string[];
  readonly toolSets: string[][];
  turns: number;
}

/**
 * A fake agent loop: each turn starts and ends an assistant message, a steered request reaches it as a user message
 * at the start of its next turn, and abort ends the loop.
 */
function scriptedSessions(agent: ScriptedAgent, log: ScriptedLog): CreateAgentSession {
  return async (options) => {
    const messages: SessionMessage[] = [];
    const listeners = new Set<AgentSessionEventListener>();
    const steering: string[] = [];
    let active = ["read", "final_answer"];
    let aborted = false;
    const emit = (message: SessionMessage) => {
      for (const listener of listeners) listener({ type: "message_start", message });
      messages.push(message);
      for (const listener of listeners) listener({ type: "message_end", message });
    };
    const session = createAgentRunnerSession({
      messages,
      async prompt() {
        let asked = false;
        for (let turn = 0; !aborted; turn++) {
          for (const request of steering.splice(0)) {
            asked = true;
            emit({ role: "user", content: [{ type: "text", text: request }], timestamp: 1 });
          }
          if ((asked && agent.obeys) || turn >= agent.toolTurns) {
            if (options.customTools?.some((tool) => tool.name === "final_answer")) await executeTestFinalAnswer(options, { ok: true });
            else emit(assistantTextMessage("final answer"));
            return;
          }
          log.turns++;
          const call = agent.call?.(turn) ?? { name: "read", args: { path: `file-${turn}` } };
          const note = agent.note?.(turn);
          emit({
            ...assistantTextMessage(""),
            content: [
              ...(note === undefined ? [] : [{ type: "text" as const, text: note }]),
              { type: "toolCall", id: `call-${turn}`, name: call.name, arguments: call.args },
            ],
            stopReason: "toolUse",
          });
          agent.onTurn?.(turn);
          await new Promise((resolve) => setTimeout(resolve, agent.turnDelayMs ?? 0));
        }
      },
      async steer(text) {
        log.steered.push(text);
        steering.push(text);
        return "queued";
      },
      async abort() {
        aborted = true;
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getActiveToolNames: () => [...active],
      setActiveToolsByName(names) {
        active = [...names];
        log.toolSets.push([...names]);
      },
      getLastAssistantText: () => "final answer",
    });
    return { session };
  };
}

function scriptedLog(): ScriptedLog {
  return { steered: [], toolSets: [], turns: 0 };
}

function toolTurnMessage(name: string, args: Readonly<Record<string, string | boolean>>): AssistantMessage {
  return { ...assistantTextMessage(""), content: [{ type: "toolCall", id: "call", name, arguments: args }], stopReason: "toolUse" };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => assert.fail("expected the agent to fail"),
    (failure: unknown) => failure,
  );
}

test("an agent's time and turn limits clamp to the run's limits; its idle threshold follows its time limit", () => {
  assert.equal(agentTimeoutMs(1_800_000, undefined), 1_800_000);
  assert.equal(agentTimeoutMs(1_800_000, 5_000_000), 1_800_000, "an agent never outlasts the run's agent timeout");
  assert.equal(agentTimeoutMs(1_800_000, 10), 1_000);
  assert.equal(agentTimeoutMs(1_800_000, 90_000.7), 90_000);
  assert.equal(agentTimeoutMs(1_800_000, Number.NaN), 1_800_000);
  assert.equal(agentMaxTurns(undefined), undefined);
  assert.equal(agentMaxTurns(0), 1);
  assert.equal(agentMaxTurns(2.7), 2);
  assert.equal(agentMaxTurns(1e9), 1_000);
  assert.equal(agentMaxOutputTokens(undefined), undefined);
  assert.equal(agentMaxOutputTokens(Number.NaN), undefined, "NaN never compares as reached, so it sets no cap");
  assert.equal(agentMaxOutputTokens(0), 1);
  assert.equal(agentMaxOutputTokens(2_000.9), 2_000);
  assert.equal(agentIdleAfterMs(1_800_000), 180_000);
  assert.equal(agentIdleAfterMs(60_000), 120_000);
});

test("the turn watch reads a repeated call or the turn limit, ignoring final_answer", () => {
  const repeats = new AgentTurnWatch(undefined, "final_answer");
  assert.equal(repeats.afterToolTurn(toolTurnMessage("bash", { command: "ls" })), undefined);
  assert.equal(repeats.afterToolTurn(toolTurnMessage("final_answer", { ok: true })), undefined);
  assert.equal(repeats.afterToolTurn(toolTurnMessage("bash", { command: "ls" })), undefined);
  assert.equal(repeats.afterToolTurn(toolTurnMessage("bash", { command: "ls" })), "repeated tool call");

  const varied = new AgentTurnWatch(undefined, "final_answer");
  for (const command of ["ls", "pwd", "ls", "pwd"]) assert.equal(varied.afterToolTurn(toolTurnMessage("bash", { command })), undefined);

  const limited = new AgentTurnWatch(2, "final_answer");
  assert.equal(limited.afterToolTurn(toolTurnMessage("read", { path: "a" })), undefined);
  assert.equal(limited.afterToolTurn(toolTurnMessage("read", { path: "b" })), "max turns");
});

test("lifecycle wrap-up messages name their cause; only an output limit warns that another tool call stops the agent", () => {
  assert.equal(
    wrapUpMessage("max turns", false),
    "You reached your turn limit. Stop calling tools and reply now with your best final answer from what you already have.",
  );
  assert.match(wrapUpMessage("soft deadline", true), /^You are close to your time limit\. Stop exploring and call final_answer now .* At the time limit you will be stopped without a result\.$/);
  assert.match(wrapUpMessage("repeated tool call", false), /^You called the same tool with the same arguments several times in a row\./);
  assert.match(wrapUpMessage("output budget spent", false), /Another tool call will stop you without a result\.$/);
});

test("a schema agent that takes its maxTurns is asked once to wrap up, narrowed to final_answer, and answers", async () => {
  const log = scriptedLog();
  const progress = createProgress();
  const rc = createRunContext({ createSession: scriptedSessions({ toolTurns: 20, obeys: true }, log), progress });

  const result = await runAgent(rc, "explore", { label: "explore", schema: Type.Object({ ok: Type.Boolean() }), maxTurns: 3 });

  assert.deepEqual(result, { ok: true });
  assert.equal(log.turns, 3, "the request reached it after its third tool turn's calls ran");
  assert.deepEqual(log.steered, [wrapUpMessage("max turns", true)]);
  assert.deepEqual(log.toolSets[0], ["final_answer"]);
  assert.deepEqual(log.toolSets.at(-1), ["read", "final_answer"], "the tool set is restored before replay validation");
  assert.ok(progress.events.includes("log:explore: asked to wrap up (max turns)"));
  assert.deepEqual(rc.diagnostics.snapshot().warnings, { agent_wrap_up: 1 });
});

test("the same tool call three times in a row asks an agent to wrap up; a new call each turn does not", async () => {
  const looping = scriptedLog();
  const progress = createProgress();
  const repeat = () => ({ name: "bash", args: { command: "npm test" } });
  const result = await runAgent(
    createRunContext({ createSession: scriptedSessions({ toolTurns: 10, obeys: true, call: repeat }, looping), progress }),
    "loop",
    { label: "loop" },
  );
  assert.equal(result, "final answer");
  assert.equal(looping.turns, 3);
  assert.deepEqual(looping.steered, [wrapUpMessage("repeated tool call", false)]);
  assert.ok(progress.events.includes("log:loop: asked to wrap up (repeated tool call)"));

  const exploring = scriptedLog();
  await runAgent(createRunContext({ createSession: scriptedSessions({ toolTurns: 6, obeys: true }, exploring) }), "explore", { label: "explore" });
  assert.equal(exploring.turns, 6);
  assert.deepEqual(exploring.steered, []);
});

test("an agent's own timeoutMs asks it to wrap up at 80%, stops it at the limit, and keeps the start of its last text", async () => {
  const log = scriptedLog();
  const progress = createProgress();
  const rc = createRunContext({
    createSession: scriptedSessions({
      toolTurns: Number.POSITIVE_INFINITY,
      obeys: false,
      turnDelayMs: 20,
      note: (turn) => `partial: looked at file-${turn} ${"and more ".repeat(100)}`,
    }, log),
    progress,
  });

  const error = await rejection(runAgent(rc, "slow", { label: "slow", timeoutMs: 1_000 }));

  assert.ok(error instanceof WorkflowAgentTimeoutError);
  assert.equal(error.timeoutMs, 1_000, "the agent's own limit, not the run's 30 minutes");
  assert.deepEqual(log.steered, [wrapUpMessage("soft deadline", false)]);
  assert.ok(progress.events.includes("log:slow: asked to wrap up (soft deadline)"));
  const details: unknown = Reflect.get(error, "details");
  assert.ok(typeof details === "object" && details !== null);
  const partialText: unknown = Reflect.get(details, "partialText");
  assert.equal(typeof partialText, "string");
  assert.match(String(partialText), /^partial: looked at file-\d+ and more/);
  assert.equal(String(partialText).length, AGENT_TEXT_EXCERPT_CHARS);
  assert.ok(progress.events.some((event) => event.startsWith("failed:slow:")));
});

/**
 * pi's loop around one tool turn and an answer: steering queued by a turn's end reaches the agent before its next
 * model call; steering queued later reaches it only after its answer, in one more turn.
 */
function oneToolTurnSession(fireDuringToolCalls: boolean, fire: () => void, log: ScriptedLog): AgentRunnerSession {
  const messages: SessionMessage[] = [];
  const listeners = new Set<AgentSessionEventListener>();
  const steering: string[] = [];
  const turn = (message: AssistantMessage, whileToolsRun?: () => void) => {
    log.turns++;
    for (const listener of listeners) listener({ type: "message_start", message });
    messages.push(message);
    for (const listener of listeners) listener({ type: "message_end", message });
    whileToolsRun?.();
    for (const listener of listeners) listener({ type: "turn_end", message, toolResults: [] });
  };
  const deliver = () => {
    for (const text of steering.splice(0)) {
      const message: SessionMessage = { role: "user", content: [{ type: "text", text }], timestamp: 1 };
      for (const listener of listeners) listener({ type: "message_start", message });
      messages.push(message);
      for (const listener of listeners) listener({ type: "message_end", message });
    }
  };
  return createAgentRunnerSession({
    messages,
    async prompt() {
      turn(toolTurnMessage("read", { path: "a" }), fireDuringToolCalls ? fire : undefined);
      deliver();
      if (!fireDuringToolCalls) fire();
      turn(assistantTextMessage("final answer"));
      if (steering.length === 0) return;
      deliver();
      turn(assistantTextMessage("final answer"));
    },
    async steer(text) {
      log.steered.push(text);
      steering.push(text);
      return "queued";
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getLastAssistantText: () => "final answer",
  });
}

test("the soft deadline is put to an agent while it runs a turn's tool calls, never once that turn ended", async () => {
  for (const duringToolCalls of [true, false]) {
    const log = scriptedLog();
    const deadline = new AbortController();
    const progress = createProgress();
    const rc = createRunContext({ createSession: async () => ({ session: createAgentRunnerSession() }), progress });
    const session = oneToolTurnSession(duringToolCalls, () => deadline.abort(), log);

    const result = await promptAgentSession({
      rc,
      handle: { session, selectedSkills: [], hasStructuredResult: () => false, structuredResult: () => undefined },
      prompt: "task",
      opts: {},
      label: "slow",
      rowId: 1,
      phase: "",
      lifecycle: { softDeadline: deadline.signal },
    });

    assert.equal(result, "final answer");
    if (duringToolCalls) {
      assert.deepEqual(log.steered, [wrapUpMessage("soft deadline", false)]);
    } else {
      // pi had read steering for the answer's turn already, so a request now would only cost a turn after it.
      assert.deepEqual(log.steered, []);
    }
    assert.equal(log.turns, 2, "no turn runs only to deliver a request");
  }
});

test("an agent whose output budget is spent is not re-prompted for an empty or missing answer", async () => {
  const spending = (texts: string[], prompts: string[]): CreateAgentSession => async () => {
    const listeners = new Set<AgentSessionEventListener>();
    let last: string | undefined;
    return {
      session: createAgentRunnerSession({
        async prompt(text) {
          prompts.push(text);
          last = texts.shift();
          const message = { ...assistantTextMessage(last ?? ""), usage: { ...assistantTextMessage("").usage, output: 500 } };
          for (const listener of listeners) listener({ type: "message_end", message });
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        getLastAssistantText: () => last || undefined,
      }),
    };
  };

  const emptyPrompts: string[] = [];
  const usage = createWorkflowUsageRecorder();
  const progress = createProgress();
  const empty = createRunContext({ createSession: spending(["", "late"], emptyPrompts), usage, budget: createBudget(100, usage), progress });
  assert.equal(await runAgent(empty, "task", { label: "task" }), "");
  assert.equal(emptyPrompts.length, 1, "the empty answer already spent the budget, so no turn is spent asking again");
  assert.ok(progress.events.includes("log:task: empty final message; not re-prompting (output budget spent)"));
  assert.deepEqual(empty.diagnostics.snapshot().warnings, { empty_result: 1 });

  const schemaPrompts: string[] = [];
  const capped = createRunContext({ createSession: spending(["no tool call", "still none"], schemaPrompts) });
  const error = await rejection(runAgent(capped, "task", { label: "capped", schema: Type.Object({ ok: Type.Boolean() }), maxOutputTokens: 100 }));
  assert.ok(error instanceof WorkflowStructuredOutputError);
  assert.equal(error.details.repairAttempts, 0);
  assert.equal(schemaPrompts.length, 1, "its own maxOutputTokens is spent, so the schema is not asked for again");
  assert.equal(capped.diagnostics.snapshot().warnings.schema_reprompt, undefined);
});

test("a skipped agent's error carries the start of its last text", async () => {
  const base = createProgress();
  let skip: (() => void) | undefined;
  const progress = { ...base, agentStart: (id: number, onSkip?: () => void) => {
    skip = onSkip;
    base.agentStart(id);
  } };
  const log = scriptedLog();
  const rc = createRunContext({
    createSession: scriptedSessions({
      toolTurns: Number.POSITIVE_INFINITY,
      obeys: false,
      note: (turn) => `checked case ${turn}`,
      onTurn: (turn) => {
        if (turn === 2) skip?.();
      },
    }, log),
    progress,
  });

  const error = await rejection(runAgent(rc, "skippable", { label: "skippable" }));

  assert.ok(error instanceof WorkflowAgentSkippedError);
  assert.deepEqual(Reflect.get(error, "details"), { partialText: "checked case 2" });
});

test("a failed isolated agent's worktree changes are written beside the run record and named in its error and Health block", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-salvage-"));
  try {
    const patch = "diff --git a/src/auth.ts b/src/auth.ts\n+fixed\n";
    const { registry } = createFakeWorktreeRegistry({ repoCwd: cwd, patch, changed: true });
    const progress = createProgress();
    const createSession: CreateAgentSession = async () => ({
      session: createAgentRunnerSession({
        async prompt() {
          throw new Error("model crashed");
        },
      }),
    });
    const rc = createRunContext({ createSession, cwd, worktrees: registry, runId: "salvage-run", progress });

    const first = await rejection(runAgent(rc, "fix", { label: "fix:auth.ts", isolation: "worktree" }));
    const second = await rejection(runAgent(rc, "fix", { label: "fix:auth.ts", isolation: "worktree" }));

    const firstPath = join(".pi", ".workflow-runs", "salvage-run.fix-auth-ts.patch");
    const secondPath = join(".pi", ".workflow-runs", "salvage-run.fix-auth-ts-2.patch");
    assert.ok(first instanceof Error);
    assert.equal(first.message, "model crashed");
    assert.deepEqual(Reflect.get(first, "details"), { patchPath: firstPath });
    assert.ok(second instanceof Error);
    assert.deepEqual(Reflect.get(second, "details"), { patchPath: secondPath }, "a second agent with the same label gets its own file");
    assert.equal(await readFile(join(cwd, firstPath), "utf8"), patch);
    assert.ok(progress.events.includes(`log:fix:auth.ts: its worktree changes were salvaged to ${firstPath}`));

    const health = rc.diagnostics.snapshot();
    assert.deepEqual(health.salvagedPatches, { count: 2, files: ["salvage-run.fix-auth-ts.patch", "salvage-run.fix-auth-ts-2.patch"] });
    const snapshot = { runId: "salvage-run", title: "t", startedAt: 1, currentPhase: "Workflow", phases: [], counters: [], summary: [], lanes: [], laneOverflow: [], logs: [] };
    assert.ok(formatRunHealth(snapshot, health, { audience: "record" }).includes(
      `Salvaged patches: 2 failed isolated agents' worktree changes were kept (${firstPath}, ${secondPath}); review one and git apply it to keep its work`,
    ));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an isolated agent that changed nothing, or a run with no record to sit beside, salvages no patch", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-salvage-none-"));
  try {
    const failing: CreateAgentSession = async () => ({
      session: createAgentRunnerSession({
        async prompt() {
          throw new Error("model crashed");
        },
      }),
    });
    const unchanged = createFakeWorktreeRegistry({ repoCwd: cwd, patch: "", changed: false }).registry;
    const clean = await rejection(runAgent(createRunContext({ createSession: failing, cwd, worktrees: unchanged, runId: "clean-run" }), "fix", {
      label: "fix",
      isolation: "worktree",
    }));
    assert.ok(clean instanceof Error);
    assert.equal(Reflect.get(clean, "details"), undefined);

    const changed = createFakeWorktreeRegistry({ repoCwd: cwd, patch: "diff\n", changed: true }).registry;
    const unrecorded = await rejection(runAgent(createRunContext({ createSession: failing, cwd, worktrees: changed }), "fix", {
      label: "fix",
      isolation: "worktree",
    }));
    assert.ok(unrecorded instanceof Error);
    assert.equal(Reflect.get(unrecorded, "details"), undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("salvaged patch names keep labels file-safe and number repeats", async () => {
  assert.equal(patchFileLabel("verify:src/cache.ts"), "verify-src-cache-ts");
  assert.equal(patchFileLabel("../../etc"), "etc");
  assert.equal(patchFileLabel("::"), "agent");
  assert.equal(patchFileLabel("x".repeat(100)).length, 64);
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-salvage-names-"));
  try {
    assert.equal(await writeSalvagedPatch(cwd, "run", "a", "one"), join(".pi", ".workflow-runs", "run.a.patch"));
    assert.equal(await writeSalvagedPatch(cwd, "run", "a", "two"), join(".pi", ".workflow-runs", "run.a-2.patch"));
    assert.equal(await readFile(join(cwd, ".pi", ".workflow-runs", ".gitignore"), "utf8"), "*\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

/** A schema agent that never calls final_answer, writing `text` as its every reply. */
function textOnlySchemaSession(text: string): CreateAgentSession {
  return async () => {
    const messages: SessionMessage[] = [];
    return {
      session: createAgentRunnerSession({
        messages,
        async prompt() {
          messages.push(assistantTextMessage(text));
        },
        getActiveToolNames: () => ["read", "final_answer"],
        getLastAssistantText: () => text,
      }),
    };
  };
}

test("a complete schema answer ends prompting, including a corrected answer on the first repair", async () => {
  for (const invalidFirst of [false, true]) {
    const messages: SessionMessage[] = [];
    const calls: string[] = [];
    const rc = createRunContext({
      createSession: async () => ({
        session: createAgentRunnerSession({
          messages,
          async prompt(text) {
            calls.push(text);
            const answer = invalidFirst && calls.length === 1 ? '{"ok":0}' : '{"ok":true}';
            messages.push(assistantTextMessage(answer));
          },
        }),
      }),
    });
    assert.deepEqual(await runAgent(rc, "answer", { schema: Type.Object({ ok: Type.Boolean() }) }), { ok: true });
    assert.equal(calls.length, invalidFirst ? 2 : 1);
    assert.equal(rc.diagnostics.snapshot().warnings.structured_salvaged, 1);
  }
});

test("only a complete final JSON response can skip the normal repair prompts", () => {
  const schema = Type.Array(Type.Integer());
  const valid = assistantTextMessage("[1, 2]");
  const check = (...messages: SessionMessage[]) => completeStructuredAnswer(messages, schema)?.value;
  assert.deepEqual(check(assistantTextMessage("```json\n[1, 2]\n```")), [1, 2]);
  assert.equal(check(assistantTextMessage("[true]")), undefined);
  assert.equal(check(assistantTextMessage("Sample [1, 2]")), undefined);
  assert.equal(check(assistantTextMessage("[1] [2]")), undefined);
  assert.equal(check(valid, assistantTextMessage("undecided")), undefined);
  assert.equal(check({ ...valid, stopReason: "length" }), undefined);
  assert.equal(check({ ...valid, content: [...valid.content, { type: "toolCall", name: "read", id: "call", arguments: {} }] }), undefined);
});

test("a schema agent that wrote a schema-valid answer as text instead of calling final_answer returns it", async () => {
  const rc = createRunContext({
    createSession: textOnlySchemaSession('Here is my answer:\n```json\n{ "ok": true, "notes": ["a {brace} in a string"] }\n```'),
  });

  const result = await runAgent(rc, "answer", {
    label: "answer",
    schema: Type.Object({ ok: Type.Boolean(), notes: Type.Array(Type.String()) }),
  });

  assert.deepEqual(result, { ok: true, notes: ["a {brace} in a string"] });
  assert.deepEqual(rc.diagnostics.snapshot().warnings, { schema_reprompt: 2, structured_salvaged: 1 });
});

test("text that fails the schema is not salvaged, and the error carries a bounded excerpt of it", async () => {
  const text = `I could not decide. { "ok": "maybe" } ${"reasoning ".repeat(200)}`;
  const rc = createRunContext({ createSession: textOnlySchemaSession(text) });

  const error = await rejection(runAgent(rc, "answer", { label: "answer", schema: Type.Object({ ok: Type.Boolean() }) }));

  assert.ok(error instanceof WorkflowStructuredOutputError);
  assert.equal(error.details.excerpt?.length, AGENT_TEXT_EXCERPT_CHARS);
  assert.ok(error.details.excerpt?.startsWith("I could not decide."));
  assert.deepEqual(rc.diagnostics.snapshot().warnings, { schema_reprompt: 2, schema_exhausted: 1 });
});

test("JSON candidates come last fence first, then outermost objects and arrays last first, brackets in strings ignored", () => {
  const text = 'first {"a": 1} then [1, 2] and ```json\n{"fenced": true}\n``` last {"b": "}"}';
  assert.deepEqual(jsonCandidates(text), [{ fenced: true }, { b: "}" }, { fenced: true }, [1, 2], { a: 1 }]);
  assert.deepEqual(jsonCandidates("no json here {not: json}"), []);
});

test("an empty final message is asked for once more; still empty, the agent returns an empty string and the run notes it", async () => {
  const prompts: string[] = [];
  const answers = ["", "the answer"];
  const recovering: CreateAgentSession = async () => {
    let last: string | undefined;
    return {
      session: createAgentRunnerSession({
        async prompt(text) {
          prompts.push(text);
          last = answers.shift();
        },
        getLastAssistantText: () => last || undefined,
      }),
    };
  };
  const progress = createProgress();
  const rc = createRunContext({ createSession: recovering, progress });
  assert.equal(await runAgent(rc, "task", { label: "task" }), "the answer");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1] ?? "", /^Your final message was empty/);
  assert.ok(progress.events.includes("log:task: empty final message; re-prompting"));
  assert.deepEqual(rc.diagnostics.snapshot().warnings, {});

  const silent = createRunContext({ createSession: async () => ({ session: createAgentRunnerSession() }) });
  assert.equal(await runAgent(silent, "task", { label: "task" }), "");
  assert.deepEqual(silent.diagnostics.snapshot().warnings, { empty_result: 1 });
});
