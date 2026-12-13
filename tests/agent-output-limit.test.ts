import assert from "node:assert/strict";
import { test } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createBudget, WorkflowBudgetExceededError } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import type { AgentRunnerSession, CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { parallel, Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { createWorkflowUsageRecorder } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import {
  assistantTextMessage,
  createAgentRunnerSession,
  createProgress,
  createRunContext,
  executeTestFinalAnswer,
  runAgent,
} from "./agent-runner-fixtures.ts";

type SessionMessage = AgentRunnerSession["messages"][number];

interface LoopingAgent {
  /** Output tokens each of its model turns spends. */
  readonly turnOutput: number;
  /** Tool turns it takes before it answers on its own, by its prompt. */
  readonly toolTurns: number | ((prompt: string) => number);
  /** Whether it answers once a wrap-up request reaches it, or keeps calling tools. */
  readonly obeys: boolean;
  /** Its prompt rejects when aborted, rather than resolving with the aborted turn. */
  readonly rejectsOnAbort?: boolean;
}

interface LoopingAgentLog {
  readonly started: string[];
  readonly steered: string[];
  readonly aborted: string[];
  readonly toolSets: string[][];
}

function withOutput(message: AssistantMessage, output: number): AssistantMessage {
  return { ...message, usage: { ...message.usage, output, totalTokens: output } };
}

function toolTurn(output: number, name = "read", args: Readonly<Record<string, string>> = {}): AssistantMessage {
  return withOutput({ ...assistantTextMessage(""), content: [{ type: "toolCall", id: `call-${name}`, name, arguments: args }], stopReason: "toolUse" }, output);
}

/**
 * A fake agent loop: each model turn ends a message with its usage, a steered request reaches the model at the
 * start of its next turn as a user message (as pi delivers steering after a turn's tool calls), and abort ends
 * the loop. Labels come from the prompt, so one factory serves a fan-out.
 */
function loopingSessions(agent: LoopingAgent, log: LoopingAgentLog): CreateAgentSession {
  return async (options) => {
    const messages: SessionMessage[] = [];
    const listeners = new Set<AgentSessionEventListener>();
    const steering: string[] = [];
    let active = ["read", "final_answer"];
    let aborted = false;
    let label = "";
    const end = (message: SessionMessage) => {
      messages.push(message);
      for (const listener of listeners) listener({ type: "message_end", message });
    };
    const answer = async (output: number) => {
      if (options.customTools?.some((tool) => tool.name === "final_answer")) {
        await executeTestFinalAnswer(options, { ok: true });
        end(toolTurn(output, "final_answer"));
      } else {
        end(withOutput(assistantTextMessage(`${label} answer`), output));
      }
    };
    const session = createAgentRunnerSession({
      messages,
      async prompt(text) {
        label ||= text;
        log.started.push(label);
        let asked = false;
        for (let turn = 0; !aborted; turn++) {
          for (const request of steering.splice(0)) {
            asked = true;
            end({ role: "user", content: [{ type: "text", text: request }], timestamp: 1 });
          }
          const toolTurns = typeof agent.toolTurns === "number" ? agent.toolTurns : agent.toolTurns(label);
          if ((asked && agent.obeys) || turn >= toolTurns) return await answer(agent.turnOutput);
          // A new file each turn: the same call three times in a row would also ask it to wrap up.
          end(toolTurn(agent.turnOutput, "read", { path: `file-${turn}` }));
          // Other agents' turns interleave with this one's, as concurrent model calls do.
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if (agent.rejectsOnAbort) throw new Error("Request was aborted");
      },
      async steer(text) {
        log.steered.push(`${label}: ${text}`);
        steering.push(text);
        return "queued";
      },
      async abort() {
        aborted = true;
        log.aborted.push(label);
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
      getLastAssistantText: () => `${label} answer`,
    });
    return { session };
  };
}

function agentLog(): LoopingAgentLog {
  return { started: [], steered: [], aborted: [], toolSets: [] };
}

test("a runaway agent is asked to wrap up at its maxOutputTokens, then stopped when it calls tools anyway", async () => {
  const log = agentLog();
  const progress = createProgress();
  const usage = createWorkflowUsageRecorder();
  const rc = createRunContext({ createSession: loopingSessions({ turnOutput: 100, toolTurns: 50, obeys: false }, log), progress, usage });

  const error = await runAgent(rc, "runaway", { label: "runaway", maxOutputTokens: 300 }).then(
    () => assert.fail("expected the runaway agent to be stopped"),
    (failure: unknown) => failure,
  );

  assert.ok(error instanceof WorkflowBudgetExceededError);
  assert.equal(error.scope, "agent");
  assert.equal(error.code, "WORKFLOW_AGENT_OUTPUT_CAP");
  assert.equal(error.message, "Agent output cap reached: spent 400 output tokens of its maxOutputTokens 300.");
  // Asked once, after the turn that reached the cap; stopped at its next tool turn, before running its tools.
  assert.equal(log.steered.length, 1);
  assert.match(log.steered[0] ?? "", /^runaway: You reached your output-token limit\. Stop calling tools and reply now/);
  assert.deepEqual(log.aborted, ["runaway"]);
  assert.ok(progress.events.includes("log:runaway: asked to wrap up (maxOutputTokens reached)"));
  assert.ok(progress.events.includes("log:runaway: kept calling tools after it was asked to wrap up; stopping it"));
  assert.deepEqual(rc.diagnostics.snapshot().warnings, { output_wrap_up: 1 });
  // Its own cap is not the run's budget, so it is not a refusal: its row fails with the cap's own code.
  assert.equal(rc.diagnostics.snapshot().counts.refusedBudget, 0);
  assert.ok(progress.events.some((event) => event.startsWith("failed:runaway:WorkflowBudgetExceededError: Agent output cap reached")));
  // What it spent is recorded once, as its session's record.
  assert.equal(usage.snapshot().totals.output, 400);
  assert.equal(usage.liveOutput(), 400);
});

test("a stopped agent reports its overrun even when its aborted prompt rejects", async () => {
  const log = agentLog();
  const rc = createRunContext({ createSession: loopingSessions({ turnOutput: 100, toolTurns: 50, obeys: false, rejectsOnAbort: true }, log) });

  await assert.rejects(
    runAgent(rc, "runaway", { label: "runaway", maxOutputTokens: 100 }),
    (error: unknown) => error instanceof WorkflowBudgetExceededError && error.scope === "agent" && error.spent === 200,
  );
  assert.deepEqual(log.aborted, ["runaway"]);
});

test("a schema agent over the run budget is narrowed to final_answer and steered, and returns its answer", async () => {
  const log = agentLog();
  const progress = createProgress();
  const usage = createWorkflowUsageRecorder();
  const rc = createRunContext({
    createSession: loopingSessions({ turnOutput: 100, toolTurns: 50, obeys: true }, log),
    progress,
    usage,
    budget: createBudget(250, usage),
  });

  const result = await runAgent(rc, "structured", { label: "structured", schema: Type.Object({ ok: Type.Boolean() }) });

  assert.deepEqual(result, { ok: true });
  assert.equal(log.steered.length, 1);
  assert.match(log.steered[0] ?? "", /The workflow's output budget is spent\. Stop exploring and call final_answer now/);
  assert.deepEqual(log.aborted, []);
  // Narrowed as it was asked, and restored before replay validation reads the tool set.
  assert.deepEqual(log.toolSets, [["final_answer"], ["read", "final_answer"]]);
  assert.ok(progress.events.includes("log:structured: asked to wrap up (output budget spent)"));
  assert.equal(usage.snapshot().totals.output, 400);
});

test("concurrent agents stop at the budget: none starts once the live spend reaches it, and running ones finish within a wrap-up turn", async () => {
  const log = agentLog();
  const usage = createWorkflowUsageRecorder();
  const budget = createBudget(1_000, usage);
  const rc = createRunContext({
    createSession: loopingSessions({ turnOutput: 100, toolTurns: 10, obeys: true }, log),
    usage,
    budget,
    semaphore: new Semaphore(2),
  });

  const results = await parallel(["a", "b", "c", "d"].map((label) => () => runAgent(rc, label, { label })));

  // The two running agents saw each other's spend as it happened, so both were asked to finish and both returned
  // their work; the queued agents found the budget spent and never started a model call.
  assert.deepEqual(results, ["a answer", "b answer", null, null]);
  assert.deepEqual([...log.started].sort(), ["a", "b"]);
  assert.equal(log.steered.length, 2);
  assert.deepEqual(log.aborted, []);
  // Turn by turn, each agent running can end its in-flight turn and its wrap-up turn past the budget, and no
  // more; counting settled sessions only, these two would have spent 2,200 and admitted the rest.
  assert.ok(budget.spent() <= 1_000 + 2 * 2 * 100, `spent ${budget.spent()}`);
  assert.equal(budget.spent(), usage.snapshot().totals.output);
});

test("a budget reserve lets the synthesis run after the fan-out spends the unreserved part, within the total", async () => {
  const log = agentLog();
  const usage = createWorkflowUsageRecorder();
  const budget = createBudget(1_000, usage);
  // Finders explore for five tool turns; the synthesis reads once and writes.
  const toolTurns = (prompt: string) => (prompt === "synthesis" ? 1 : 5);
  const rc = createRunContext({ createSession: loopingSessions({ turnOutput: 100, toolTurns, obeys: true }, log), usage, budget });
  budget.reserve(300);

  const findings = await parallel(["find:1", "find:2", "find:3"].map((label) => () => runAgent(rc, label, { label })));

  assert.deepEqual(findings, ["find:1 answer", "find:2 answer", null], "the fan-out stops at the unreserved 700");
  assert.equal(budget.spent(), 800);
  assert.equal(budget.remaining(), 0);
  await assert.rejects(runAgent(rc, "late", { label: "late" }), WorkflowBudgetExceededError);

  const synthesis = await runAgent(rc, "synthesis", { label: "synthesis", reserve: true });

  assert.equal(synthesis, "synthesis answer");
  assert.equal(budget.spent(), 1_000);
  assert.equal(budget.reserved(), 300);
  await assert.rejects(runAgent(rc, "another", { label: "another", reserve: true }), WorkflowBudgetExceededError);
});
