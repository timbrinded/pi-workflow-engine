import { randomUUID } from "node:crypto";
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
      /** `total` and `spent` are the shared turn pool's, which the runs drawing on it ran out of together. */
      readonly shared?: boolean;
    } = {},
  ) {
    const scope = options.scope ?? "run";
    const reserved = options.reserved ?? 0;
    super(budgetExceededMessage(total, spent, scope, reserved, options.shared === true));
    this.name = "WorkflowBudgetExceededError";
    this.scope = scope;
    this.reserved = reserved;
    this.stopped = options.stopped === true || scope === "agent";
    this.code = scope === "agent" ? "WORKFLOW_AGENT_OUTPUT_CAP" : "WORKFLOW_BUDGET_EXCEEDED";
  }
}

function budgetExceededMessage(total: number, spent: number, scope: WorkflowBudgetScope, reserved: number, shared: boolean): string {
  if (scope === "agent") return `Agent output cap reached: spent ${spent} output tokens of its maxOutputTokens ${total}.`;
  const held = reserved > 0 ? ` (${reserved} reserved for reserve: true agents)` : "";
  if (shared) return `Turn output-token budget exhausted: the workflow runs sharing it spent ${spent} output tokens of ${total}${held}.`;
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
 * `Math.floor(budget.total / N)` fleet-scaling see up-to-date numbers. A run under the user's turn pool also sees
 * what the pool's other runs spend: its `remaining()` never exceeds what the pool has left.
 */
export interface WorkflowBudget {
  readonly total: number | null;
  /** Output tokens this run has spent (sub-workflows included): recorded attempts plus running agents' ended turns. */
  spent(): number;
  /**
   * `total - reserved() - spent()` clamped at 0, and no more than the turn pool has left less `reserved()`, or
   * `Infinity` when `total` is null and no pool applies: what ordinary agents may still use.
   */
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
 * An output-token budget any number of runs draw on at once: the user's `+N` turn pool. Its spend counts the runs
 * that settled and, live, every attached run's spend so far (running agents' ended turns included), so concurrent
 * runs, synchronous and background, each see what the others spend as their agents' turns end.
 */
export interface SharedBudgetPool {
  /** Kept on each attached run's record, so a later process can rebuild what the pool has left from them. */
  readonly id: string;
  readonly total: number;
  /** Output tokens settled runs spent plus what every attached run has spent so far. */
  spent(): number;
  /** `total - spent()`, never negative. */
  remaining(): number;
  /** Attached runs that have not settled yet. */
  running(): number;
  /** Count a starting run's spend, read live through `liveOutput`, until the run settles its share as it ends. */
  attach(liveOutput: () => number): SharedBudgetShare;
}

/** A run's share of a {@link SharedBudgetPool}. */
export interface SharedBudgetShare {
  /** Count the run's spend as settled; only the first call counts, so a run is never counted twice. */
  settle(): void;
}

/** A pool id is a short opaque token: the record keeps it, and records never hold free text. */
const SHARED_BUDGET_POOL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isSharedBudgetPoolId(value: unknown): value is string {
  return typeof value === "string" && SHARED_BUDGET_POOL_ID_PATTERN.test(value);
}

/**
 * A pool of `total` output tokens. `restored` rebuilds one from its runs' records in a later process: the same id,
 * so runs that draw on it keep adding to the same account, and what those runs already spent.
 */
export function createSharedBudgetPool(
  total: number,
  restored: { readonly id?: string; readonly spent?: number } = {},
): SharedBudgetPool {
  const id = restored.id ?? randomUUID();
  let settled = countable(restored.spent);
  const shares = new Set<{ readonly read: () => number }>();
  const spent = () => {
    let sum = settled;
    for (const share of shares) sum += countable(share.read());
    return sum;
  };
  return {
    id,
    total,
    spent,
    remaining: () => Math.max(0, total - spent()),
    running: () => shares.size,
    attach(liveOutput) {
      const share = { read: liveOutput };
      shares.add(share);
      return {
        settle() {
          if (!shares.delete(share)) return;
          settled += countable(liveOutput());
        },
      };
    },
  };
}

function countable(tokens: number | undefined): number {
  return tokens !== undefined && Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
}

/** What a run's budget reads of its turn pool. */
type BudgetPoolView = Pick<SharedBudgetPool, "total" | "spent" | "remaining">;

/**
 * The budget each sub-workflow slice draws from as well as its own: a slice's spend is its parent's ordinary spend,
 * so slices that together hold more than the parent has left still stop at the parent's total.
 */
const parentBudgets = new WeakMap<WorkflowBudget, WorkflowBudget>();

/** The turn pool a run's budget is a view on, which caps its `reserve: true` agents too. */
const pooledBudgets = new WeakMap<WorkflowBudget, BudgetPoolView>();

/**
 * What an agent may still spend: `reserve: true` agents may use the reserved part, ordinary agents may not; neither
 * may use more than the run's turn pool has left. A sub-workflow slice's agents are also held to what its parent
 * has left for ordinary agents.
 */
export function budgetHeadroom(budget: WorkflowBudget, reserve = false): number {
  const own = reserve ? reservedHeadroom(budget) : budget.remaining();
  const parent = parentBudgets.get(budget);
  return parent === undefined ? own : Math.min(own, budgetHeadroom(parent));
}

function reservedHeadroom(budget: WorkflowBudget): number {
  const own = budget.total === null ? Infinity : Math.max(0, budget.total - budget.spent());
  return Math.min(own, pooledBudgets.get(budget)?.remaining() ?? Infinity);
}

/**
 * The refusal for an agent with no headroom: its parent's once the parent's budget ran out, the turn pool's once the
 * pool ran out before the run's own total did, else its own. `stopped` marks a running agent stopped for calling
 * tools after it was asked to finish, not a call refused before it started.
 */
export function budgetExhaustedError(budget: WorkflowBudget, reserve = false, stopped = false): WorkflowBudgetExceededError {
  const parent = parentBudgets.get(budget);
  if (parent !== undefined && budgetHeadroom(parent) <= 0) return budgetExhaustedError(parent, false, stopped);
  const reserved = reserve ? 0 : budget.reserved();
  const pool = pooledBudgets.get(budget);
  if (pool !== undefined && (budget.total === null || pool.remaining() < budget.total - budget.spent())) {
    return new WorkflowBudgetExceededError(pool.total, pool.spent(), { scope: "run", reserved, stopped, shared: true });
  }
  return new WorkflowBudgetExceededError(budget.total ?? 0, budget.spent(), {
    scope: parent === undefined ? "run" : "sub-workflow",
    reserved,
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
 * the turns running agents have ended — so no separate token accounting is needed. Under a turn `pool` the
 * budget is a view on it: its agents are admitted only while the pool, which counts this run's live spend and
 * every other attached run's, has room beyond the run's own reservation, so no reservation overdraws the pool.
 */
export function createBudget(
  total: number | null,
  usage: Pick<WorkflowUsageSink, "liveOutput">,
  pool?: BudgetPoolView,
): WorkflowBudget {
  let reserved = 0;
  const budget: WorkflowBudget = {
    total,
    spent: () => usage.liveOutput(),
    remaining: () => {
      const own = total === null ? Infinity : total - usage.liveOutput();
      const ceiling = Math.min(own, pool?.remaining() ?? Infinity);
      return ceiling === Infinity ? Infinity : Math.max(0, ceiling - reserved);
    },
    reserve(tokens) {
      if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
        throw new TypeError(`budget.reserve() expects a non-negative number of output tokens; received ${String(tokens)}`);
      }
      if (total !== null) reserved = Math.min(total, reserved + Math.floor(tokens));
      return reserved;
    },
    reserved: () => reserved,
  };
  if (pool !== undefined) pooledBudgets.set(budget, pool);
  return budget;
}
