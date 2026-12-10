import type { WorkflowUsageSink } from "./usage.ts";

/**
 * Which ceiling an agent hit: the run's output budget, the `budget` allotment a sub-workflow was given, or the
 * agent's own `maxOutputTokens`.
 */
export type WorkflowBudgetScope = "run" | "sub-workflow" | "agent";

/**
 * Thrown by `agent()` when a run has consumed its token budget, or when a running agent keeps calling tools
 * after it was asked to finish because the budget or its own `maxOutputTokens` ran out. Carries the ceiling and
 * the output tokens spent so callers can report both.
 */
export class WorkflowBudgetExceededError extends Error {
  /** An agent stopped at its own cap has its own code, so the Health block never counts it as a budget refusal. */
  readonly code: "WORKFLOW_BUDGET_EXCEEDED" | "WORKFLOW_AGENT_OUTPUT_CAP";
  /** `agent`: the agent's own `maxOutputTokens`, not the run budget. */
  readonly scope: WorkflowBudgetScope;
  /** Headroom `budget.reserve()` kept for `reserve: true` agents, which this agent could not use. */
  readonly reserved: number;
  /**
   * The agent had started and was stopped for calling tools after it was asked to finish; false for a call refused
   * before it started.
   */
  readonly stopped: boolean;

  constructor(
    readonly total: number,
    readonly spent: number,
    options: {
      readonly scope?: WorkflowBudgetScope;
      readonly reserved?: number;
      readonly stopped?: boolean;
    } = {},
  ) {
    const scope = options.scope ?? "run";
    const reserved = options.reserved ?? 0;
    super(budgetExceededMessage(total, spent, scope, reserved));
    this.name = "WorkflowBudgetExceededError";
    this.scope = scope;
    this.reserved = reserved;
    this.stopped = options.stopped === true || scope === "agent";
    this.code = scope === "agent" ? "WORKFLOW_AGENT_OUTPUT_CAP" : "WORKFLOW_BUDGET_EXCEEDED";
  }
}

function budgetExceededMessage(total: number, spent: number, scope: WorkflowBudgetScope, reserved: number): string {
  if (scope === "agent") return `Agent output cap reached: spent ${spent} output tokens of its maxOutputTokens ${total}.`;
  const held = reserved > 0 ? ` (${reserved} reserved for reserve: true agents)` : "";
  const which = scope === "sub-workflow" ? "Sub-workflow budget allotment" : "Workflow token budget";
  return `${which} exhausted: spent ${spent} output tokens of ${total}${held}.`;
}

/**
 * The budget handle exposed on `WorkflowApi`. Mirrors the built-in Workflow tool:
 * `total` is the output-token ceiling (or `null` when unset), `spent()` is the
 * output tokens consumed so far, running agents' ended turns included, and
 * `remaining()` is the headroom an ordinary agent has left (`Infinity` when there is no ceiling).
 *
 * `spent()`/`remaining()` are LIVE — they re-read usage on every call so that
 * `while (budget.total && budget.remaining() > N) { await agent(...) }` loops and
 * `Math.floor(budget.total / N)` fleet-scaling see up-to-date numbers.
 */
export interface WorkflowBudget {
  readonly total: number | null;
  /** Output tokens this run has spent (sub-workflows included): recorded attempts plus running agents' ended turns. */
  spent(): number;
  /** `total - reserved() - spent()` clamped at 0, or `Infinity` when `total` is null: what ordinary agents may still use. */
  remaining(): number;
  /**
   * Carve `tokens` of headroom inside `total` that only `agent({ reserve: true })` calls may use, so a fan-out
   * that exhausts the rest still leaves room for its synthesis. Reservations add up and never exceed `total`;
   * without a total there is nothing to carve. Returns `reserved()`.
   */
  reserve(tokens: number): number;
  /** Output tokens `reserve()` has carved out of `total`; 0 without a total. */
  reserved(): number;
}

/**
 * The budget each sub-workflow slice draws from as well as its own: a slice's spend is its parent's ordinary spend,
 * so slices that together hold more than the parent has left still stop at the parent's total.
 */
const parentBudgets = new WeakMap<WorkflowBudget, WorkflowBudget>();

/**
 * What an agent may still spend: `reserve: true` agents may use the reserved part, ordinary agents may not. A
 * sub-workflow slice's agents are also held to what its parent has left for ordinary agents.
 */
export function budgetHeadroom(budget: WorkflowBudget, reserve = false): number {
  const own = budget.total === null ? Infinity : reserve ? Math.max(0, budget.total - budget.spent()) : budget.remaining();
  const parent = parentBudgets.get(budget);
  return parent === undefined ? own : Math.min(own, budgetHeadroom(parent));
}

/**
 * The refusal for an agent with no headroom: its parent's once the parent's budget ran out, else its own. `stopped`
 * marks a running agent stopped for calling tools after it was asked to finish, not a call refused before it started.
 */
export function budgetExhaustedError(budget: WorkflowBudget, reserve = false, stopped = false): WorkflowBudgetExceededError {
  const parent = parentBudgets.get(budget);
  if (parent !== undefined && budgetHeadroom(parent) <= 0) return budgetExhaustedError(parent, false, stopped);
  return new WorkflowBudgetExceededError(budget.total ?? 0, budget.spent(), {
    scope: parent === undefined ? "run" : "sub-workflow",
    reserved: reserve ? 0 : budget.reserved(),
    stopped,
  });
}

/** Refuse a new model turn after the run has consumed the output budget available to this agent. */
export function assertWorkflowBudgetAvailable(budget: WorkflowBudget, reserve = false): void {
  if (budgetHeadroom(budget, reserve) <= 0) throw budgetExhaustedError(budget, reserve);
}

/**
 * A sub-workflow's `budget` allotment: a slice of `min(allotment, what the parent's ordinary agents had left)`
 * output tokens, whose `spent()` counts the child's own agents through `usage`, the child's own sink. Its
 * `remaining()` never exceeds what the parent has left, so siblings never spend past the parent's total.
 */
export function createChildBudget(
  parent: WorkflowBudget,
  allotment: number,
  usage: Pick<WorkflowUsageSink, "liveOutput">,
): WorkflowBudget {
  const own = createBudget(Math.min(allotment, budgetHeadroom(parent)), usage);
  const child: WorkflowBudget = { ...own, remaining: () => Math.min(own.remaining(), budgetHeadroom(parent)) };
  parentBudgets.set(child, parent);
  return child;
}

/**
 * Build a budget backed by the run's usage sink. `spent()` reads its live output — recorded sessions plus
 * the turns running agents have ended — so no separate token accounting is needed.
 */
export function createBudget(total: number | null, usage: Pick<WorkflowUsageSink, "liveOutput">): WorkflowBudget {
  let reserved = 0;
  return {
    total,
    spent: () => usage.liveOutput(),
    remaining: () => (total === null ? Infinity : Math.max(0, total - reserved - usage.liveOutput())),
    reserve(tokens) {
      if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
        throw new TypeError(`budget.reserve() expects a non-negative number of output tokens; received ${String(tokens)}`);
      }
      if (total !== null) reserved = Math.min(total, reserved + Math.floor(tokens));
      return reserved;
    },
    reserved: () => reserved,
  };
}
