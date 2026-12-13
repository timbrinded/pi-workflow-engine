import type { AgentErrorCode } from "./error-codes.ts";
import type { WorkflowUsageSnapshot } from "./usage.ts";

export type AgentRowStatus = "queued" | "running" | "done" | "failed" | "skipped";
/**
 * What a running agent waits for outside its session: a codemode slot for its script, or, between a retry's passes,
 * its provider's cooldown, its retry backoff, or a concurrency slot to run again in.
 */
export type AgentWaitReason = "codemode slot" | "provider cooldown" | "retry backoff" | "agent slot";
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
  /** Live only, never persisted: when the agent's session last did something. */
  readonly lastActivityAt?: number;
  /** Live only: how long the running agent may show no activity before it reads as idle. */
  readonly idleAfterMs?: number;
  /** Live only: what the running agent waits for outside its session. */
  readonly waitingFor?: AgentWaitReason;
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
