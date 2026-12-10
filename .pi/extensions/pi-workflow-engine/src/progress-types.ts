import type { AgentErrorCode } from "./error-codes.ts";
import type { WorkflowUsageSnapshot } from "./usage.ts";

export type AgentRowStatus = "queued" | "running" | "done" | "failed" | "skipped";
export type WorkflowLaneItemStatus = "pending" | "running" | "success" | "warning" | "error";

export interface AgentRowSnapshot {
  readonly id: number;
  readonly label: string;
  readonly status: AgentRowStatus;
  readonly startedAt?: number;
  readonly doneAt?: number;
  readonly toolUses: number;
  readonly lastTool?: string;
  readonly error?: string;
  /** A failed row's cause without its message: safe to persist where `error` is not. */
  readonly errorCode?: AgentErrorCode;
}

export interface PhaseSnapshot {
  readonly title: string;
  readonly agents: readonly AgentRowSnapshot[];
}

export interface WorkflowCounterSnapshot {
  readonly key: string;
  readonly label: string;
  readonly value: number;
}

export interface WorkflowLaneItemSnapshot {
  readonly lane: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly status: WorkflowLaneItemStatus;
  readonly details?: string;
  readonly createdAt: number;
}

export interface WorkflowProgressSnapshot {
  readonly runId: string;
  readonly title: string;
  readonly startedAt: number;
  readonly doneAt?: number;
  readonly currentPhase: string;
  /** Phase titles the workflow declared in `meta.phases`; live surfaces list the ones not reached yet. */
  readonly plannedPhases?: readonly string[];
  readonly phases: readonly PhaseSnapshot[];
  readonly counters: readonly WorkflowCounterSnapshot[];
  readonly summary: readonly [string, string | number][];
  readonly lanes: readonly [string, readonly WorkflowLaneItemSnapshot[]][];
  readonly laneOverflow: readonly [string, number][];
  readonly logs: readonly string[];
  readonly usage?: WorkflowUsageSnapshot;
}
