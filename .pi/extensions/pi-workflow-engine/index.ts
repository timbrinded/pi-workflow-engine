import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  defineTool,
  getSelectListTheme,
  keyText,
  VERSION,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, SelectItem } from "@earendil-works/pi-tui";
import {
  WORKFLOW_RUNS_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  type LoadedWorkflow,
  type WorkflowModule,
  type WorkflowProgressSource,
  type WorkflowRef,
  type WorkflowRunInput,
  type WorkflowRunMetadata,
} from "./src/types.ts";
import { showWorkflowInspector } from "./src/ui/workflow-inspector.ts";
import { WorkflowPicker } from "./src/ui/workflow-picker.ts";
import type { PerfSink } from "./src/perf.ts";
import type { DiscoverWorkflowsOptions } from "./src/discovery.ts";
import {
  formatTurnBudgetLine,
  registerDynamax,
  resolveTurnBudget,
  turnBudgetSpentMessage,
  type DynamaxHandle,
} from "./src/dynamax.ts";
import { resolveDynamaxShortcuts, type DynamaxShortcuts } from "./src/dynamax-shortcuts.ts";
import { ReviewSessionCoordinator } from "./src/review/review-session-coordinator.ts";
import { isWorkflowResult, renderWorkflowResult, type WorkflowResultHints } from "./src/ui/workflow-result-renderer.ts";
import { renderWorkflowToolCall, renderWorkflowToolResult } from "./src/ui/workflow-tool-renderer.ts";
import {
  parseWorkflowInvocation,
  resolveWorkflowRunOptions,
  type ResolvedWorkflowRunOptions,
  WORKFLOW_AGENT_TIMEOUT_MAX_MS,
  WORKFLOW_AGENT_TIMEOUT_MIN_MS,
  WORKFLOW_AGENT_RETRIES_MAX,
  WORKFLOW_AGENT_RETRIES_MIN,
  WORKFLOW_BUDGET_MAX,
  WORKFLOW_BUDGET_MIN,
  WORKFLOW_MAX_AGENTS_MAX,
  WORKFLOW_MAX_AGENTS_MIN,
  WORKFLOW_USAGE_LIMIT_ATTEMPTS_MAX,
  WORKFLOW_USAGE_LIMIT_ATTEMPTS_MIN,
  WORKFLOW_USAGE_LIMIT_DELAY_MAX_MS,
  WORKFLOW_USAGE_LIMIT_DELAY_MIN_MS,
} from "./src/options.ts";
import { executeWorkflowInvocation, type WorkflowResultEnvelope, type WorkflowRunReport } from "./src/workflow-execution.ts";
import { SUBAGENT_TURN_RETRIES } from "./src/agent-session.ts";
import { formatWorkflowFailureForContext, formatWorkflowResultForContext } from "./src/workflow-result-context.ts";
import { registerWorkflowModelProfileCommand } from "./src/model-profile-command.ts";
import { BackgroundWorkflowCoordinator } from "./src/background-workflows.ts";
import { backgroundUnavailableResult, startBackgroundWorkflowTool } from "./src/background-workflow-tool.ts";
import { registerWorkflowRunCommand, WorkflowRunController } from "./src/workflow-run-controller.ts";
import { completeCurrentArgument, splitArgumentPrefix } from "./src/command-completions.ts";
import { assertSupportedPiVersion } from "./src/pi-compat.ts";
import { formatWorkflowInspection, workflowInspectionSnapshot } from "./src/ui/workflow-format.ts";
import { appendWorkflowUsage, workflowUsageForPi, type WorkflowUsageSnapshot } from "./src/usage.ts";
import { unknownErrorMessage } from "./src/unknown-error.ts";
import { formatScriptLineExcerpt } from "./src/script-error-location.ts";
import { createHostToolBridge, isMcpToolName } from "./src/host-tools.ts";
import { appendSectionToForcedPrompt } from "./src/prompt-sections.ts";
import { WORKFLOWS_SECTION, WorkflowCatalogPrompt } from "./src/workflow-catalog.ts";
import { registerWorkflowSizeCommand, resolveWorkflowSize, workflowSettingsPaths } from "./src/workflow-settings.ts";
import { isRecord } from "./src/guards.ts";
import {
  INVALID_WORKFLOW_INVOCATION_MESSAGE,
  normalizeWorkflowToolRequest,
  workflowToolReach,
  type WorkflowToolRequest,
} from "./src/workflow-tool-request.ts";
import { workflowArgsText } from "./src/workflow-input.ts";
import { WorkflowInspections, type ActiveWorkflowInspection, type LastWorkflowInspection } from "./src/workflow-inspections.ts";
import {
  executeWorkflowRunsTool,
  formatStillRunningLines,
  WORKFLOW_RUNS_WAIT_DEFAULT_MS,
  WORKFLOW_RUNS_WAIT_MAX_MS,
} from "./src/workflow-runs-tool.ts";
import { isWakeGroup } from "./src/workflow-run-background.ts";
import { sessionWorkflowRunIds, WORKFLOW_FAILED_ERROR, WORKFLOW_RESULT_CUSTOM_TYPE } from "./src/session-workflow-runs.ts";
import { loadResumeArgs } from "./src/workflow-run-args.ts";
import { resolveWorkflowRunInputs } from "./src/workflow-run-inputs.ts";
import { checkWorkflowRunResume } from "./src/workflow-run-resume.ts";
import { registerWorkflowLedger } from "./src/workflow-ledger.ts";
import { ProjectWorkflowRunStore } from "./src/workflow-run-store.ts";
import { formatWorkflowCapacityLine, resolveWorkflowCapacity } from "./src/workflow-capacity.ts";
import { workflowPreflightResult, type WorkflowPreflight, type WorkflowPreflightResult } from "./src/workflow-preflight.ts";
import { toolHintMatches } from "./src/tool-capabilities.ts";

export type { ActiveWorkflowInspection, LastWorkflowInspection } from "./src/workflow-inspections.ts";

/** Extension root (this file lives in <repo>/.pi/extensions/pi-workflow-engine/index.ts). */
const EXTENSION_DIR = fileURLToPath(new URL(".", import.meta.url));
/** The package's authoring skill, named by path so the guideline still resolves when skills are filtered out. */
const WORKFLOW_AUTHORING_SKILL_PATH = fileURLToPath(new URL("../../../skills/workflow-authoring/SKILL.md", import.meta.url));

type DiscoveryModule = typeof import("./src/discovery.ts");
type EngineModule = typeof import("./src/engine.ts");
type InlineWorkflowModule = typeof import("./src/inline-workflow.ts");
type WorkflowScriptFileModule = typeof import("./src/workflow-script-file.ts");

async function loadDiscovery(): Promise<DiscoveryModule> {
  return await import("./src/discovery.ts");
}

async function loadEngine(): Promise<EngineModule> {
  return await import("./src/engine.ts");
}

async function loadInlineWorkflow(): Promise<InlineWorkflowModule> {
  return await import("./src/inline-workflow.ts");
}

async function loadWorkflowScriptFile(): Promise<WorkflowScriptFileModule> {
  return await import("./src/workflow-script-file.ts");
}

async function createInvocationPerf(options: ResolvedWorkflowRunOptions): Promise<PerfSink | undefined> {
  if (!options.perf) return undefined;
  const { createPerfRecorder } = await import("./src/perf.ts");
  return createPerfRecorder(true);
}

/** What workflow discovery reads from a session: its cwd, and whether its project's saved scripts may load. */
export type WorkflowDiscoveryContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;

/** Project `.pi/workflows` scripts load only in a project pi trusts, like pi's own project resources. */
function projectWorkflowDir(ctx: WorkflowDiscoveryContext): string | undefined {
  return ctx.isProjectTrusted() ? ctx.cwd : undefined;
}

/** Every workflow a session can run, with the project-trust gate applied in this one place. */
async function discoverForSession(
  ctx: WorkflowDiscoveryContext,
  options: Omit<DiscoverWorkflowsOptions, "projectDir"> = {},
): Promise<Map<string, LoadedWorkflow>> {
  const { discoverWorkflows } = await loadDiscovery();
  return await discoverWorkflows(EXTENSION_DIR, { ...options, projectDir: projectWorkflowDir(ctx) });
}

/**
 * Resolve an `api.workflow()` reference: a registered workflow by name, or an inline-format script file
 * via `{ scriptPath }` relative to the cwd. Throws on an unknown name, an unreadable scriptPath, or a
 * compile error.
 */
export async function resolveWorkflowRef(ctx: WorkflowDiscoveryContext, ref: WorkflowRef, perf?: PerfSink): Promise<LoadedWorkflow> {
  if (typeof ref !== "string") {
    // Inline scripts are untyped, so check the shape the type promises.
    const scriptPath: unknown = isRecord(ref) ? ref.scriptPath : undefined;
    if (typeof scriptPath !== "string") throw new Error("workflow() expects a workflow name or { scriptPath }");
    const { compileWorkflowScriptFile } = await loadWorkflowScriptFile();
    return await compileWorkflowScriptFile(ctx.cwd, scriptPath);
  }
  const workflows = await discoverForSession(ctx, { perf });
  const mod = workflows.get(ref);
  if (!mod) {
    const available = [...workflows.keys()].join(", ") || "(none)";
    throw new Error(`Unknown workflow "${ref}". Available: ${available}`);
  }
  return mod;
}

const AUTHOR_TEMP_WORKFLOW_VALUE = "__author-temporary-workflow__";
const AUTHOR_TEMP_WORKFLOW_LABEL = "+ author a one-off workflow";
const AUTHOR_TEMP_WORKFLOW_DESCRIPTION = "Ask the host agent to author and run an inline workflow.";

const WORKFLOW_OPTION_COMPLETIONS = [
  { value: "--inspect", description: "Open the live workflow inspector" },
  { value: "--refresh", description: "Reload .ts drop-in workflows" },
  { value: "--perf", description: "Collect workflow performance metrics" },
  { value: "--result-viewer", description: "Open supported result viewers" },
  { value: "--no-result-viewer", description: "Skip supported result viewers" },
  { value: "--resume-edited", description: "Allow resume after workflow source edits" },
  { value: "--concurrency=", description: "Set the global subagent concurrency cap" },
  { value: "--parallel-limit=", description: "Set the parallel()/pipeline() in-flight limit" },
  { value: "--max-agents=", description: "Set the maximum admitted live agents" },
  { value: "--agent-timeout-ms=", description: "Set the timeout for each agent attempt" },
  { value: "--agent-retries=", description: "Restart an agent after pi's in-session turn retries are exhausted" },
  { value: "--budget=", description: "Set the workflow output-token budget" },
  { value: "--resume=", description: "Resume from a retained workflow run ID" },
  { value: "--resume-trust", description: "With --resume, also replay unverified results while the workspace is unchanged" },
] as const;

/** Completions get no context, so the project's scripts come from the active session's tracked dir. */
async function workflowArgumentCompletions(argumentPrefix: string, projectDir: string | undefined): Promise<AutocompleteItem[] | null> {
  const parts = splitArgumentPrefix(argumentPrefix);
  if (parts.completed.length === 0) {
    const { discoverWorkflows } = await loadDiscovery();
    const workflows = await discoverWorkflows(EXTENSION_DIR, { projectDir });
    return completeCurrentArgument(
      argumentPrefix,
      [...workflows.values()].map((workflow) => ({
        value: workflow.meta.name,
        description: workflow.meta.description,
      })),
    );
  }
  return completeCurrentArgument(argumentPrefix, WORKFLOW_OPTION_COMPLETIONS);
}

/**
 * The active session's trusted project dir, kept for surfaces pi calls without a context. Session
 * replacement invalidates a context, so only this value is kept.
 */
function trackProjectWorkflowDir(pi: ExtensionAPI): () => string | undefined {
  let projectDir: string | undefined;
  pi.on("session_start", (_event, ctx) => {
    projectDir = projectWorkflowDir(ctx);
  });
  pi.on("session_shutdown", () => {
    projectDir = undefined;
  });
  return () => projectDir;
}

/** Registered workflows in discovery order (built-ins first), then the author option. */
async function selectWorkflowValue(workflows: ReadonlyMap<string, WorkflowModule>, ctx: ExtensionCommandContext): Promise<string | undefined> {
  const workflowItems: SelectItem[] = [...workflows.values()].map((workflow) => ({
    value: workflow.meta.name,
    label: workflow.meta.name,
    description: workflow.meta.description,
  }));
  if (ctx.mode === "tui") {
    const items = [...workflowItems, { value: AUTHOR_TEMP_WORKFLOW_VALUE, label: AUTHOR_TEMP_WORKFLOW_LABEL }];
    return await ctx.ui.custom<string | undefined>((...[, theme, , done]) => new WorkflowPicker(items, theme, getSelectListTheme(), done));
  }
  const choices = [
    ...workflowItems.map((item) => ({ value: item.value, display: `${item.label} — ${item.description}` })),
    { value: AUTHOR_TEMP_WORKFLOW_VALUE, display: `${AUTHOR_TEMP_WORKFLOW_LABEL} — ${AUTHOR_TEMP_WORKFLOW_DESCRIPTION}` },
  ];
  const selected = await ctx.ui.select("Run a workflow", choices.map((choice) => choice.display));
  return choices.find((choice) => choice.display === selected)?.value;
}

const workflowInspections = new WeakMap<ExtensionAPI, WorkflowInspections>();

function inspectionsFor(pi: ExtensionAPI): WorkflowInspections {
  const existing = workflowInspections.get(pi);
  if (existing) return existing;
  const created = new WorkflowInspections();
  workflowInspections.set(pi, created);
  return created;
}

/**
 * Whether a run executes in this process, sync or background, in any session. A run's record cannot say: a run
 * cut off with its process keeps `queued` or `running` until something reconciles it.
 */
function runLiveCheck(pi: ExtensionAPI, backgroundWorkflows: BackgroundWorkflowCoordinator): (runId: string) => boolean {
  return (runId) => backgroundWorkflows.isActive(runId) || inspectionsFor(pi).isActive(runId);
}

export async function openWorkflowInspector(ctx: ExtensionContext, inspection: LastWorkflowInspection | ActiveWorkflowInspection): Promise<void> {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    ctx.ui.notify(formatWorkflowInspection(inspection), "info");
    return;
  }
  // Only a live inspection can skip agents; a finished one is a snapshot.
  const controls = "skipAgent" in inspection ? { skipAgent: inspection.skipAgent } : undefined;
  await showWorkflowInspector(
    ctx.ui,
    () => workflowInspectionSnapshot(inspection),
    () => ({ state: inspection.state?.(), chainedFrom: inspection.chainedFrom }),
    controls,
  );
}

/** The newest run still executing in this session, else the last one to finish. */
async function openAvailableWorkflowInspector(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const inspection = inspectionsFor(pi).current(ctx);
  if (!inspection) {
    ctx.ui.notify("No workflow inspector is available yet", "warning");
    return;
  }
  await openWorkflowInspector(ctx, inspection);
}

function bindActiveWorkflowInspection(
  name: string,
  args: string,
  source: WorkflowProgressSource,
  options: Pick<ResolvedWorkflowRunOptions, "background" | "fromRuns">,
  settled: Promise<WorkflowRunReport | undefined>,
): ActiveWorkflowInspection {
  const { runId, startedAt } = source.snapshot();
  return {
    runId,
    name,
    args,
    startedAt,
    background: options.background !== undefined,
    chainedFrom: options.fromRuns?.map((run) => run.runId),
    snapshot: () => source.snapshot(),
    state: source.state,
    skipAgent: source.skipAgent,
    diagnostics: source.diagnostics,
    settled,
  };
}

export function buildTemporaryWorkflowAuthorPrompt(brief: string): string {
  return `dynamax author and run a temporary one-shot inline workflow.

User brief:
${brief.trim()}

Use the workflow tool with a script argument, not a saved workflow name, and read the workflow-authoring skill before writing the script.
Do not edit files unless the user explicitly requested edits.`;
}

export interface WorkflowToolErrorResult<TDetails = WorkflowToolErrorDetails> {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: TDetails;
  /** The model sees a failed call while the renderer still reads `details`. */
  readonly isError: true;
}

type WorkflowToolErrorDetails =
  | { readonly error: "invalid_workflow_invocation" }
  | { readonly error: "inline_compile_error"; readonly message: string }
  | { readonly error: "invalid_script_path"; readonly message: string };

function workflowToolError<TDetails>(text: string, details: TDetails): WorkflowToolErrorResult<TDetails> {
  return { content: [{ type: "text", text }], details, isError: true };
}

/** The user's turn pool has less than a run's minimum left; `running` runs still draw on it. */
function turnBudgetSpentResult(
  total: number,
  running: number,
): WorkflowToolErrorResult<{ readonly error: "turn_budget_spent"; readonly total: number; readonly running?: number }> {
  return workflowToolError(
    turnBudgetSpentMessage(total, running),
    running > 0 ? { error: "turn_budget_spent", total, running } : { error: "turn_budget_spent", total },
  );
}

export function invalidWorkflowInvocationResult(): WorkflowToolErrorResult {
  return workflowToolError(INVALID_WORKFLOW_INVOCATION_MESSAGE, { error: "invalid_workflow_invocation" });
}

/** `excerpt` quotes the failing script line: transcript text only, so it stays out of `details.message`. */
export function inlineCompileErrorResult(message: string, excerpt?: string): WorkflowToolErrorResult {
  const text = `Inline workflow did not compile: ${message}`;
  return workflowToolError(excerpt === undefined ? text : `${text}\n${excerpt}`, { error: "inline_compile_error", message });
}

function unknownWorkflowResult(name: string, workflows: ReadonlyMap<string, unknown>): WorkflowToolErrorResult<unknown> {
  const available = [...workflows.keys()].join(", ") || "(none)";
  return workflowToolError(`Unknown workflow "${name}". Available: ${available}`, { error: "unknown_workflow", available });
}

function invalidScriptPathResult(message: string): WorkflowToolErrorResult {
  return workflowToolError(message, { error: "invalid_script_path", message });
}

type InlineToolRequest = { readonly kind: "inline"; readonly script: string } | { readonly kind: "script-path"; readonly scriptPath: string };

/**
 * Compile the tool's inline `script` or `scriptPath` file with `compile` (a run's compiler, or the `validateOnly`
 * preflight), shaping contract failures as tool errors.
 */
async function compileInlineToolWorkflow<T extends object>(
  cwd: string,
  request: InlineToolRequest,
  compile: (inline: InlineWorkflowModule, source: string) => T,
): Promise<T | WorkflowToolErrorResult> {
  const [inline, scriptFile] = await Promise.all([loadInlineWorkflow(), loadWorkflowScriptFile()]);
  let source: string | undefined;
  try {
    source = request.kind === "inline" ? request.script : await scriptFile.readWorkflowScriptFile(cwd, request.scriptPath);
    return compile(inline, source);
  } catch (error) {
    if (error instanceof scriptFile.WorkflowScriptPathError) return invalidScriptPathResult(error.message);
    if (error instanceof inline.InlineWorkflowCompileError) {
      const location = error.scriptLocation;
      return inlineCompileErrorResult(error.message, location && source !== undefined ? formatScriptLineExcerpt(source, location) : undefined);
    }
    throw error;
  }
}

/**
 * `validateOnly`: compile and lint a script, or read a registered workflow's meta, and report what a run would get,
 * the capacity line and the installed tools each `toolHints` category matches. No run record, agent or budget.
 */
async function validateWorkflowToolRequest(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  request: Exclude<WorkflowToolRequest, { readonly kind: "error" }>,
): Promise<WorkflowPreflightResult | WorkflowToolErrorResult<unknown>> {
  let checked: Pick<WorkflowPreflight, "kind" | "meta" | "lint" | "agentCallSites">;
  if (request.kind === "named") {
    const workflows = await discoverForSession(ctx);
    const named = workflows.get(request.name);
    if (!named) return unknownWorkflowResult(request.name, workflows);
    // A saved script compiled at discovery and keeps its lint warnings; a TypeScript workflow was never linted.
    checked = { kind: "registered", meta: named.meta, lint: named.lintWarnings && { errors: [], warnings: named.lintWarnings } };
  } else {
    const preflight = await compileInlineToolWorkflow(ctx.cwd, request, (inline, source) => inline.preflightInlineWorkflow(source));
    if ("isError" in preflight) return preflight;
    checked = { kind: "script", ...preflight };
  }
  // pi's own and extension tools reach every run; host MCP tools only through a synchronous run's bridge.
  const installed = [
    ...pi.getAllTools().filter((tool) => !isMcpToolName(tool.name) && tool.name !== WORKFLOW_TOOL_NAME && tool.name !== WORKFLOW_RUNS_TOOL_NAME),
    ...createHostToolBridge(() => pi.getAllTools(), ctx).tools(),
  ];
  return workflowPreflightResult({
    ...checked,
    capacity: formatWorkflowCapacityLine(await resolveWorkflowCapacity(ctx)),
    toolHints: toolHintMatches(installed),
  });
}

export type WorkflowPickerSelection =
  | { readonly kind: "run"; readonly name: string; readonly args: string }
  | { readonly kind: "author"; readonly brief: string };

export async function pickWorkflow(
  workflows: ReadonlyMap<string, WorkflowModule>,
  ctx: ExtensionCommandContext,
): Promise<WorkflowPickerSelection | undefined> {
  const name = await selectWorkflowValue(workflows, ctx);
  if (!name) return undefined;

  if (name === AUTHOR_TEMP_WORKFLOW_VALUE) {
    const brief = await ctx.ui.editor(
      "Describe temporary workflow",
      "Goal:\n\nAgents to run:\n- \n\nFinal output should include:\n- summary\n- findings\n- next steps\n",
    );
    const trimmed = brief?.trim();
    return trimmed ? { kind: "author", brief: trimmed } : undefined;
  }

  if (name !== "code-review") return { kind: "run", name, args: "" };
  // Escape resolves undefined and cancels; only a submitted blank target means auto-detect.
  const target = await ctx.ui.input("Code-review target/instructions", "Blank = auto-detect diff");
  return target === undefined ? undefined : { kind: "run", name, args: target.trim() };
}

export async function sendWorkflowResult(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  name: string,
  mod: LoadedWorkflow,
  args: string,
  options: ResolvedWorkflowRunOptions,
  perfRecorder?: PerfSink,
  reviewSessions: ReviewSessionCoordinator = createReviewSessionCoordinator(pi),
): Promise<void> {
  const envelope = await executeResolvedWorkflow(pi, ctx, name, mod, args, options, { perfRecorder });
  const retained = reviewSessions.remember(ctx, envelope, options);
  publishWorkflowResult(pi, envelope);
  await reviewSessions.present(ctx, retained, options);
}

interface WorkflowExecutionHooks {
  /** A synchronous tool reports usage on its result. Other entry points record it in the Pi session. */
  readonly onToolUsage?: (snapshot: WorkflowUsageSnapshot) => void;
  readonly perfRecorder?: PerfSink;
  /** Receives the run's Health block and resume call as it settles, a failed run's included. */
  readonly onSettled?: (report: WorkflowRunReport) => void;
}

/** `input` is a slash command's argument string, or a tool call's string or JSON value. */
async function executeResolvedWorkflow(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  name: string,
  mod: LoadedWorkflow,
  input: unknown,
  options: ResolvedWorkflowRunOptions,
  hooks: WorkflowExecutionHooks = {},
): Promise<WorkflowResultEnvelope> {
  const { perfRecorder } = hooks;
  const { runResolvedWorkflow } = await loadEngine();
  let liveInspection: ActiveWorkflowInspection | undefined;
  const inspections = inspectionsFor(pi).forSession(ctx);
  const args = workflowArgsText(input);
  // Resolves once the run's record has settled, so a `workflow_runs` wait then reads its final state.
  const settled = Promise.withResolvers<WorkflowRunReport | undefined>();
  let report: WorkflowRunReport | undefined;
  try {
    return await executeWorkflowInvocation({
      ctx,
      name,
      mod,
      args: input,
      options,
      perfRecorder,
      runResolvedWorkflow,
      resolveWorkflow: (ref) => resolveWorkflowRef(ctx, ref, perfRecorder),
      onUsageSnapshot(snapshot) {
        if (hooks.onToolUsage) hooks.onToolUsage(snapshot);
        else if (liveInspection && inspectionsFor(pi).activeRun(ctx, liveInspection.runId) === liveInspection) {
          appendWorkflowUsage(pi, snapshot);
        }
      },
      onSettled(settledReport) {
        report = settledReport;
        hooks.onSettled?.(settledReport);
      },
      onProgressSource(source) {
        // The run stays listed until its record settles below, not just until its progress source clears.
        if (!source) return;
        liveInspection = bindActiveWorkflowInspection(name, args, source, options, settled.promise);
        inspections.active.set(liveInspection.runId, liveInspection);
      },
      onProgressSnapshot(snapshot) {
        // The durable state settles after this final snapshot; keep reading it from the live source.
        inspections.last = {
          name,
          args,
          completedAt: snapshot.doneAt ?? Date.now(),
          snapshot,
          state: liveInspection?.state,
          chainedFrom: liveInspection?.chainedFrom,
        };
      },
    });
  } finally {
    if (liveInspection && inspections.active.get(liveInspection.runId) === liveInspection) inspections.active.delete(liveInspection.runId);
    settled.resolve(report);
  }
}

function publishWorkflowResult(pi: ExtensionAPI, envelope: WorkflowResultEnvelope): void {
  pi.sendMessage(
    {
      customType: WORKFLOW_RESULT_CUSTOM_TYPE,
      content: formatWorkflowResultForContext(envelope),
      display: true,
      details: envelope,
    },
    { triggerTurn: false },
  );
}

function createReviewSessionCoordinator(pi: ExtensionAPI): ReviewSessionCoordinator {
  return new ReviewSessionCoordinator(pi, {
    async runFollowUp(ctx, workflow, options) {
      const perfRecorder = await createInvocationPerf(options);
      return await executeResolvedWorkflow(pi, ctx, workflow.meta.name, workflow, "", options, { perfRecorder });
    },
    publish: (envelope) => publishWorkflowResult(pi, envelope),
  });
}

export default function workflowEngine(pi: ExtensionAPI, shortcuts: DynamaxShortcuts = resolveDynamaxShortcuts()): void {
  assertSupportedPiVersion(VERSION);
  const reviewSessions = createReviewSessionCoordinator(pi);
  const backgroundWorkflows = new BackgroundWorkflowCoordinator(pi, {
    stillRunning: (ctx, excludeRunIds) => formatStillRunningLines(inspectionsFor(pi).activeRuns(ctx), excludeRunIds),
  });
  const sessionProjectDir = trackProjectWorkflowDir(pi);
  const workflowRuns = new WorkflowRunController(backgroundWorkflows, {
    async resolveWorkflow(name, ctx) {
      return (await discoverForSession(ctx)).get(name);
    },
    async execute(ctx, name, workflow, input, options, remember) {
      const perfRecorder = await createInvocationPerf(options);
      const envelope = await executeResolvedWorkflow(pi, ctx, name, workflow, input, options, { perfRecorder, onSettled: remember });
      reviewSessions.remember(ctx, envelope, options);
    },
  });
  backgroundWorkflows.onRunSettled((ctx, runId) => workflowRuns.runSettled(ctx, runId));
  const workflowCatalog = new WorkflowCatalogPrompt({
    async discover(ctx) {
      return [...(await discoverForSession(ctx)).values()].map((workflow) => workflow.meta);
    },
    size: (ctx) => resolveWorkflowSize(workflowSettingsPaths(ctx.cwd)).size,
    capacity: async (ctx) => formatWorkflowCapacityLine(await resolveWorkflowCapacity(ctx)),
  });
  // Before Dynamax, so the stable catalog section precedes the per-turn opt-in section.
  registerWorkflowCatalog(pi, workflowCatalog);
  registerWorkflowSizeCommand(pi, (ctx) => workflowCatalog.forget(ctx));
  const dynamax = registerDynamax(pi, shortcuts, { openInspector: (ctx) => openAvailableWorkflowInspector(pi, ctx) });
  backgroundWorkflows.onDynamaxContinuation((ctx, continuation) => dynamax.armContinuation(ctx, continuation));
  // The catalog's capacity line names the profile routes, so a route change rebuilds it.
  registerWorkflowModelProfileCommand(pi, (ctx) => workflowCatalog.forget(ctx));
  registerWorkflowRunCommand(pi, workflowRuns);
  registerWorkflowLedger(pi);
  pi.on("session_start", async (_event, ctx) => {
    await backgroundWorkflows.sessionStarted(ctx);
    await workflowRuns.sessionStarted(ctx);
  });
  pi.on("agent_settled", async (_event, ctx) => {
    await backgroundWorkflows.agentSettled(ctx);
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    workflowRuns.sessionShutdown(ctx);
    await backgroundWorkflows.sessionShutdown(ctx);
    inspectionsFor(pi).forget(ctx);
    reviewSessions.dispose(ctx);
  });
  if (shortcuts.results) {
    pi.registerShortcut(shortcuts.results, {
      description: "Open last code-review results",
      handler: async (ctx) => {
        await reviewSessions.reopen(ctx);
      },
    });
  }

  pi.registerMessageRenderer(WORKFLOW_RESULT_CUSTOM_TYPE, (message, { expanded }, theme) => {
    const details = message.details;
    const view = isWorkflowResult(details) ? details : { name: "workflow", result: details ?? message.content };
    return renderWorkflowResult(view, expanded, theme, workflowResultHints(shortcuts));
  });

  pi.registerCommand("workflow:inspector", {
    description: "Open the current, last, or a given run's inspector (live while it runs in this session)",
    getArgumentCompletions: (argumentPrefix) => workflowRuns.inspectorArgumentCompletions(argumentPrefix),
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      if (trimmed && trimmed !== "last") {
        const live = inspectionsFor(pi).activeRun(ctx, trimmed);
        if (live) {
          await openWorkflowInspector(ctx, live);
          return;
        }
        if (await workflowRuns.inspectStoredRun(ctx, trimmed)) return;
        ctx.ui.notify(`Workflow run ${trimmed} was not found.`, "warning");
        return;
      }
      await openAvailableWorkflowInspector(pi, ctx);
    },
  });

  pi.registerCommand("workflow:results", {
    description: "Reopen the last code-review findings viewer",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (args.trim()) {
        ctx.ui.notify("Usage: /workflow:results", "warning");
        return;
      }
      await reviewSessions.reopen(ctx);
    },
  });

  async function runWorkflowCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const invocation = parseWorkflowInvocation(args);
    if (invocation.optionErrors.length > 0) {
      ctx.ui.notify(`Invalid workflow option: ${invocation.optionErrors.join("; ")}`, "warning");
      return;
    }
    const options = resolveWorkflowRunOptions(invocation.options);
    const perfRecorder = await createInvocationPerf(options);
    const workflows = await discoverForSession(ctx, { refresh: invocation.refreshDiscovery, perf: perfRecorder });
    const available = [...workflows.keys()].join(", ") || "(none)";
    if (!invocation.name && !ctx.hasUI) {
      ctx.ui.notify(`Usage: /workflow <name> [args]. Available: ${available}`, "warning");
      return;
    }
    const selection: WorkflowPickerSelection | undefined = invocation.name
      ? { kind: "run", name: invocation.name, args: invocation.args }
      : await pickWorkflow(workflows, ctx);
    // Dismissing the picker or one of its follow-up prompts is a deliberate cancel, not a usage error.
    if (!selection) return;

    if (selection.kind === "author") {
      // A send while the agent streams is rejected, which would leave the one-shot armed for an unrelated prompt.
      await ctx.waitForIdle();
      dynamax.markOneShot(ctx);
      pi.sendUserMessage(buildTemporaryWorkflowAuthorPrompt(selection.brief));
      return;
    }

    const mod = workflows.get(selection.name);
    if (!mod) {
      ctx.ui.notify(`Unknown workflow "${selection.name}". Available: ${available}`, "error");
      return;
    }

    await sendWorkflowResult(pi, ctx, selection.name, mod, selection.args, options, perfRecorder, reviewSessions);
  }

  pi.registerCommand("workflow", {
    description: "Run a multi-agent workflow: /workflow <name> [args]",
    getArgumentCompletions: (argumentPrefix) => workflowArgumentCompletions(argumentPrefix, sessionProjectDir()),
    handler: runWorkflowCommand,
  });

  pi.registerCommand("refactor", {
    description: "Apply cleanup edits to a diff, or pass --review-only for findings without edits.",
    handler: (args, ctx) => runWorkflowCommand(`refactor ${args}`, ctx),
  });

  registerWorkflowTool(pi, reviewSessions, backgroundWorkflows, shortcuts, dynamax);
  registerWorkflowRunsTool(pi, backgroundWorkflows);
}

/** Add the `<workflows>` catalog to every run that can call the workflow tool. */
function registerWorkflowCatalog(pi: ExtensionAPI, catalog: WorkflowCatalogPrompt): void {
  pi.on("session_start", (_event, ctx) => catalog.forget(ctx));
  pi.on("session_shutdown", (_event, ctx) => catalog.forget(ctx));
  pi.on("before_agent_start", async (event, ctx) => {
    const options = event.systemPromptOptions;
    // Subagent sessions withhold the workflow tool, so they skip the catalog as well.
    if (!options.selectedTools.includes(WORKFLOW_TOOL_NAME)) return undefined;
    const text = await catalog.section(ctx);
    if (text === undefined) return undefined;
    options.sections[WORKFLOWS_SECTION] = text;
    return appendSectionToForcedPrompt(options, WORKFLOWS_SECTION);
  });
}

/** Result footers advertise the configured triage and inspector shortcuts and pi's current expand key, read at render time. */
function workflowResultHints(shortcuts: DynamaxShortcuts): WorkflowResultHints {
  return {
    triage: shortcuts.results ?? "/workflow:results",
    inspect: shortcuts.inspector ?? "/workflow:inspector",
    expand: keyText("app.tools.expand") || undefined,
  };
}

/** Register the host-facing workflow tool independently from command and lifecycle surfaces. */
function registerWorkflowTool(
  pi: ExtensionAPI,
  reviewSessions: ReviewSessionCoordinator,
  backgroundWorkflows: BackgroundWorkflowCoordinator,
  shortcuts: DynamaxShortcuts,
  dynamax: DynamaxHandle,
): void {
  // Pi 1.10 exposes live MCP readiness. Earlier hosts need the original up-front reach calculation.
  const pending = typeof pi.getPendingNamespaces === "function" ? () => pi.getPendingNamespaces() : undefined;
  const workflow = defineTool({
    name: WORKFLOW_TOOL_NAME,
    label: "Workflow",
    description:
      "ONLY call workflow when the user opted into multi-agent orchestration via the literal token `dynamax`, sticky `/workflow:dynamax on`, an explicit request to run or author a workflow, or a command/skill instruction. Runs either a registered named workflow or an inline one-off workflow script (fan-out → verify → synthesize), synchronously by default or explicitly in the background.",
    promptSnippet: "Run an existing named workflow or an inline one-off workflow script",
    // Like codemode itself, an orchestrating tool stays a top-level model action: from a codemode script a
    // run would lose its tool row, hit the script's output cap, and parallel runs would each get their own
    // concurrency cap. It also stays declared under `codemode.mode: "only"`, which hides direct tools.
    exposure: "model-only",
    // No `executionMode: "sequential"`: a message's workflow calls may run at once. They draw on one live turn
    // pool, which counts every running run's spend as its agents' turns end, and the process-wide agent cap
    // bounds their agents together, so serializing them would only slow the turn (and every other tool call in
    // the message with them).
    reachesTools: (input) => pending && !input.validateOnly ? [] : workflowToolReach(input),
    promptGuidelines: [
      "Use workflow only when the user opted into workflow orchestration via `dynamax`, sticky `/workflow:dynamax`, an explicit request to run/author a workflow, or a command/skill instruction.",
      `Before writing or editing an inline workflow script, read the workflow-authoring skill (${WORKFLOW_AUTHORING_SKILL_PATH}); it is the script API and pattern reference.`,
      "Every workflow tool call must provide exactly one of `name`, `script`, or `scriptPath`.",
      "Inline workflow scripts must use the injected `Type` global for schemas and must not contain imports or dynamic import().",
      "Set `profile: \"small\"`, `\"medium\"`, or `\"big\"` on every `api.agent()` call so the user's central model routes apply; use `model`/`thinkingLevel` only for an intentional override.",
      "When using `isolation: \"worktree\"`, `api.agent()` returns `{ result, patch, changed }`; use `.result` for the answer and `.patch` for the isolated diff.",
      "Host MCP tools reach subagents only in synchronous workflow tool runs, never in background runs.",
      "Set background: true only when the user explicitly wants the workflow to continue after this tool call, or the `<dynamax>` section allows it; the tool returns a durable run ID and completion is delivered later.",
      "Set autoResumeOnUsageLimit: true only for an explicitly backgrounded workflow when the user wants bounded automatic continuation after a recognized provider usage window.",
      "Set resumeEditedWorkflow: true only with resumeFromRunId when the user explicitly accepts reusing behaviorally identical calls after workflow source edits.",
      "Set resumeTrust: \"unchanged-workspace\" only with resumeFromRunId when the user explicitly accepts reusing earlier results the engine cannot verify, which replay only while the workspace is unchanged since that run ended.",
    ],
    parameters: Type.Object({
      name: Type.Optional(Type.String({ description: "Workflow name, e.g. code-review. Provide exactly one of name, script, or scriptPath." })),
      script: Type.Optional(Type.String({ description: "Inline workflow script. Provide exactly one of name, script, or scriptPath." })),
      scriptPath: Type.Optional(
        Type.String({
          description:
            "Path, relative to the working directory, of a file holding an inline workflow script. To iterate, edit in place the persisted .pi/.workflow-runs/<runId>.script.js a result names and rerun it here with resumeFromRunId, which accepts the edits as with resumeEditedWorkflow; editing any other copy in the repository, or a .pi/workflows script, changes repository state, so shared read-only agents rerun live. Provide exactly one of name, script, or scriptPath.",
        }),
      ),
      args: Type.Optional(
        Type.Unknown({
          description:
            "Arguments for the workflow: a string (e.g. target or focus) or any JSON value. The workflow reads the value as `api.input` and its text (JSON for non-strings) as `api.args`. Omitted with resumeFromRunId, the resumed run's kept args are reused.",
        }),
      ),
      concurrency: Type.Optional(
        Type.Number({
          description:
            "Agents this run executes at once; default the user's PI_WORKFLOW_CONCURRENCY, else min(8, max(2, CPU count)), clamped to 1-64. Leave unset unless the user asks or a provider rate-limits: a lower cap makes agents wait for a slot, and the result's Time line says when it throttled the run",
        }),
      ),
      parallelSubmissionLimit: Type.Optional(
        Type.Number({
          description:
            "How many parallel() thunks, and pipeline() item chains, each call keeps in flight at once (running or waiting for a concurrency slot); default twice the concurrency. Leave unset unless the user asks or a provider rate-limits: the concurrency cap already bounds running agents",
        }),
      ),
      maxAgents: Type.Optional(
        Type.Integer({
          description: `Maximum live model calls started across this run; replay hits are excluded; clamped to ${WORKFLOW_MAX_AGENTS_MIN}-${WORKFLOW_MAX_AGENTS_MAX}. Leave unset for a registered workflow unless the user asks for a cap: it sizes its own stages`,
        }),
      ),
      agentTimeoutMs: Type.Optional(
        Type.Integer({
          description: `Maximum live duration per agent in milliseconds; clamped to ${WORKFLOW_AGENT_TIMEOUT_MIN_MS}-${WORKFLOW_AGENT_TIMEOUT_MAX_MS}`,
        }),
      ),
      agentRetries: Type.Optional(
        Type.Integer({
          description: `Whole-agent restarts, after a jittered backoff, for a transient provider failure that pi's in-session turn retry (the user's pi retry settings, raised to ${SUBAGENT_TURN_RETRIES} retries for subagents unless retry is off) could not recover; clamped to ${WORKFLOW_AGENT_RETRIES_MIN}-${WORKFLOW_AGENT_RETRIES_MAX}`,
        }),
      ),
      autoResumeOnUsageLimit: Type.Optional(
        Type.Boolean({ description: "For a background run, opt into bounded automatic resume after a recognized provider usage limit" }),
      ),
      usageLimitMaxAttempts: Type.Optional(
        Type.Integer({
          minimum: WORKFLOW_USAGE_LIMIT_ATTEMPTS_MIN,
          maximum: WORKFLOW_USAGE_LIMIT_ATTEMPTS_MAX,
          description: "Maximum total run attempts in one automatic provider-limit resume chain",
        }),
      ),
      usageLimitMaxDelayMs: Type.Optional(
        Type.Integer({
          minimum: WORKFLOW_USAGE_LIMIT_DELAY_MIN_MS,
          maximum: WORKFLOW_USAGE_LIMIT_DELAY_MAX_MS,
          description: "Maximum delay accepted from a provider reset hint before automatic resume",
        }),
      ),
      perf: Type.Optional(
        Type.Boolean({
          description:
            "Add the engine's internal timing aggregates to the result. Leave unset unless the user asks to profile the engine: every result's Health block already has a Time line with wall time, queue wait and the slowest agents",
        }),
      ),
      resumeFromRunId: Type.Optional(Type.String({ minLength: 1, description: "Workflow run id to resume from by replaying matching completed agent results" })),
      resumeEditedWorkflow: Type.Optional(
        Type.Boolean({ description: "With resumeFromRunId, ignore only workflow-source fingerprint changes while retaining all other replay checks" }),
      ),
      resumeTrust: Type.Optional(
        Type.Literal("unchanged-workspace", {
          description:
            "With resumeFromRunId, also replay that run's unverified results (shared agents with no resume policy) when the Git-visible workspace is unchanged since it ended; otherwise they run live and the Health block says why",
        }),
      ),
      background: Type.Optional(Type.Boolean({ description: "Return a durable run ID immediately and deliver completion to this conversation later" })),
      validateOnly: Type.Optional(
        Type.Boolean({
          description:
            "Check the workflow without running it: compile and lint a script or scriptPath, or read a registered name's meta. Returns the meta and phases, the agent() call sites, lint errors and warnings with their lines, the Workflow capacity line, and the installed tools each toolHints category matches. Starts no run, agent or record and spends no budget; every other option is ignored",
        }),
      ),
      inputFromRun: Type.Optional(
        Type.Union([Type.String({ minLength: 1 }), Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })], {
          description:
            "Run ID, or a list of them, of completed workflow runs whose results this conversation received: the script reads each run's result as its record keeps it, uncut but with keys such as `message`, `prompt` and `env` reading \"[redacted]\", as `api.fromRuns[runId]`. Use it to hand one phase's result to the next instead of copying it into args or the script",
        }),
      ),
      wakeGroup: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 64,
          description:
            "With background: true, a short label (letters, digits, . _ : -) shared by background runs whose results you want together: each member's completion arrives silently until the last of them settles, whose delivery carries every member's result and, when they wake you, wakes you once",
        }),
      ),
    }),
    renderCall(args, theme) {
      return renderWorkflowToolCall(args, theme);
    },
    renderResult(result, options, theme, context) {
      return renderWorkflowToolResult(result, options, theme, context.args, workflowResultHints(shortcuts));
    },
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const request = normalizeWorkflowToolRequest(params);
      if (request.kind === "error") return invalidWorkflowInvocationResult();
      // A preflight runs nothing, so no run option, budget check or run mode applies to it.
      if (params.validateOnly === true) return await validateWorkflowToolRequest(pi, ctx, request);
      const resumeFromRunId = params.resumeFromRunId?.trim();
      if (params.resumeFromRunId !== undefined && resumeFromRunId === "") {
        return workflowToolError("resumeFromRunId must be non-empty.", { error: "invalid_resume_from_run_id" });
      }
      if (params.resumeEditedWorkflow && !resumeFromRunId) {
        return workflowToolError("resumeEditedWorkflow requires resumeFromRunId.", { error: "invalid_edited_workflow_resume" });
      }
      if (params.resumeTrust !== undefined && !resumeFromRunId) {
        return workflowToolError("resumeTrust requires resumeFromRunId.", { error: "invalid_resume_trust" });
      }
      if (params.wakeGroup !== undefined && !params.background) {
        return workflowToolError("wakeGroup requires background: true.", { error: "invalid_wake_group" });
      }
      if (params.wakeGroup !== undefined && !isWakeGroup(params.wakeGroup)) {
        return workflowToolError(
          "wakeGroup must be a short label: a letter or digit, then up to 63 letters, digits, '.', '_', ':' or '-'.",
          { error: "invalid_wake_group" },
        );
      }
      if (params.background) {
        const unavailable = backgroundUnavailableResult(ctx.mode);
        if (unavailable) return unavailable;
      }
      const turnBudget = dynamax.turnBudget(ctx);
      const budget = resolveTurnBudget(turnBudget, { min: WORKFLOW_BUDGET_MIN, max: WORKFLOW_BUDGET_MAX });
      if (budget.kind === "spent") return turnBudgetSpentResult(budget.total, budget.running);
      let sessionRunIds: ReadonlySet<string> | undefined;
      const sessionRuns = () => (sessionRunIds ??= sessionWorkflowRunIds(ctx.sessionManager.getEntries()));
      if (resumeFromRunId !== undefined) {
        // Before anything is read from the run: its record, script and journal may have come with the repository.
        const check = await checkWorkflowRunResume(
          resumeFromRunId,
          sessionRuns,
          new ProjectWorkflowRunStore(ctx.cwd),
          runLiveCheck(pi, backgroundWorkflows),
        );
        if (check.kind === "refused") {
          // Never under runId: the session's run list reads that key, and the id the host passed may name a planted record.
          return workflowToolError(check.message, {
            error: check.error,
            resumeFromRunId,
            ...(check.resumedAs === undefined ? {} : { resumedAs: check.resumedAs }),
          });
        }
      }
      let fromRuns: readonly WorkflowRunInput[] | undefined;
      if (params.inputFromRun !== undefined) {
        // Only runs this session received a result for: a run id read from elsewhere may name a planted record.
        const inputs = await resolveWorkflowRunInputs(params.inputFromRun, sessionRuns(), new ProjectWorkflowRunStore(ctx.cwd));
        if (inputs.kind === "error") return workflowToolError(inputs.message, { error: "invalid_input_from_run", runIds: inputs.runIds });
        fromRuns = inputs.runs;
      }
      // Omitted args match a slash command without arguments, except that a resume reuses the args its run sealed;
      // any other value, null included, is kept verbatim.
      let resultArgs: unknown = params.args === undefined ? "" : params.args;
      let argsReusedFromRunId: string | undefined;
      if (params.args === undefined && resumeFromRunId !== undefined) {
        const kept = await loadResumeArgs(ctx.cwd, resumeFromRunId);
        if (kept.kind === "unverified") {
          return workflowToolError(
            `Cannot reuse run ${resumeFromRunId}'s args: ${kept.reason}. Pass its args again to resume it.`,
            // Never under runId: the session's run list reads that key, and the id the host passed may name a planted record.
            { error: "unverified_resume_args", resumeFromRunId, reason: kept.reason },
          );
        }
        if (kept.kind === "sealed") {
          resultArgs = kept.input;
          argsReusedFromRunId = resumeFromRunId;
        }
      }

      const runOptions = resolveWorkflowRunOptions({
        concurrency: params.concurrency,
        parallelSubmissionLimit: params.parallelSubmissionLimit,
        maxAgents: params.maxAgents,
        agentTimeoutMs: params.agentTimeoutMs,
        agentRetries: params.agentRetries,
        autoResumeOnUsageLimit: params.autoResumeOnUsageLimit,
        usageLimitMaxAttempts: params.usageLimitMaxAttempts,
        usageLimitMaxDelayMs: params.usageLimitMaxDelayMs,
        budget: budget.budget,
        // The run draws on the turn pool live, beside every other run of the turn, sync or background.
        turnPool: turnBudget,
        perf: params.perf,
        resumeFromRunId,
        fromRuns,
        // Rerunning an edited script file is the point of scriptPath; each call's own replay identity still guards reuse.
        resumeEditedWorkflow: params.resumeEditedWorkflow === true || request.kind === "script-path",
        resumeTrust: params.resumeTrust,
        signal,
      });
      const perfRecorder = await createInvocationPerf(runOptions);
      let mod: LoadedWorkflow;
      let resultName: string;

      if (request.kind === "named") {
        const workflows = await discoverForSession(ctx, { perf: perfRecorder });
        const named = workflows.get(request.name);
        if (!named) return unknownWorkflowResult(request.name, workflows);
        mod = named;
        resultName = request.name;
      } else {
        const compiled = await compileInlineToolWorkflow(ctx.cwd, request, (inline, source) => inline.compileInlineWorkflow(source));
        if ("isError" in compiled) return compiled;
        mod = compiled;
        resultName = mod.meta.name;
      }

      if (params.background) {
        const orchestrating = dynamax.isActive(ctx);
        return await startBackgroundWorkflowTool({
          coordinator: backgroundWorkflows,
          ctx,
          name: resultName,
          options: runOptions,
          // Under Dynamax the agent is orchestrating, so its completion starts a turn to act on the result,
          // and that turn continues this request on the same turn pool.
          wakeOnComplete: orchestrating,
          delivery: {
            wakeGroup: params.wakeGroup,
            dynamaxContinuation: orchestrating,
          },
          argsReusedFromRunId,
          async execute(backgroundCtx, backgroundOptions, remember) {
            const envelope = await executeResolvedWorkflow(
              pi,
              backgroundCtx,
              resultName,
              mod,
              resultArgs,
              backgroundOptions,
              { perfRecorder, onSettled: remember },
            );
            reviewSessions.remember(ctx, envelope, backgroundOptions);
          },
        });
      }
      // Marks the tool row as running (rendered `● running <name>`) until the envelope replaces it.
      onUpdate?.({ content: [{ type: "text", text: `Running workflow ${resultName}.` }], details: { state: "running", name: resultName } });
      // Only this synchronous path may bridge host MCP tools: executeTool ends with the tool call.
      const hostTools = createHostToolBridge(() => pi.getAllTools(), ctx, pending);
      // Keep the latest usage: a failed run still reports what its agents spent instead of dropping it with the error.
      let spent: WorkflowUsageSnapshot | undefined;
      // A failed run still names its run, script and journal, so the host can fix the script and resume.
      let run: WorkflowRunMetadata | undefined;
      const onRunMetadata = (metadata: WorkflowRunMetadata) => {
        run = metadata;
        return runOptions.onRunMetadata?.(metadata);
      };
      // A failed run still reports its Health block and the call that resumes it.
      let report: WorkflowRunReport = {};
      let envelope: WorkflowResultEnvelope;
      try {
        const settled = await executeResolvedWorkflow(
          pi,
          ctx,
          resultName,
          mod,
          resultArgs,
          { ...runOptions, hostTools, onRunMetadata },
          {
            perfRecorder,
            onToolUsage: (snapshot) => { spent = snapshot; },
            onSettled: (settledReport) => { report = settledReport; },
          },
        );
        envelope = argsReusedFromRunId === undefined ? settled : { ...settled, argsReusedFromRunId };
      } catch (error) {
        const message = unknownErrorMessage(error);
        const text = formatWorkflowFailureForContext({
          name: resultName,
          message,
          ...report,
          run: run && { runId: run.runId, resumedFromRunId: run.resumedFromRunId, argsReusedFromRunId, scriptPersisted: run.scriptPath !== undefined },
        });
        // The run id keeps a failed run in the session's own list of runs, so the compaction ledger still names
        // the run a resume needs.
        const failedRun = run === undefined
          ? {}
          : { runId: run.runId, ...(run.resumedFromRunId === undefined ? {} : { resumedFromRunId: run.resumedFromRunId }) };
        return {
          ...workflowToolError(text, { error: WORKFLOW_FAILED_ERROR, name: resultName, message, ...failedRun }),
          usage: workflowUsageForPi(spent),
        };
      }
      reviewSessions.remember(ctx, envelope, runOptions);
      return {
        content: [{ type: "text", text: formatWorkflowResultForContext(envelope) }],
        details: envelope,
        // pi counts tool-result usage toward the session cost; subagent spend was invisible there before.
        usage: workflowUsageForPi(envelope.usage),
      };
    },
  });

  // Reserve the source before reading history. Parallel calls can otherwise both pass the check before
  // either writes a successor. Once the tool returns, the run record handles subsequent resumes.
  const pendingResumes = new Set<string>();
  pi.registerTool({
    ...workflow,
    async execute(...args) {
      const [, params, , , ctx] = args;
      if (!isRecord(params) || params.validateOnly || typeof params.resumeFromRunId !== "string") return workflow.execute(...args);
      const source = params.resumeFromRunId.trim();
      const key = JSON.stringify([ctx.cwd, source]);
      if (pendingResumes.has(key)) {
        // Completed runs can be reused to try several variants of a script.
        const record = await new ProjectWorkflowRunStore(ctx.cwd).load(source).catch(() => undefined);
        if (record?.state === "completed") return workflow.execute(...args);
        return workflowToolError(`A resume of run ${source} is already in progress. Check workflow_runs for its status.`, {
          error: "run_already_resumed", resumeFromRunId: source,
        });
      }
      pendingResumes.add(key);
      try {
        return await workflow.execute(...args);
      } finally {
        pendingResumes.delete(key);
      }
    },
  });

  // Every workflow result, refusals included, and every workflow_runs result ends with what the user's turn pool
  // has left right now, running runs' spend so far included, so the host sizes its next run from the pool rather
  // than from the run budgets it saw.
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== WORKFLOW_TOOL_NAME && event.toolName !== WORKFLOW_RUNS_TOOL_NAME) return undefined;
    const pool = dynamax.turnBudget(ctx);
    if (pool === undefined) return undefined;
    return { content: [...event.content, { type: "text", text: formatTurnBudgetLine(pool) }] };
  });
}

/**
 * Register the host's run control tool. It only reads run state, except `stop`, which reaches the background
 * coordinator under the same rule as `/workflow:runs stop` for an active run.
 */
function registerWorkflowRunsTool(pi: ExtensionAPI, backgroundWorkflows: BackgroundWorkflowCoordinator): void {
  pi.registerTool({
    name: WORKFLOW_RUNS_TOOL_NAME,
    label: "Workflow runs",
    description:
      "List, check, wait on, or stop workflow runs. `list`: this session's active runs and the project's recent runs. `status`: one run's digest (a live run's health so far, phase, running agents and recent log; a finished run's outcome, health, result (for runs this session started or received) and resume call). `wait`: block until the run settles, or with until: \"phase\" until its phase changes, for at most waitMs, then return its digest. `stop`: stop a background run this session started.",
    promptSnippet: "List, check, wait on, or stop workflow runs",
    // Like the workflow tool, a top-level model action: a wait inside a codemode script would hold one of pi's
    // two script slots for its whole duration.
    exposure: "model-only",
    // It reads run state and never calls another tool, so pi's MCP extension has no server to wait for.
    reachesTools: () => [],
    promptGuidelines: [
      "Use workflow_runs to check (`status`) or block on (`wait`) a workflow run, background runs included, instead of reading its .pi/.workflow-runs files; `list` finds run IDs.",
      "Call workflow_runs `stop` only when the user asks or a run is clearly mis-scoped; it stops only background runs this session started.",
    ],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("status"), Type.Literal("wait"), Type.Literal("stop")], {
        description: "list, status, wait or stop",
      }),
      runId: Type.Optional(
        Type.String({ minLength: 1, description: "The run ID a workflow result, background receipt or list names; required except for list" }),
      ),
      waitMs: Type.Optional(
        Type.Integer({
          minimum: 0,
          maximum: WORKFLOW_RUNS_WAIT_MAX_MS,
          description: `For wait: the longest to block, in milliseconds (default ${WORKFLOW_RUNS_WAIT_DEFAULT_MS})`,
        }),
      ),
      until: Type.Optional(
        Type.Union([Type.Literal("settled"), Type.Literal("phase")], {
          description: "For wait: return when the run settles (default) or as soon as its current phase changes",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      return await executeWorkflowRunsTool(params, signal, ctx, {
        live: inspectionsFor(pi),
        isLive: runLiveCheck(pi, backgroundWorkflows),
        stop: (stopCtx, runId) => backgroundWorkflows.stop(stopCtx, runId),
        observe: (observeCtx, runId) => backgroundWorkflows.resultObserved(observeCtx, runId),
      });
    },
  });
}
