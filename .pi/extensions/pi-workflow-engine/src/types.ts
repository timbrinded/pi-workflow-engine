import type { Static, TSchema } from "typebox";
import type { ClassifierAnswer, ClassifierContext } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { SharedBudgetPool, WorkflowBudget } from "./budget.ts";
import type { Pipeline, WorkflowParallel } from "./concurrency.ts";
import type { PerfSink, PerfSnapshot } from "./perf.ts";

/** The host-facing tool this extension registers; subagents also load extensions, so it is withheld from them. */
export const WORKFLOW_TOOL_NAME = "workflow";
/** The host-facing run control tool (list, status, wait, stop); withheld from subagents like the workflow tool. */
export const WORKFLOW_RUNS_TOOL_NAME = "workflow_runs";
import type { WorkflowLaneItemStatus, WorkflowProgressSnapshot } from "./progress-types.ts";
import type { WorkflowUsageSnapshot } from "./usage.ts";
import type { WorktreeBaseline } from "./worktree.ts";
import type { WorkflowModelProfileName } from "./model-profiles.ts";
import type { HostToolBridge } from "./host-tools.ts";
import type { WorkflowRunState } from "./workflow-run-record.ts";
import type { RunDiagnosticsSnapshot, ScriptErrorLocator, ScriptLineQuoter } from "./run-diagnostics.ts";
import type { ScriptLintWarning } from "./authoring-warnings.ts";
import type { WorkflowResumeTrust } from "./resume-trust.ts";

export type { WorkflowLaneItemStatus } from "./progress-types.ts";

/** A registered workflow by name, or an inline-format script file under the workflow cwd. */
export type WorkflowRef = string | { readonly scriptPath: string };

/** One declared phase of a workflow. */
export interface WorkflowPhaseMeta {
  title: string;
  /** Profile for agents that pass this title as `phase` and set neither `model` nor `profile`. */
  profile?: WorkflowModelProfileName;
}

/** Metadata every workflow module must export. */
export interface WorkflowMeta {
  name: string;
  description: string;
  /** When a host model should choose this workflow; listed in the system prompt's workflow catalog. */
  whenToUse?: string;
  phases?: WorkflowPhaseMeta[];
}

export interface WorkflowRunStats {
  files: number;
  candidates: number;
  verified: number;
  kept: number;
  [key: string]: string | number;
}

export interface WorkflowRunMetadata {
  readonly runId: string;
  readonly resumedFromRunId?: string;
  readonly journalPath: string;
  readonly recordPath: string;
  /** The inline run's persisted script; absent for registered workflows or when the write failed. */
  readonly scriptPath?: string;
  /** The run's args were kept beside its record under its seal, so a resume that passes none reuses them. */
  readonly argsSealed?: boolean;
  /** Runs whose results the run read as `api.fromRuns`, in the order the call named them; absent when none. */
  readonly chainedFrom?: readonly string[];
}

/** A completed run's result as its record keeps it, handed to a later run as `api.fromRuns[runId]`. */
export interface WorkflowRunInput {
  readonly runId: string;
  /** The result value the run's record keeps: uncut, with keys the record treats as sensitive (message, prompt, env, ...) reading "[redacted]". */
  readonly value: unknown;
}

export interface WorkflowBackgroundOrigin {
  /** Stable pi session id used to route and deduplicate completion delivery. */
  readonly sessionId: string;
  readonly requestedAt: number;
  /** Deliver the completion with a new agent turn, because Dynamax was active when the run started. */
  readonly wakeOnComplete?: boolean;
  /**
   * A label the session's runs share to wake the agent once: each member delivers silently until the
   * group's last run settles, whose delivery carries every member's result.
   */
  readonly wakeGroup?: string;
  /** Started under Dynamax, so the turn its completion wakes continues that Dynamax request. */
  readonly dynamaxContinuation?: boolean;
}

export interface WorkflowRunOptions {
  inspect?: boolean;
  perf?: boolean;
  concurrency?: number;
  parallelSubmissionLimit?: number;
  /** Maximum number of agent calls that may reach a live model session during this run. */
  maxAgents?: number;
  /** Maximum live duration of one agent call in milliseconds. */
  agentTimeoutMs?: number;
  /** Retry count for transient provider/session failures. Defaults to zero. */
  agentRetries?: number;
  /** Explicitly schedule resumable background runs after recognized provider usage windows. */
  autoResumeOnUsageLimit?: boolean;
  /** Maximum recognized usage-limit pauses before automatic scheduling stops. */
  usageLimitMaxAttempts?: number;
  /** Maximum delay accepted from a provider reset hint. */
  usageLimitMaxDelayMs?: number;
  /** Internal count carried into a scheduler-created successor run. */
  usageLimitAttempt?: number;
  /** Output-token ceiling across subagent attempts, running ones included. Omit for no limit (budget.total === null). */
  budget?: number;
  /**
   * The user's `+N` turn pool the run draws on beside its own `budget`: the run counts its live spend against the
   * pool from its start, admits agents only while the pool has room, and settles its spend into it once as it ends.
   */
  turnPool?: SharedBudgetPool;
  /** Internal/test override for the generated run id. Omit to generate a new id. */
  runId?: string;
  /** Internal origin metadata for an explicitly backgrounded tool invocation. */
  background?: WorkflowBackgroundOrigin;
  /** Replay completed agent results from this prior run id when call and execution context still match. */
  resumeFromRunId?: string;
  /** Explicitly allow resume to ignore only a workflow-source fingerprint mismatch. */
  resumeEditedWorkflow?: boolean;
  /**
   * With `resumeFromRunId`, also replay the prior run's unverified results (calls with no resume policy) when the
   * Git-visible workspace is unchanged since that run ended. Dropped without `resumeFromRunId`.
   */
  resumeTrust?: WorkflowResumeTrust;
  /**
   * Completed runs' results the run reads as `api.fromRuns`, loaded by the caller from their records; the record
   * keeps their run ids as `chainedFrom`, never the values.
   */
  fromRuns?: readonly WorkflowRunInput[];
  resultViewer?: "open" | "skip";
  /** Additional abort signal to compose with the host context signal. */
  signal?: AbortSignal;
  /** Internal recorder override for command/tool invocation timing. */
  perfRecorder?: PerfSink;
  /** Internal bridge to the host session's MCP tools, available while a `workflow` tool call runs. */
  hostTools?: HostToolBridge;
  /** Resolve a sub-workflow reference to a module, enabling `api.workflow()`. When omitted, `api.workflow()` throws. */
  resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>;
  /** Called with the final performance snapshot when perf is enabled. */
  onPerfSnapshot?: (snapshot: PerfSnapshot) => void | Promise<void>;
  /** Called with the final workflow subagent usage snapshot. */
  onUsageSnapshot?: (snapshot: WorkflowUsageSnapshot) => void | Promise<void>;
  /** Called once run identity and journal paths are known. */
  onRunMetadata?: (metadata: WorkflowRunMetadata) => void | Promise<void>;
  /** Called with the live progress source while a workflow is running, then undefined when it ends. */
  onProgressSource?: (source: WorkflowProgressSource | undefined) => void | Promise<void>;
  /** Called with the final completed progress snapshot after live workflow UI teardown. */
  onProgressSnapshot?: (snapshot: WorkflowProgressSnapshot) => void | Promise<void>;
  /** Called with the run's final failure attribution, counters and timing, for a completed or failed run alike. */
  onDiagnosticsSnapshot?: (snapshot: RunDiagnosticsSnapshot) => void | Promise<void>;
}

export interface WorkflowProgressSource {
  snapshot(): WorkflowProgressSnapshot;
  /** Durable lifecycle state of the run, so a finished snapshot can tell completed from failed. */
  readonly state?: () => WorkflowRunState;
  /** Skip one running agent by its progress row id; false when it is no longer running. */
  readonly skipAgent?: (agentId: number) => boolean;
  /** The run's failure attribution, counters and timing so far: transcript material, never persisted as is. */
  readonly diagnostics?: () => RunDiagnosticsSnapshot;
}

/** Options for a single `agent()` call. */
export type AgentToolHint = "search" | "external-search";
export type AgentResumePolicy = "read-only" | "off";

export interface IsolatedAgentResult<T> {
  readonly baselineOid?: string;
  readonly result: T;
  readonly patch: string;
  readonly changed: boolean;
}

export type WorkflowProgressEvent =
  | { type: "counter"; key: string; label: string; value: number }
  | { type: "counter_delta"; key: string; label: string; delta: number }
  | {
      type: "lane_item";
      lane: string;
      title: string;
      subtitle?: string;
      status: WorkflowLaneItemStatus;
      details?: string;
    }
  | { type: "summary"; key: string; value: string | number };

export interface AgentOptions<S extends TSchema = TSchema> {
  /** Label shown in the progress tree (e.g. "find:logic-bugs"). */
  label?: string;
  /** Phase to group this agent under in the progress tree. */
  phase?: string;
  /**
   * Optional model id. Overrides profile routing; when both model and profile are
   * omitted, inherit the host model. Explicit refs are strict: bare ids resolve as
   * Anthropic shorthand; use "provider/id" for other providers.
   */
  model?: string;
  /** Reasoning effort for this agent. Overrides the profile's configured effort. */
  thinkingLevel?: ThinkingLevel;
  /** Exact configured model route to use when model/thinkingLevel do not override it. */
  profile?: WorkflowModelProfileName;
  /**
   * Stable identity hint for resume replay. Use this for repeated logical calls
   * with identical prompts/options, e.g. `${stage}:${item.id}`.
   */
  cacheKey?: string;
  /**
   * Resume policy for this call. A shared-workspace agent that declares itself
   * read-only binds replay to the full Git-visible workspace; isolated agents bind
   * to their disposable baseline. An agent with no workspace capability (`tools: []`,
   * no tool hints or skills) replays on its prompt and session without a policy.
   * Any other shared agent is journaled unverified and replays only on a resume
   * with `resumeTrust` while the workspace is unchanged. Use "off" to disable both
   * journal reads and writes.
   */
  resume?: AgentResumePolicy;
  /**
   * Additional ignored/generated inputs under the workflow cwd that this
   * read-only agent may observe. Git-visible files across the repository are
   * captured automatically; list cwd-relative ignored paths here or use
   * `resume: "off"` when their bounded contents cannot be captured.
   */
  resumeInputs?: readonly string[];
  /** Run this agent in a disposable git worktree and return its patch with the result. */
  isolation?: "worktree";
  /** Apply a captured candidate to a fresh isolated baseline before evaluation. */
  candidatePatch?: { readonly baselineOid: string; readonly patch: string };
  /** Allowlist of concrete tool names the agent may use (e.g. ["read", "bash"]). */
  tools?: string[];
  /**
   * Dynamically include installed tools matching semantic categories. "search"
   * matches local grep/find/code-search tools; "external-search" matches installed
   * web search, browsing, and URL extraction tools.
   */
  toolHints?: readonly AgentToolHint[];
  /** Fail before prompting unless every semantic tool hint matched an installed tool. */
  requireToolHints?: boolean;
  /**
   * Skill names to expose to this subagent. Subagents receive no skills by default.
   * When omitted, clear prompt text such as `/skill:name`, `include skill name`, or
   * `use the name skill` is treated as a natural-language opt-in. Pass [] to suppress
   * prompt inference for prompts that mention skills only as subject matter.
   */
  skills?: readonly string[];
  /**
   * typebox schema. The agent must call the validated `final_answer` tool; bounded
   * repair exhaustion throws `WorkflowStructuredOutputError` instead of returning null.
   */
  schema?: S;
  /**
   * Output tokens this agent may spend. Once a turn reaches it, or the run's budget runs out, the agent is
   * asked to finish now (a schema agent can then only call `final_answer`); a tool turn after that rejects
   * with `WorkflowBudgetExceededError`. Not part of the call's replay identity.
   */
  maxOutputTokens?: number;
  /**
   * Let this agent use the headroom `budget.reserve()` set aside, e.g. for the synthesis after a fan-out that
   * spent the rest. Not part of the call's replay identity.
   */
  reserve?: boolean;
  /**
   * This agent's time limit in milliseconds, at most the run's agent timeout (the default). At 80% of it the
   * agent is asked to finish now; at the limit it rejects with `WorkflowAgentTimeoutError`. Not part of the
   * call's replay identity.
   */
  timeoutMs?: number;
  /**
   * Tool turns after which the agent is asked to finish now (a schema agent can then only call `final_answer`);
   * it is not stopped, so its time limit still bounds it. Not part of the call's replay identity.
   */
  maxTurns?: number;
}

/** Options for `api.classify()`. */
export interface ClassifyOptions {
  /**
   * Classifier model as "provider/id", or refs in preference order of which the first with working
   * credentials is used. Default: the first classifier model with working credentials.
   */
  model?: string | readonly string[];
  /** Label for usage reporting. Default: `classify:<provider>/<id>`. */
  label?: string;
  /** Phase to attribute usage to. Default: the current phase. */
  phase?: string;
}

/**
 * The primitives injected into every workflow run. A workflow is any module that
 * exports `meta` plus a default `async (api: WorkflowApi) => result`.
 */
export interface WorkflowApi {
  /** Run a schema subagent in a disposable worktree and return its structured result plus patch. */
  agent<S extends TSchema>(
    prompt: string,
    opts: AgentOptions<S> & { schema: S; isolation: "worktree" },
  ): Promise<IsolatedAgentResult<Static<S>>>;
  /** Run a text subagent in a disposable worktree and return its final text plus patch. */
  agent(prompt: string, opts: AgentOptions & { isolation: "worktree" }): Promise<IsolatedAgentResult<string>>;
  /** Run a subagent and return validated structured output; rejects with a recoverable typed error on repair exhaustion. */
  agent<S extends TSchema>(prompt: string, opts: AgentOptions<S> & { schema: S }): Promise<Static<S>>;
  /** Run a subagent and return its final assistant text. */
  agent(prompt: string, opts?: AgentOptions): Promise<string>;
  /**
   * Answer typed `choice`/`score`/`bool` questions about JSON `state` with a classifier model, without
   * starting a chat session: a cheap gate for triage, deduplication, or routing between stages. Answers
   * are keyed by question id. Rejects with a recoverable error when no classifier is configured or the
   * call fails; results are not journaled, so a resumed run classifies again.
   */
  classify(context: ClassifierContext, opts?: ClassifyOptions): Promise<Record<string, ClassifierAnswer>>;
  /**
   * Run another workflow inline as a sub-step and return its result: a registered workflow by name, or
   * an inline-format script file via `{ scriptPath }` relative to the workflow cwd. The child shares
   * this run's concurrency cap, abort signal, and perf sink, and its live-agent limit and budget unless
   * `options` gives it an allotment. Nests one level only: calling
   * `workflow()` from within a sub-workflow rejects. Rejects on an unknown name, an unreadable
   * scriptPath, or a script compile error — catch it to handle a missing sub-workflow gracefully.
   * `args` is the child's input: a string or any JSON value, read there as `api.input` and `api.args`.
   */
  workflow(ref: WorkflowRef, args?: unknown, options?: SubWorkflowOptions): Promise<unknown>;
  /**
   * Run every thunk concurrently and wait for all (a barrier). Recoverable thunk
   * failures become null slots by default; settled mode retains serialisable errors.
   */
  parallel: WorkflowParallel;
  /**
   * Run each item through all stages independently — no barrier between stages.
   * A recoverable stage failure drops that item to null and skips its later stages.
   */
  pipeline: Pipeline;
  /** Start a new phase; subsequent agents group under it in the progress tree. */
  phase(title: string): void;
  /** Emit a progress line. */
  log(message: string): void;
  /** Emit a structured progress event for native workflow UI surfaces. */
  progress(event: WorkflowProgressEvent): void;
  /**
   * The invocation's arguments as text: the string passed after the workflow name, a non-string tool or
   * `workflow()` argument as JSON text, or "" when none was given.
   */
  args: string;
  /** The invocation's arguments verbatim: the slash command's string, or the tool or `workflow()` JSON value. */
  input: unknown;
  /**
   * The results of the earlier completed runs the tool call named with `inputFromRun`, keyed by run id: each the
   * value its run record keeps, uncut, with keys the record treats as sensitive (message, prompt, env, ...) reading
   * "[redacted]". `{}` when the call named none, and in a sub-workflow.
   */
  fromRuns: Readonly<Record<string, unknown>>;
  /** Working directory of the host session (typically the repo root). */
  cwd: string;
  /**
   * Token budget for the run. `budget.total` is the output-token ceiling (null when unset),
   * `spent()`/`remaining()` are live and count running agents' ended turns. Guard loops with
   * `while (budget.total && budget.remaining() > N)`; `agent()` throws `WorkflowBudgetExceededError` once the
   * ceiling is reached. `budget.reserve(n)` keeps `n` of it for `agent({ reserve: true })` calls.
   */
  budget: WorkflowBudget;
  /**
   * The run's live-agent limit. `remaining()` is live: admissions left before `agent()` throws
   * `WorkflowAgentLimitError` (journal replays take none). Reserve what later stages need before a fan-out.
   */
  agents: WorkflowAgentCapacity;
  /** Abort signal for the run, propagated from the host. */
  signal: AbortSignal | undefined;
}

/**
 * A sub-workflow's allotment of its parent's capacity, so siblings run side by side cannot spend what another
 * planned on. The child's `api.agents` and `api.budget` show its slice, and every call it makes still counts
 * against the parent's.
 */
export interface SubWorkflowOptions {
  /** Live agents the child may start: its admissions stop here, or at the parent's limit if that comes first. */
  maxAgents?: number;
  /**
   * Output tokens the child may spend: its budget total is the smaller of this and what the parent's ordinary
   * agents have left when it starts, and its agents also stop once the parent's budget does.
   */
  budget?: number;
}

export interface WorkflowAgentCapacity {
  readonly max: number;
  remaining(): number;
}

export type WorkflowRun = (api: WorkflowApi) => Promise<unknown>;

/**
 * `file` workflows resolve by name from `path` under `root`. Their `fingerprint` hashes the `root` tree,
 * revalidated on resume because imports may load lazily, unless `selfContained` marks a compiled saved
 * script: it can import nothing, so the hash of its own content is its whole identity.
 */
export type WorkflowSourceIdentity =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly root: string;
      readonly fingerprint: string;
      readonly selfContained?: true;
    }
  | { readonly kind: "fingerprint"; readonly fingerprint: string }
  | { readonly kind: "unverifiable"; readonly reason: string };

/** The authored exports of a workflow module. */
export interface WorkflowModule {
  meta: WorkflowMeta;
  default: WorkflowRun;
}

/** A validated workflow plus engine-owned provenance used for safe resume replay. */
export interface LoadedWorkflow extends WorkflowModule {
  readonly source: WorkflowSourceIdentity;
  readonly isolatedWorktreeBaseline?: WorktreeBaseline;
  /** An inline run's script source, persisted beside its run record so the run can be read and relaunched. */
  readonly inlineScript?: string;
  /**
   * Maps an error to the line of this workflow's own script that threw it (or awaited the call that did),
   * for fan-out script-error logs. Set for compiled scripts (inline, `scriptPath` and saved `.js`); errors
   * from other workflows log unlocated.
   */
  readonly locateScriptError?: ScriptErrorLocator;
  /**
   * Quotes a line of this workflow's own script as `at script line N: <text>`, beside `locateScriptError`. For
   * transcript text only: a script line may quote prompt text, so it never reaches a run record.
   */
  readonly quoteScriptLine?: ScriptLineQuoter;
  /** What the compiler's lint warned about in this script; a run reports them in its Health block. */
  readonly lintWarnings?: readonly ScriptLintWarning[];
}
