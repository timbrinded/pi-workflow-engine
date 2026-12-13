import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowProgressSnapshot } from "./progress-types.ts";
import type { RunDiagnosticsSnapshot } from "./run-diagnostics.ts";
import { sessionKey } from "./session-identity.ts";
import type { WorkflowRunReport } from "./workflow-execution.ts";
import type { WorkflowRunState } from "./workflow-run-record.ts";

type SessionContext = Pick<ExtensionContext, "sessionManager">;

export interface LastWorkflowInspection {
  readonly name: string;
  readonly args: string;
  readonly completedAt: number;
  readonly snapshot: WorkflowProgressSnapshot;
  readonly state?: () => WorkflowRunState;
  /** Runs whose results the run read through `inputFromRun`. */
  readonly chainedFrom?: readonly string[];
}

/** A run executing in this process, from its progress source until its record settles. */
export interface ActiveWorkflowInspection {
  readonly runId: string;
  readonly name: string;
  readonly args: string;
  readonly startedAt: number;
  /** Started with `background: true` (a relaunch included), so no tool call is waiting on it. */
  readonly background: boolean;
  /** Runs whose results the run read through `inputFromRun`. */
  readonly chainedFrom?: readonly string[];
  readonly snapshot: () => WorkflowProgressSnapshot;
  readonly state?: () => WorkflowRunState;
  readonly skipAgent?: (agentId: number) => boolean;
  /** Failure attribution, counters and timing so far; transcript material only. */
  readonly diagnostics?: () => RunDiagnosticsSnapshot;
  /**
   * Resolves once the run's record has settled, with the Health block it settled with; undefined when it
   * failed before reporting one. Never rejects.
   */
  readonly settled: Promise<WorkflowRunReport | undefined>;
}

/** One session's inspections. A run writes to the object it started with, so a forgotten session stays forgotten. */
export interface SessionWorkflowInspections {
  last?: LastWorkflowInspection;
  /** Every run executing in the session, keyed by run id, so concurrent sync and background runs each stay live. */
  readonly active: Map<string, ActiveWorkflowInspection>;
}

/** What the `workflow_runs` tool reads of the runs executing in a session. */
export interface LiveWorkflowRuns {
  activeRun(ctx: SessionContext, runId: string): ActiveWorkflowInspection | undefined;
  /** Newest first. */
  activeRuns(ctx: SessionContext): readonly ActiveWorkflowInspection[];
}

/** Live and last-finished workflow inspections, per pi session. */
export class WorkflowInspections implements LiveWorkflowRuns {
  private readonly sessions = new Map<string, SessionWorkflowInspections>();

  forSession(ctx: SessionContext): SessionWorkflowInspections {
    const key = sessionKey(ctx);
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const created: SessionWorkflowInspections = { active: new Map() };
    this.sessions.set(key, created);
    return created;
  }

  activeRun(ctx: SessionContext, runId: string): ActiveWorkflowInspection | undefined {
    return this.sessions.get(sessionKey(ctx))?.active.get(runId);
  }

  activeRuns(ctx: SessionContext): readonly ActiveWorkflowInspection[] {
    const active = this.sessions.get(sessionKey(ctx))?.active.values() ?? [];
    // Stable sort keeps registration order for starts in the same millisecond. Reverse those ties too.
    return [...active].sort((left, right) => left.startedAt - right.startedAt).reverse();
  }

  /** Whether the run executes in this process, in any session: its record alone cannot say, once its process ended. */
  isActive(runId: string): boolean {
    return [...this.sessions.values()].some((session) => session.active.has(runId));
  }

  /** The newest active run, else the last one to finish. */
  current(ctx: SessionContext): ActiveWorkflowInspection | LastWorkflowInspection | undefined {
    return this.activeRuns(ctx)[0] ?? this.sessions.get(sessionKey(ctx))?.last;
  }

  forget(ctx: SessionContext): void {
    this.sessions.delete(sessionKey(ctx));
  }
}
