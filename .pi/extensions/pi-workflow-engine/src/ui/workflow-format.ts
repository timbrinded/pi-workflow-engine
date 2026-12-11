import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { AgentRowSnapshot, PhaseSnapshot, WorkflowLaneItemStatus, WorkflowProgressSnapshot } from "../progress-types.ts";
import { formatWorkflowUsageLine } from "../usage.ts";
import { dot, GLYPH } from "./kit.ts";

export type WorkflowDisplayStatus = WorkflowLaneItemStatus | "queued" | "done" | "failed";
export type WorkflowThemeColor = Parameters<Theme["fg"]>[0];

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1_000) return `${Math.round(ms)}ms`;

  const totalSeconds = Math.floor(ms / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0 ? `${hours}h` : `${hours}h ${remainingMinutes}m`;
}

/** Whole seconds, for clocks that tick once a second (`0s`, `12s`, `1m 4s`). */
export function formatElapsed(ms: number): string {
  return formatDuration(Math.floor(Math.max(0, ms) / 1_000) * 1_000);
}

/**
 * How long a running agent's session has done nothing, once that reads as idle: past the row's `idleAfterMs` and
 * waiting for nothing outside its session. Only a live row carries `idleAfterMs`, so a record's never reads as idle.
 */
export function agentIdleMs(agent: AgentRowSnapshot, now: number): number | undefined {
  if (agent.status !== "running" || agent.idleAfterMs === undefined || agent.waitingFor !== undefined) return undefined;
  const since = agent.lastActivityAt ?? agent.startedAt;
  if (since === undefined) return undefined;
  const idle = now - since;
  return idle >= agent.idleAfterMs ? idle : undefined;
}

/** `idle 6m`: whole minutes once there is one, since a row reads as idle only after two. */
export function formatIdle(ms: number): string {
  return `idle ${ms < 60_000 ? formatElapsed(ms) : formatDuration(Math.floor(ms / 60_000) * 60_000)}`;
}

/** `waiting for codemode slot`, for a running agent that waits outside its session. */
export function formatWaiting(agent: AgentRowSnapshot): string | undefined {
  return agent.status === "running" && agent.waitingFor !== undefined ? `waiting for ${agent.waitingFor}` : undefined;
}

export function statusIcon(status: WorkflowDisplayStatus, theme: Theme): string {
  switch (status) {
    case "success":
    case "done":
      return theme.fg("success", "✓");
    case "warning":
      return theme.fg("warning", "!");
    case "error":
    case "failed":
      return theme.fg("error", "✗");
    case "running":
      return theme.fg("accent", "●");
    case "queued":
    case "pending":
      return theme.fg("dim", "○");
  }
}

export function truncateDisplay(text: string, width: number): string {
  if (width <= 0) return "";
  return truncateToWidth(text, width);
}

export interface AgentDetailOptions {
  now?: number;
  includeQueuedStatus?: boolean;
}

export function agentDetailParts(agent: AgentRowSnapshot, options: AgentDetailOptions = {}): string[] {
  const now = options.now ?? Date.now();
  const includeQueuedStatus = options.includeQueuedStatus ?? true;
  const parts: string[] = [];
  if (agent.toolUses > 0) parts.push(`${agent.toolUses} tool${agent.toolUses === 1 ? "" : "s"}`);
  if (agent.lastTool) parts.push(agent.lastTool);
  if (agent.startedAt !== undefined) parts.push(formatDuration((agent.doneAt ?? now) - agent.startedAt));
  else if (includeQueuedStatus && agent.status === "queued") parts.push("queued");
  if (agent.status === "failed" && agent.error) parts.push(agent.error);
  return parts;
}

export function agentLabelColor(agent: AgentRowSnapshot): WorkflowThemeColor {
  return agent.status === "running" ? "text" : "muted";
}

export interface WorkflowStatusCounts {
  readonly queued: number;
  readonly running: number;
  readonly done: number;
  readonly failed: number;
  readonly skipped: number;
  readonly total: number;
}

interface WorkflowInspectionSource {
  readonly name: string;
  readonly snapshot: WorkflowProgressSnapshot | (() => WorkflowProgressSnapshot);
  /** Runs whose results the run read through `inputFromRun`. */
  readonly chainedFrom?: readonly string[];
}

export function workflowInspectionSnapshot(inspection: WorkflowInspectionSource): WorkflowProgressSnapshot {
  return typeof inspection.snapshot === "function" ? inspection.snapshot() : inspection.snapshot;
}

export function formatWorkflowInspection(inspection: WorkflowInspectionSource): string {
  const snapshot = workflowInspectionSnapshot(inspection);
  const counts = countAgents(snapshot.phases);
  const lines = [
    `Workflow inspector: ${inspection.name}`,
    `Run: ${snapshot.runId}`,
    ...(inspection.chainedFrom && inspection.chainedFrom.length > 0 ? [`Chained from: ${inspection.chainedFrom.join(", ")}`] : []),
    `Phase: ${workflowRunPhase(snapshot)}`,
    `Agents: ${counts.running} running, ${counts.queued} queued, ${counts.done} done, ${counts.failed} failed${counts.skipped > 0 ? `, ${counts.skipped} skipped` : ""}`,
  ];
  const usage = formatWorkflowUsageLine(snapshot.usage);
  if (usage) lines.push(usage);
  if (snapshot.logs.length > 0) lines.push("Recent log:", ...snapshot.logs.slice(-8).map((entry) => `- ${entry}`));
  return lines.join("\n");
}

/** Footer status: `◆ review · Find 6/10 · 12s`. Usage and counters live in the widget, not here. */
export function statusTextFromCounts(snapshot: WorkflowProgressSnapshot, counts: WorkflowStatusCounts, theme: Theme): string | undefined {
  if (snapshot.doneAt !== undefined) return undefined;

  const displayName = snapshot.title === "code-review" ? "review" : snapshot.title;
  const progress = counts.total > 0 ? ` ${finishedAgents(counts)}/${counts.total}` : "";
  return [
    `${theme.fg("accent", GLYPH.workflow)} ${theme.fg("accent", displayName)}`,
    theme.fg("muted", `${workflowRunPhase(snapshot)}${progress}`),
    theme.fg("dim", formatElapsed(Date.now() - snapshot.startedAt)),
  ].join(dot(theme));
}

/** Agents that will not run again: done, failed, or skipped. */
export function finishedAgents(counts: WorkflowStatusCounts): number {
  return counts.done + counts.failed + counts.skipped;
}

/**
 * The phase a run is in: the newest phase an agent was queued in, unless the script named a later one with
 * `api.phase()`. A script that only passes `phase` to `agent()` never moves `currentPhase` off its first phase.
 */
export function workflowRunPhase(snapshot: WorkflowProgressSnapshot): string {
  const named = snapshot.phases.findIndex((phase) => phase.title === snapshot.currentPhase);
  const newest = snapshot.phases.findLastIndex((phase) => phase.agents.length > 0);
  return newest > named ? snapshot.phases[newest]?.title ?? snapshot.currentPhase : snapshot.currentPhase;
}

export function countAgents(phases: readonly PhaseSnapshot[]): WorkflowStatusCounts {
  const counts = { queued: 0, running: 0, done: 0, failed: 0, skipped: 0, total: 0 };
  for (const phase of phases) {
    for (const agent of phase.agents) {
      counts[agent.status]++;
      counts.total++;
    }
  }
  return counts;
}
