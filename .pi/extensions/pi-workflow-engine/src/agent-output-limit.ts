import type { AgentLifecycleWrapUpReason } from "./agent-lifecycle.ts";
import { budgetExhaustedError, budgetHeadroom, WorkflowBudgetExceededError, type WorkflowBudget } from "./budget.ts";

/** Why a running agent is asked to wrap up for its output; the log line names it. */
export type AgentWrapUpReason = "output budget spent" | "maxOutputTokens reached";

export type AgentTurnVerdict =
  | { readonly kind: "continue" }
  /** Ask the agent, once, to finish now. */
  | { readonly kind: "wrap-up"; readonly reason: AgentWrapUpReason }
  /** It saw the request and called tools again anyway. */
  | { readonly kind: "stop"; readonly error: WorkflowBudgetExceededError };

const WRAP_UP_CAUSES: Readonly<Record<AgentWrapUpReason | AgentLifecycleWrapUpReason, string>> = {
  "output budget spent": "The workflow's output budget is spent",
  "maxOutputTokens reached": "You reached your output-token limit",
  "soft deadline": "You are close to your time limit",
  "max turns": "You reached your turn limit",
  "repeated tool call": "You called the same tool with the same arguments several times in a row",
};

/**
 * The steering message a wrapped-up agent receives before its next model call. Only an output limit stops an agent
 * at its next tool call; the time limit stops one that runs out of time.
 */
export function wrapUpMessage(reason: AgentWrapUpReason | AgentLifecycleWrapUpReason, structured: boolean): string {
  const finish = structured
    ? "Stop exploring and call final_answer now with your best answer from what you already have."
    : "Stop calling tools and reply now with your best final answer from what you already have.";
  const consequence = reason === "output budget spent" || reason === "maxOutputTokens reached"
    ? " Another tool call will stop you without a result."
    : reason === "soft deadline" ? " At the time limit you will be stopped without a result." : "";
  return `${WRAP_UP_CAUSES[reason]}. ${finish}${consequence}`;
}

/**
 * Holds one running agent to the run's output budget and its own `maxOutputTokens`, judged from the live ledger
 * after each turn that calls tools: once either is spent the agent is asked, once, to finish now, and a tool turn
 * after it saw that request stops it. A turn that ends the agent (no tool call, or only `final_answer`) needs
 * neither, so it is never judged.
 */
export class AgentOutputLimit {
  private asked = false;
  private seen = false;

  constructor(
    private readonly budget: WorkflowBudget,
    private readonly options: {
      /** The agent may use the headroom `budget.reserve()` set aside. */
      readonly reserve: boolean;
      readonly maxOutputTokens?: number;
      /** This agent's output so far. */
      readonly output: () => number;
    },
  ) {}

  /** A message reached the agent after it was asked to finish (the request itself), or the request was lost. */
  messageDelivered(): void {
    if (this.asked) this.seen = true;
  }

  /** Judge a turn that ended with tool calls the agent will act on. */
  afterToolTurn(): AgentTurnVerdict {
    const exceeded = this.exceeded();
    if (exceeded === undefined) return { kind: "continue" };
    if (this.seen) return { kind: "stop", error: exceeded.error };
    // Asked already, but the request has not reached the model yet.
    if (this.asked) return { kind: "continue" };
    this.asked = true;
    return { kind: "wrap-up", reason: exceeded.reason };
  }

  /**
   * Why the engine may not prompt the agent again itself (a schema repair or an empty-answer retry): the budget or
   * its own cap is spent. Undefined while both have room.
   */
  spentReason(): AgentWrapUpReason | undefined {
    return this.exceeded()?.reason;
  }

  private exceeded(): { readonly reason: AgentWrapUpReason; readonly error: WorkflowBudgetExceededError } | undefined {
    const { budget, options } = this;
    if (budgetHeadroom(budget, options.reserve) <= 0) {
      return { reason: "output budget spent", error: budgetExhaustedError(budget, options.reserve, true) };
    }
    const cap = options.maxOutputTokens;
    const output = options.output();
    if (cap !== undefined && output >= cap) {
      return { reason: "maxOutputTokens reached", error: new WorkflowBudgetExceededError(cap, output, { scope: "agent", stopped: true }) };
    }
    return undefined;
  }
}
