import type { AssistantMessage } from "@earendil-works/pi-ai";
import { WORKFLOW_AGENT_TIMEOUT_MIN_MS } from "./options.ts";

/**
 * The share of an agent's time limit after which it is asked to wrap up. pi delivers the request only between turns,
 * so it comes early enough for a turn boundary to arrive first; the limit itself still stops the agent.
 */
export const SOFT_DEADLINE_SHARE = 0.8;
/** The same tool called with the same arguments this many times in a row reads as a loop. */
export const REPEATED_TOOL_CALL_LIMIT = 3;
export const AGENT_MAX_TURNS_MAX = 1_000;
/** A running agent with no session activity for this long, or a tenth of its time limit when longer, reads as idle. */
export const AGENT_IDLE_MIN_MS = 120_000;

/** Why a running agent is asked to wrap up before its time or turns run out; the log line names it. */
export type AgentLifecycleWrapUpReason = "soft deadline" | "max turns" | "repeated tool call";

/** What one agent's session watches besides its output: its soft deadline and its turn limit. */
export interface AgentLifecycle {
  /** Aborts once the agent has used {@link SOFT_DEADLINE_SHARE} of its time limit. */
  readonly softDeadline: AbortSignal;
  readonly maxTurns?: number;
}

/** An agent's own `timeoutMs`, clamped to the run's agent timeout; the run's when it sets none. */
export function agentTimeoutMs(runTimeoutMs: number, requested: number | undefined): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) return runTimeoutMs;
  return Math.min(runTimeoutMs, Math.max(WORKFLOW_AGENT_TIMEOUT_MIN_MS, Math.trunc(requested)));
}

/** An agent's `maxTurns`, clamped to 1–{@link AGENT_MAX_TURNS_MAX}; undefined when it sets none. */
export function agentMaxTurns(requested: number | undefined): number | undefined {
  if (typeof requested !== "number" || !Number.isFinite(requested)) return undefined;
  return Math.min(AGENT_MAX_TURNS_MAX, Math.max(1, Math.trunc(requested)));
}

/**
 * An agent's `maxOutputTokens`, at least 1; undefined when it sets none or sets something that is not a finite
 * number, which would otherwise never compare as reached.
 */
export function agentMaxOutputTokens(requested: number | undefined): number | undefined {
  if (typeof requested !== "number" || !Number.isFinite(requested)) return undefined;
  return Math.max(1, Math.trunc(requested));
}

/** How long a running agent may show no activity before it reads as idle: two minutes, or a tenth of its time limit. */
export function agentIdleAfterMs(timeoutMs: number): number {
  return Math.max(AGENT_IDLE_MIN_MS, Math.round(timeoutMs / 10));
}

/**
 * Watches one agent session's tool turns for two signs it should wrap up: it has taken `maxTurns` of them, or it
 * called the same tool with the same arguments {@link REPEATED_TOOL_CALL_LIMIT} times in a row.
 */
export class AgentTurnWatch {
  private turns = 0;
  private lastCall: string | undefined;
  private repeats = 0;

  constructor(
    private readonly maxTurns: number | undefined,
    /** A tool whose calls neither count as a repeat nor break one (the terminating `final_answer`). */
    private readonly ignoredTool: string,
  ) {}

  /** Judge an assistant turn that calls tools: the reason to wrap up, when it gives one. */
  afterToolTurn(message: AssistantMessage): AgentLifecycleWrapUpReason | undefined {
    this.turns++;
    let repeated = false;
    for (const part of message.content) {
      if (part.type !== "toolCall" || part.name === this.ignoredTool) continue;
      const call = toolCallKey(part.name, part.arguments);
      this.repeats = call !== undefined && call === this.lastCall ? this.repeats + 1 : 1;
      this.lastCall = call;
      if (this.repeats >= REPEATED_TOOL_CALL_LIMIT) repeated = true;
    }
    if (repeated) return "repeated tool call";
    if (this.maxTurns !== undefined && this.turns >= this.maxTurns) return "max turns";
    return undefined;
  }
}

/** A tool call's name and arguments as one comparable string; undefined when its arguments have no JSON form. */
function toolCallKey(name: string, args: unknown): string | undefined {
  try {
    return `${name}\0${JSON.stringify(args)}`;
  } catch {
    return undefined;
  }
}
