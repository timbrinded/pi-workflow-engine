import { throwIfAborted } from "./cancellation.ts";

export class WorkflowAgentLimitError extends Error {
  override readonly name = "WorkflowAgentLimitError";
  readonly code = "WORKFLOW_AGENT_LIMIT_EXCEEDED";

  constructor(
    readonly maxAgents: number,
    /** The limit was a sub-workflow's `maxAgents` allotment, not the run's own limit. */
    readonly allotment = false,
  ) {
    super(
      allotment
        ? `Sub-workflow agent allotment of ${maxAgents} has been reached; no new model request was started.`
        : `Workflow live-agent limit of ${maxAgents} has been reached; no new model request was started.`,
    );
  }
}

/**
 * The run was stopped because its script kept calling `agent()` after every call was being refused: a loop whose
 * exit depends on agent results spins once the agent limit, budget or a usage window refuses them all, or once a
 * script error (a bad schema) rejects them.
 */
export class WorkflowRunawayLoopError extends Error {
  override readonly name = "WorkflowRunawayLoopError";
  readonly code = "WORKFLOW_RUNAWAY_LOOP";

  constructor(readonly refusals: number) {
    super(
      `Stopped the workflow: ${refusals} agent() calls or fan-outs in a row ended before any agent started (refused by the agent limit, budget or a usage window, or rejected as script errors) with none admitted, so the script is looping on them. Give every loop a round cap that does not depend on agent results, and stop it when api.agents.remaining() or api.budget.remaining() runs out.`,
    );
  }
}

export class WorkflowAgentTimeoutError extends Error {
  override readonly name = "WorkflowAgentTimeoutError";
  readonly code = "WORKFLOW_AGENT_TIMEOUT";

  constructor(
    readonly label: string,
    readonly timeoutMs: number,
  ) {
    super(`Workflow agent "${label}" exceeded its ${timeoutMs}ms duration limit.`);
  }
}

/**
 * Shared run-level admission counter. Cache hits do not call admit(). A sub-workflow given a `maxAgents`
 * allotment gets its own limiter with the parent's as `parent`: an admission passes its own cap, then the parent's.
 */
export class WorkflowAgentLimiter {
  private admitted = 0;

  constructor(
    readonly maxAgents: number,
    private readonly parent?: WorkflowAgentLimiter,
  ) {}

  admit(signal: AbortSignal | undefined): void {
    throwIfAborted(signal);
    this.assertOwnAvailable();
    this.parent?.admit(signal);
    this.admitted++;
  }

  /** Throw the error `admit()` would, without admitting: a call refused now never builds a session to be refused later. */
  assertAvailable(): void {
    this.assertOwnAvailable();
    this.parent?.assertAvailable();
  }

  remaining(): number {
    const own = Math.max(0, this.maxAgents - this.admitted);
    return this.parent === undefined ? own : Math.min(own, this.parent.remaining());
  }

  private assertOwnAvailable(): void {
    if (this.admitted >= this.maxAgents) throw new WorkflowAgentLimitError(this.maxAgents, this.parent !== undefined);
  }
}
