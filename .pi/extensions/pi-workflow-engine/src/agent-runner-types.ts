import type { Api, ClassifierApi, ClassifierModel, Model } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type { WorkflowBudget } from "./budget.ts";
import type { Semaphore } from "./concurrency.ts";
import type { WorkflowAgentLimiter } from "./agent-limits.ts";
import type { AgentRetryScheduler } from "./agent-retry.ts";
import type { GlobalAgentSlots } from "./global-concurrency.ts";
import type { HostToolBridge } from "./host-tools.ts";
import type { ResolvedWorkflowModelProfiles } from "./model-profiles.ts";
import type { WorkflowJournal } from "./journal.ts";
import type { AgentErrorCode } from "./error-codes.ts";
import type { AgentWaitReason } from "./progress-types.ts";
import type { RunDiagnostics } from "./run-diagnostics.ts";
import type { PerfSink } from "./perf.ts";
import type { ProviderCooldowns } from "./provider-cooldown.ts";
import type { UsageLimitBreaker } from "./provider-usage-limit.ts";
import type { AgentOptions, WorkflowProgressEvent } from "./types.ts";
import type { WorkflowUsageSink } from "./usage.ts";
import type { WorktreeBaseline, WorktreeRegistry } from "./worktree.ts";

export type AgentRunnerSession = Pick<
  AgentSession,
  | "messages"
  | "systemPrompt"
  | "model"
  | "thinkingLevel"
  | "prompt"
  | "steer"
  | "subscribe"
  | "dispose"
  | "abort"
  | "getAllTools"
  | "getActiveToolNames"
  | "getToolDefinition"
  | "setActiveToolsByName"
  | "getLastAssistantText"
>;

export type CreateAgentSession = (options: CreateAgentSessionOptions) => Promise<{ session: AgentRunnerSession }>;

/** Every row update after `agentQueued` addresses that row by its id; labels are display text, not unique keys. */
export interface AgentProgress {
  agentQueued(phase: string | undefined, label: string): number;
  /**
   * `skip` aborts the row's live agent; the tracker offers it to the inspector only while the row runs. A running
   * row with no session activity for `idleAfterMs` reads as idle.
   */
  agentStart(id: number, skip?: () => void, idleAfterMs?: number): void;
  agentTool(id: number, tool: string): void;
  /** The agent's session did something. Notes the time only: the next redraw shows it, so no update is published. */
  agentActivity(id: number): void;
  /** The agent waits for something outside its session, such as a codemode slot; `undefined` once it stops waiting. */
  agentWaiting(id: number, waitingFor: AgentWaitReason | undefined): void;
  agentDone(id: number): void;
  /** `code` overrides the one derived from the error, e.g. `script` for a workflow-script bug. */
  agentFailed(id: number, error: unknown, code?: AgentErrorCode): void;
  agentSkipped(id: number): void;
  event(event: WorkflowProgressEvent): void;
  log(message: string): void;
}

interface RunContextBase {
  cwd: string;
  /** The run's id, which names the files it keeps beside its record; unset where a run keeps none. */
  runId?: string;
  hostModel: Model<Api> | undefined;
  semaphore: Semaphore;
  /**
   * The process-wide agent slots this run shares with every other run, taken inside a `semaphore` slot, and how many
   * of them it lets run at once. Unset, the run's own semaphore is its only cap.
   */
  globalSlots?: { readonly slots: GlobalAgentSlots; readonly capacity: number };
  agentLimiter: WorkflowAgentLimiter;
  agentTimeoutMs: number;
  agentRetries: number;
  /**
   * What the run does when an agent reaches a provider usage window. `pause`: a background run pauses, resumable
   * from its journal once the window resets. `breaker`: a synchronous run stops admitting live agents, so later
   * calls reject with a recoverable `WORKFLOW_PROVIDER_USAGE_LIMIT` while running agents finish; sub-workflows share
   * their parent's breaker. Unset, a usage window stays an ordinary provider failure.
   */
  usageLimit?: { readonly kind: "pause" } | { readonly kind: "breaker"; readonly breaker: UsageLimitBreaker };
  /**
   * Per-provider cooldowns a throttled turn starts and new live agents wait out, shared across runs. Unset, nothing
   * cools down.
   */
  providerCooldowns?: ProviderCooldowns;
  resumeEditedWorkflow?: boolean;
  /**
   * The run resumes another run's journal, so a call with a replay policy may return a journaled result. Unset, every
   * call runs live, so each is admitted against the budget and agent limit before it queues.
   */
  resuming?: boolean;
  /** Unverified journal entries may replay only while the workspace still matches this fingerprint. */
  trustedWorkspaceFingerprint?: string;
  retryScheduler: AgentRetryScheduler;
  modelProfiles: ResolvedWorkflowModelProfiles;
  progress: AgentProgress;
  signal: AbortSignal | undefined;
  perf: PerfSink;
  usage: WorkflowUsageSink;
  budget: WorkflowBudget;
  journal: WorkflowJournal;
  worktrees: WorktreeRegistry;
  /** Failure attribution, counters and timing for the whole run, sub-workflows included. */
  diagnostics: RunDiagnostics;
  /** Abort the whole run with `reason`, sub-workflows included; set by the engine for a top-level run. */
  stopRun?: (reason: Error) => void;
  /** The whole run's own signal, which a sub-workflow's `signal` does not replace; set by the engine. */
  runSignal?: AbortSignal;
  /** Host MCP tools subagents may call; set only for a synchronous `workflow` tool run. */
  hostTools?: HostToolBridge;
  /** Classifier routes resolved this run, so repeated `api.classify()` calls skip the credential lookup. */
  classifierRoutes?: Map<string, Promise<ClassifierModel<ClassifierApi>>>;
}

/** Shared per-run context threaded into every agent() call. */
export type RunContext = RunContextBase & (
  | {
      /** Production sessions inherit the host's live provider and auth state. */
      modelRegistry: ModelRegistry;
      createSession?: undefined;
    }
  | {
      /** Injected test sessions bypass Pi's resource loader and therefore do not resolve skills. */
      modelRegistry: Pick<ModelRegistry, "find" | "classify" | "getAvailableOfType" | "getModelOfType">;
      createSession: CreateAgentSession;
    }
);

/** Runtime-only options. The authored WorkflowApi exposes only AgentOptions. */
export type AgentExecutionOptions = AgentOptions & {
  readonly worktreeBaseline?: WorktreeBaseline;
};
