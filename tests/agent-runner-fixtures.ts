import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  defineTool,
  type ModelRegistry,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  runAgent as runAgentWithContext,
  type AgentProgress,
  type AgentRunnerSession,
  type CreateAgentSession,
  type RunContext,
} from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { WorkflowAgentLimiter } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import {
  DEFAULT_WORKFLOW_AGENT_RETRIES,
  DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS,
  DEFAULT_WORKFLOW_MAX_AGENTS,
} from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import {
  defaultAgentRetryScheduler,
  type AgentRetryScheduler,
} from "../.pi/extensions/pi-workflow-engine/src/agent-retry.ts";
import {
  hostWorkflowModelProfiles,
  type ResolvedWorkflowModelProfiles,
} from "../.pi/extensions/pi-workflow-engine/src/model-profiles.ts";
import { PerfRecorder, type PerfSink } from "../.pi/extensions/pi-workflow-engine/src/perf.ts";
import type { ProviderCooldowns } from "../.pi/extensions/pi-workflow-engine/src/provider-cooldown.ts";
import type { UsageLimitBreaker } from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import { createWorkflowUsageRecorder } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import { createBudget, type WorkflowBudget } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { RunDiagnostics } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import {
  createMemoryBackedJournal,
  type WorkflowJournal,
} from "../.pi/extensions/pi-workflow-engine/src/journal.ts";
import {
  WorktreeRegistry,
  type WorktreeGitCommandOptions,
  type WorktreeGitCommandResult,
  type WorktreeGitRunner,
} from "../.pi/extensions/pi-workflow-engine/src/worktree.ts";
import type { AgentResumeBaseContext } from "../.pi/extensions/pi-workflow-engine/src/resume-context.ts";

export type FindCall = { readonly provider: string; readonly modelId: string };

export const TEST_CWD = mkdtempSync(join(tmpdir(), "pi-agent-runner-"));
process.once("exit", () => {
  rmSync(TEST_CWD, { recursive: true, force: true });
});

export const RESUME_BASE_CONTEXT: AgentResumeBaseContext = {
  workflow: { kind: "verified", name: "model-resume-test", sourceFingerprint: "source-a" },
};

export function runAgent(
  rc: RunContext,
  prompt: string,
  opts: Parameters<typeof runAgentWithContext>[2] = {},
  resumeBaseContext: AgentResumeBaseContext = RESUME_BASE_CONTEXT,
): Promise<unknown> {
  return runAgentWithContext(rc, prompt, opts, resumeBaseContext);
}

export function testModel(provider: string, id: string): Model<Api> {
  return {
    id,
    name: `${provider}/${id}`,
    api: "anthropic-messages",
    provider,
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  };
}

export function assistantTextMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "test",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

/** The registry surface injected test runs see: chat model lookup plus classifiers, which tests leave unconfigured. */
export type TestModelRegistry = Pick<ModelRegistry, "find" | "classify" | "getAvailableOfType" | "getModelOfType">;

export function createRegistry(models: readonly Model<Api>[], calls: FindCall[] = []): TestModelRegistry {
  return {
    find(provider, modelId) {
      calls.push({ provider, modelId });
      return models.find((model) => model.provider === provider && model.id === modelId);
    },
    async classify() {
      throw new Error("no classifier is configured in this test");
    },
    async getAvailableOfType() {
      return [];
    },
    getModelOfType() {
      return undefined;
    },
  };
}

export function createProgress(): AgentProgress & { readonly events: string[] } {
  const events: string[] = [];
  const labels = new Map<number, string>();
  return {
    events,
    agentQueued(_phase, label) {
      const id = labels.size + 1;
      labels.set(id, label);
      events.push(`queued:${label}`);
      return id;
    },
    agentStart(id) {
      events.push(`start:${labels.get(id)}`);
    },
    agentTool(id, tool) {
      events.push(`tool:${labels.get(id)}:${tool}`);
    },
    // Every session event reports activity; recording it would drown the events tests assert on.
    agentActivity() {},
    agentWaiting(id, waitingFor) {
      events.push(`waiting:${labels.get(id)}:${waitingFor ?? "none"}`);
    },
    agentDone(id) {
      events.push(`done:${labels.get(id)}`);
    },
    agentFailed(id, error) {
      events.push(`failed:${labels.get(id)}:${String(error)}`);
    },
    agentSkipped(id) {
      events.push(`skipped:${labels.get(id)}`);
    },
    event(event) {
      events.push(`event:${event.type}`);
    },
    log(message) {
      events.push(`log:${message}`);
    },
  };
}

export function createRunContext(input: {
  readonly createSession: CreateAgentSession;
  readonly runId?: string;
  readonly hostModel?: Model<Api>;
  readonly modelRegistry?: TestModelRegistry;
  readonly progress?: AgentProgress;
  readonly cwd?: string;
  readonly semaphore?: Semaphore;
  readonly perf?: PerfSink;
  readonly resumeEditedWorkflow?: boolean;
  readonly resuming?: boolean;
  readonly replayUnverified?: boolean;
  readonly budget?: WorkflowBudget;
  readonly usage?: ReturnType<typeof createWorkflowUsageRecorder>;
  readonly journal?: WorkflowJournal;
  readonly worktrees?: WorktreeRegistry;
  readonly agentLimiter?: WorkflowAgentLimiter;
  readonly agentTimeoutMs?: number;
  readonly agentRetries?: number;
  readonly pauseOnProviderUsageLimit?: boolean;
  readonly usageLimitBreaker?: UsageLimitBreaker;
  readonly providerCooldowns?: ProviderCooldowns;
  readonly retryScheduler?: AgentRetryScheduler;
  readonly modelProfiles?: ResolvedWorkflowModelProfiles;
  readonly signal?: AbortSignal;
  readonly diagnostics?: RunDiagnostics;
}): RunContext {
  const usage = input.usage ?? createWorkflowUsageRecorder();
  const cwd = input.cwd ?? TEST_CWD;
  const semaphore = input.semaphore ?? new Semaphore(1);
  return {
    cwd,
    runId: input.runId,
    hostModel: input.hostModel,
    modelRegistry: input.modelRegistry ?? createRegistry([]),
    semaphore,
    agentLimiter: input.agentLimiter ?? new WorkflowAgentLimiter(DEFAULT_WORKFLOW_MAX_AGENTS),
    agentTimeoutMs: input.agentTimeoutMs ?? DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS,
    agentRetries: input.agentRetries ?? DEFAULT_WORKFLOW_AGENT_RETRIES,
    pauseOnProviderUsageLimit: input.pauseOnProviderUsageLimit ?? false,
    usageLimitBreaker: input.usageLimitBreaker,
    providerCooldowns: input.providerCooldowns,
    resumeEditedWorkflow: input.resumeEditedWorkflow,
    resuming: input.resuming,
    replayUnverified: input.replayUnverified,
    retryScheduler: input.retryScheduler ?? defaultAgentRetryScheduler,
    modelProfiles: input.modelProfiles ?? hostWorkflowModelProfiles(input.hostModel),
    progress: input.progress ?? createProgress(),
    signal: input.signal,
    perf: input.perf ?? new PerfRecorder(),
    usage,
    budget: input.budget ?? createBudget(null, usage),
    journal: input.journal ?? createMemoryBackedJournal(),
    worktrees: input.worktrees ?? new WorktreeRegistry(cwd),
    diagnostics: input.diagnostics ?? new RunDiagnostics({ semaphore }),
    createSession: input.createSession,
  };
}

export const DEFAULT_SESSION_MODEL = testModel("test", "default-session-model");

type FinalTool = NonNullable<Parameters<CreateAgentSession>[0]["customTools"]>[number];
type ToolExecuteContext = Parameters<FinalTool["execute"]>[4];

const unusedToolContext = new Proxy(
  {},
  {
    get(_target, property) {
      throw new Error(`unused tool context accessed: ${String(property)}`);
    },
  },
) as ToolExecuteContext;

export async function executeTestFinalAnswer(
  options: Parameters<CreateAgentSession>[0],
  params: Readonly<Record<string, unknown>>,
): Promise<void> {
  const tool = options.customTools?.find((candidate) => candidate.name === "final_answer");
  if (!tool) throw new Error("final_answer test tool was not configured");
  await tool.execute("final-answer", params, undefined, undefined, unusedToolContext);
}

export function createAgentRunnerSession(
  overrides: Partial<AgentRunnerSession> = {},
): AgentRunnerSession {
  return {
    messages: [],
    systemPrompt: "Test system prompt",
    model: undefined,
    thinkingLevel: "low",
    async prompt() {},
    async steer() {
      return "queued";
    },
    subscribe: () => () => {},
    dispose() {},
    async abort() {},
    getAllTools: () => [],
    getActiveToolNames: () => [],
    getToolDefinition: () => undefined,
    setActiveToolsByName() {},
    getLastAssistantText: () => undefined,
    ...overrides,
  };
}

export function createTextSession(model: Model<Api> | undefined = DEFAULT_SESSION_MODEL): Awaited<ReturnType<CreateAgentSession>> {
  return {
    session: createAgentRunnerSession({
      messages: [assistantTextMessage("done")],
      model,
      getLastAssistantText() {
        return "done";
      },
      getAllTools() {
        return [TEST_TOOL];
      },
      getActiveToolNames() {
        return [TEST_TOOL.name];
      },
      getToolDefinition(name) {
        return name === TEST_TOOL.name ? TEST_TOOL_DEFINITION : undefined;
      },
    }),
  };
}

const TEST_TOOL_PARAMETERS = Type.Object({});

export const TEST_TOOL_DEFINITION = defineTool({
  name: "read",
  label: "Read",
  description: "Read a file",
  parameters: TEST_TOOL_PARAMETERS,
  async execute() {
    return { content: [], details: undefined };
  },
});

export const TEST_TOOL: ToolInfo = {
  name: TEST_TOOL_DEFINITION.name,
  description: TEST_TOOL_DEFINITION.description,
  parameters: TEST_TOOL_DEFINITION.parameters,
  promptGuidelines: [],
  exposure: "direct",
  sourceInfo: { path: "builtin:read", source: "builtin", scope: "temporary", origin: "top-level" },
};

export function createToolInfo(
  name: string,
  description = `${name} tool`,
  sourceInfo: ToolInfo["sourceInfo"] = {
    path: `<extension:${name}>`,
    source: "extension",
    scope: "temporary",
    origin: "top-level",
  },
): ToolInfo {
  return {
    name,
    description,
    parameters: TEST_TOOL_PARAMETERS,
    promptGuidelines: [],
    exposure: "direct",
    sourceInfo,
  };
}

export function createFakeWorktreeRegistry(input: {
  readonly repoCwd: string;
  readonly insideGit?: boolean;
  readonly patch?: string;
  readonly changed?: boolean;
  readonly removeResult?: WorktreeGitCommandResult;
}): { readonly registry: WorktreeRegistry; readonly calls: WorktreeGitCommandOptions[] } {
  const calls: WorktreeGitCommandOptions[] = [];
  const runner: WorktreeGitRunner = {
    async runGit(options) {
      calls.push(options);
      const command = options.args.join(" ");
      if (command === "rev-parse --is-inside-work-tree") {
        return { ok: true, stdout: input.insideGit === false ? "false\n" : "true\n", stderr: "" };
      }
      if (command === "rev-parse --verify HEAD^{commit}") {
        return { ok: true, stdout: `${"a".repeat(40)}\n`, stderr: "" };
      }
      if (options.args[0] === "worktree" && options.args[1] === "add") return { ok: true, stdout: "", stderr: "" };
      if (options.args[0] === "worktree" && options.args[1] === "remove") return input.removeResult ?? { ok: true, stdout: "", stderr: "" };
      return { ok: true, stdout: "", stderr: "" };
    },
  };
  return {
    calls,
    registry: new WorktreeRegistry(input.repoCwd, {
      runner,
      patchCapture: async () => ({ patch: input.patch ?? "", changed: input.changed ?? false }),
    }),
  };
}

export function commandNames(calls: readonly WorktreeGitCommandOptions[]): string[] {
  return calls.map((call) => call.args.slice(0, 2).join(" "));
}
