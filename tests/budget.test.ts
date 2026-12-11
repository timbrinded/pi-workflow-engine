import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  assertWorkflowBudgetAvailable,
  budgetHeadroom,
  createBudget,
  createChildBudget,
  createSharedBudgetPool,
  isSharedBudgetPoolId,
  WorkflowBudgetExceededError,
} from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { emptyWorkflowUsageTotals, type WorkflowUsageSink, type WorkflowUsageSnapshot } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";

/** A usage sink whose output-token total is driven by `getOutput`, so we can model live spend. */
function usageWithOutput(getOutput: () => number): WorkflowUsageSink {
  return {
    recordAgentSession() {},
    openAgent: () => ({ record() {}, output: () => 0 }),
    liveOutput: getOutput,
    snapshot(): WorkflowUsageSnapshot {
      const output = getOutput();
      return {
        agents: [],
        assistantMessages: 0,
        totals: { ...emptyWorkflowUsageTotals(), output, totalTokens: output },
      };
    },
  };
}

test("createBudget with no ceiling reports Infinity remaining", () => {
  const budget = createBudget(null, usageWithOutput(() => 9999));
  assert.equal(budget.total, null);
  assert.equal(budget.spent(), 9999);
  assert.equal(budget.remaining(), Infinity);
});

test("createBudget tracks spend live and clamps remaining at zero", () => {
  let output = 0;
  const budget = createBudget(1000, usageWithOutput(() => output));

  assert.equal(budget.remaining(), 1000);
  output = 400;
  assert.equal(budget.spent(), 400);
  assert.equal(budget.remaining(), 600);
  output = 1500;
  assert.equal(budget.spent(), 1500);
  assert.equal(budget.remaining(), 0);
});

test("budget.reserve carves headroom inside the total that only reserve agents may use, never an overdraft", () => {
  let output = 0;
  const budget = createBudget(1000, usageWithOutput(() => output));

  assert.equal(budget.reserve(200), 200);
  assert.equal(budget.reserve(100.9), 300, "reservations add up");
  assert.equal(budget.reserved(), 300);
  assert.equal(budget.remaining(), 700);
  output = 700;
  assert.equal(budget.remaining(), 0);
  assert.equal(budgetHeadroom(budget), 0);
  assert.equal(budgetHeadroom(budget, true), 300);
  assert.throws(() => assertWorkflowBudgetAvailable(budget), (error: unknown) =>
    error instanceof WorkflowBudgetExceededError
    && error.scope === "run"
    && error.message === "Workflow token budget exhausted: spent 700 output tokens of 1000 (300 reserved for reserve: true agents).");
  assert.doesNotThrow(() => assertWorkflowBudgetAvailable(budget, true));
  // A reserve agent may use the reserved part, and nothing past the total.
  output = 1000;
  assert.throws(() => assertWorkflowBudgetAvailable(budget, true), /spent 1000 output tokens of 1000\.$/);

  assert.equal(budget.reserve(5000), 1000, "a reservation never exceeds the total");
  assert.throws(() => budget.reserve(-1), TypeError);
  assert.throws(() => budget.reserve(Number.NaN), TypeError);
});

test("a run's budget under a turn pool is a view on it: concurrent runs' spend limits it, and its reserve never overdraws the pool", () => {
  const pool = createSharedBudgetPool(1000);
  assert.equal(isSharedBudgetPoolId(pool.id), true);
  let mine = 0;
  let theirs = 0;
  const share = pool.attach(() => mine);
  pool.attach(() => theirs);
  const budget = createBudget(1000, usageWithOutput(() => mine), pool);
  assert.equal(budget.reserve(200), 200);

  // Another run of the turn spends: this run's agents see it, net of this run's own reservation.
  theirs = 500;
  mine = 100;
  assert.equal(budget.spent(), 100, "spent() stays the run's own");
  assert.equal(budget.remaining(), 200);
  assert.equal(budgetHeadroom(budget, true), 400);
  theirs = 700;
  assert.equal(budget.remaining(), 0);
  assert.throws(() => assertWorkflowBudgetAvailable(budget), (error: unknown) =>
    error instanceof WorkflowBudgetExceededError
    && error.scope === "run"
    && error.total === 1000
    && error.spent === 800
    && error.message === "Turn output-token budget exhausted: the workflow runs sharing it spent 800 output tokens of 1000 (200 reserved for reserve: true agents).");
  // The reservation is headroom inside the pool, not beside it: a reserve agent stops where the pool does.
  assert.doesNotThrow(() => assertWorkflowBudgetAvailable(budget, true));
  theirs = 900;
  assert.equal(budgetHeadroom(budget, true), 0);
  assert.throws(() => assertWorkflowBudgetAvailable(budget, true), /Turn output-token budget exhausted: the workflow runs sharing it spent 1000 output tokens of 1000\.$/);

  // Its own total still binds first when the pool has more left.
  share.settle();
  const roomy = createSharedBudgetPool(10_000);
  const small = createBudget(300, usageWithOutput(() => 300), roomy);
  assert.throws(() => assertWorkflowBudgetAvailable(small), /: Workflow token budget exhausted: spent 300 output tokens of 300\.$/);
});

test("a pool rebuilt from records keeps its id and what its runs spent", () => {
  const restored = createSharedBudgetPool(50_000, { id: "pool-1", spent: 20_000 });
  assert.equal(restored.id, "pool-1");
  assert.equal(restored.remaining(), 30_000);
  restored.attach(() => 5_000).settle();
  assert.equal(restored.spent(), 25_000);
  for (const id of ["", "has space", "x".repeat(65), 7]) assert.equal(isSharedBudgetPoolId(id), false, String(id));
});

test("without a total there is nothing to reserve, and every agent keeps unlimited headroom", () => {
  const budget = createBudget(null, usageWithOutput(() => 50));
  assert.equal(budget.reserve(100), 0);
  assert.equal(budget.reserved(), 0);
  assert.equal(budget.remaining(), Infinity);
  assert.equal(budgetHeadroom(budget, true), Infinity);
});

test("a sub-workflow slice is the smaller of its allotment and the parent's headroom, and counts only its own spend", () => {
  let parentOutput = 700;
  let childOutput = 0;
  const parent = createBudget(1000, usageWithOutput(() => parentOutput));
  const child = createChildBudget(parent, 500, usageWithOutput(() => childOutput));

  assert.equal(child.total, 300);
  childOutput = 100;
  parentOutput = 800;
  assert.deepEqual([child.spent(), child.remaining()], [100, 200]);
  // A sibling's spend is not the child's, but the parent's total still binds the slice.
  parentOutput = 950;
  assert.deepEqual([child.spent(), child.remaining(), budgetHeadroom(child)], [100, 50, 50]);
  parentOutput = 1000;
  assert.throws(() => assertWorkflowBudgetAvailable(child, true), (error: unknown) =>
    error instanceof WorkflowBudgetExceededError && error.scope === "run" && error.total === 1000 && error.spent === 1000);

  // Its own slice runs out first: a sub-workflow refusal, counted like a budget refusal.
  parentOutput = 900;
  childOutput = 300;
  assert.throws(() => assertWorkflowBudgetAvailable(child), (error: unknown) =>
    error instanceof WorkflowBudgetExceededError
    && error.scope === "sub-workflow"
    && error.code === "WORKFLOW_BUDGET_EXCEEDED"
    && error.message === "Sub-workflow budget allotment exhausted: spent 300 output tokens of 300.");
});

test("a sub-workflow slice reserves within itself, and a parent without a total gives it its whole allotment", () => {
  let childOutput = 0;
  const child = createChildBudget(createBudget(null, usageWithOutput(() => 10_000)), 400, usageWithOutput(() => childOutput));

  assert.equal(child.total, 400);
  assert.equal(child.reserve(100), 100);
  childOutput = 300;
  assert.equal(budgetHeadroom(child), 0);
  assert.equal(budgetHeadroom(child, true), 100);
});
