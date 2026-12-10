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
import type { HostToolBridge } from "./host-tools.ts";
import type { ResolvedWorkflowModelProfiles } from "./model-profiles.ts";
import type { WorkflowJournal } from "./journal.ts";
import type { AgentErrorCode } from "./error-codes.ts";
import type { RunDiagnostics } from "./run-diagnostics.ts";
import type { PerfSink } from "./perf.ts";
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
  /** `skip` aborts the row's live agent; the tracker offers it to the inspector only while the row runs. */
  agentStart(id: number, skip?: () => void): void;
  agentTool(id: number, tool: string): void;
  agentDone(id: number): void;
  /** `code` overrides the one derived from the error, e.g. `script` for a workflow-script bug. */
  agentFailed(id: number, error: unknown, code?: AgentErrorCode): void;
  agentSkipped(id: number): void;
  event(event: WorkflowProgressEvent): void;
  log(message: string): void;
}

interface RunContextBase {
  cwd: string;
  hostModel: Model<Api> | undefined;
  semaphore: Semaphore;
  agentLimiter: WorkflowAgentLimiter;
  agentTimeoutMs: number;
  agentRetries: number;
  pauseOnProviderUsageLimit?: boolean;
  resumeEditedWorkflow?: boolean;
  /**
   * The run resumes with `resumeTrust` and the workspace is unchanged since the resumed run ended, so that run's
   * unverified journal entries replay too.
   */
  replayUnverified?: boolean;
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
