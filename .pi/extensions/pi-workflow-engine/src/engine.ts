import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { bindParallel, bindPipeline, Semaphore, type PipelineOptions } from "./concurrency.ts";
import { WorkflowAgentLimiter, WorkflowRunawayLoopError } from "./agent-limits.ts";
import { agentAuthoringWarnings } from "./authoring-warnings.ts";
import { defaultAgentRetryScheduler, type AgentRetryScheduler } from "./agent-retry.ts";
import { resolveWorkflowModelProfiles, type ResolvedWorkflowModelProfiles } from "./model-profiles.ts";
import { abortReason, isFatalWorkflowError, isWorkflowPauseError, linkAbortSignal, throwIfAborted, untilAborted } from "./cancellation.ts";
import { createBudget, createChildBudget } from "./budget.ts";
import { runAgent, type AgentExecutionOptions, type CreateAgentSession, type RunContext } from "./agent-runner.ts";
import { runClassifier } from "./classify.ts";
import { ProgressTracker } from "./progress.ts";
import { RUN_ID_LOG_PREFIX, RunDiagnostics, scriptName } from "./run-diagnostics.ts";
import { withScriptFrames, workflowErrorLocation } from "./script-error-location.ts";
import { createPerfRecorder, formatPerfSummary, type PerfSink } from "./perf.ts";
import { createChildUsageSink, createWorkflowUsageRecorder, type WorkflowUsageSink } from "./usage.ts";
import { globalConcurrencyCap, processAgentSlots } from "./global-concurrency.ts";
import { runScript, scriptSignal, type ScriptOwner } from "./script-rejections.ts";
import { WorkflowCallScope, type SubWorkflowCall } from "./workflow-call-scope.ts";
import {
  resolveWorkflowRunOptions,
  type ResolvedWorkflowRunOptions,
} from "./options.ts";
import type {
  AgentOptions,
  IsolatedAgentResult,
  LoadedWorkflow,
  SubWorkflowOptions,
  WorkflowApi,
  WorkflowMeta,
  WorkflowProgressEvent,
  WorkflowRef,
  WorkflowRunInput,
  WorkflowRunOptions,
} from "./types.ts";
import { showWorkflowInspector } from "./ui/workflow-inspector.ts";
import { createWorkflowJournal, createWorkflowRunId, pruneWorkflowJournals, workflowJournalPath } from "./journal.ts";
import { WorktreeRegistry } from "./worktree.ts";
import { runFinalizers } from "./finalizers.ts";
import { workflowArgsText, workflowInputPresent } from "./workflow-input.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import {
  captureWorkflowResumeContext,
  type AgentResumeBaseContext,
} from "./resume-context.ts";
import {
  DurableWorkflowRun,
  persistWorkflowRunScript,
  ProjectWorkflowRunStore,
  workflowRunRecordPath,
  type WorkflowRunStore,
} from "./workflow-run-store.ts";
import { createWorkflowRunRecord } from "./workflow-run-record.ts";
import { persistWorkflowRunArgs } from "./workflow-run-args.ts";
import { workflowRunRelaunchBlocker } from "./workflow-run-history.ts";
import { sealWorkflowRunScript } from "./workflow-run-seal.ts";
import {
  createProviderUsageLimitPauseRecord,
  UsageLimitBreaker,
  WorkflowProviderUsageLimitError,
} from "./provider-usage-limit.ts";
import { processProviderCooldowns, type ProviderCooldowns } from "./provider-cooldown.ts";
import { captureWorkspaceFingerprint, describeResumeTrust, resolveResumeTrust } from "./resume-trust.ts";

/** The workflow-facing slice of the progress tracker (satisfied by `ProgressTracker`). */
export interface WorkflowProgress {
  phase(title: string): void;
  log(message: string): void;
  event(event: WorkflowProgressEvent): void;
}

/** Engine state shared by the workflow and its individual agent calls. */
export type WorkflowRunContext = RunContext;

/** Per-context knobs threaded through `runWorkflowWithContext` (and re-derived for each sub-workflow). */
export interface WorkflowContextOptions {
  /** Controller whose `.signal` equals `rc.signal`; aborts in-flight `parallel` siblings on failure. */
  abortController: AbortController;
  /** Eager-submission cap for `parallel`, and the item chains `pipeline` keeps in flight. */
  submissionLimit: number;
  /** Resolve a sub-workflow reference for `api.workflow()`. Omit to disable composition. */
  resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>;
  /** Nesting depth. Sub-workflows run at depth >= 1, where `api.workflow()` rejects. */
  depth?: number;
  /** Prefix applied to phase titles so sub-workflow phases nest as "<name> ▸ <title>". */
  progressPrefix?: string;
  /** Namespace applied to child structured progress keys/lanes/logs. */
  progressNamespace?: string;
  /** Completed runs' results the top-level script reads as `api.fromRuns`; a sub-workflow gets none. */
  fromRuns?: readonly WorkflowRunInput[];
  /** The `api.workflow()` call a sub-workflow runs for, which its own call scope attaches to. */
  subWorkflow?: SubWorkflowCall;
}

type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

export interface WorkflowEngineDependencies {
  readonly worktrees?: WorktreeRegistry;
  readonly retryScheduler?: AgentRetryScheduler;
  readonly modelProfiles?: ResolvedWorkflowModelProfiles;
  /** Injected test sessions; see {@link RunContext}. Production sessions come from the host's model registry. */
  readonly createSession?: CreateAgentSession;
  /** Provider cooldowns to share; production runs share the process's. */
  readonly providerCooldowns?: ProviderCooldowns;
}

/**
 * Run a workflow module: build the per-run primitives (binding agent/parallel/pipeline
 * to a shared semaphore + progress tracker), invoke the workflow, return its result.
 * `input` is a slash command's argument string or a tool call's JSON value.
 */
export async function runWorkflow(
  ctx: ExtensionContext,
  mod: LoadedWorkflow,
  input: unknown,
  options: WorkflowRunOptions = {},
  dependencies: WorkflowEngineDependencies = {},
): Promise<unknown> {
  return await runResolvedWorkflow(ctx, mod, input, resolveWorkflowRunOptions(options), dependencies);
}

/** Execute an options-normalized workflow without re-reading environment defaults. */
export async function runResolvedWorkflow(
  ctx: ExtensionContext,
  mod: LoadedWorkflow,
  input: unknown,
  resolvedOptions: ResolvedWorkflowRunOptions,
  dependencies: WorkflowEngineDependencies = {},
): Promise<unknown> {
  const runId = resolvedOptions.runId ?? createWorkflowRunId();
  let durableProgress: DurableWorkflowRun | undefined;
  const progress = new ProgressTracker(ctx, mod.meta.name, runId, (snapshot) => durableProgress?.updateProgress(snapshot), {
    plannedPhases: mod.meta.phases?.map((phase) => phase.title),
    display: resolvedOptions.background ? "background" : "live",
  });
  const perf = resolvedOptions.perfRecorder ?? createPerfRecorder(resolvedOptions.perf);
  const usage = createWorkflowUsageRecorder((snapshot) => progress.updateUsage(snapshot));
  const turnPool = resolvedOptions.turnPool;
  const budget = createBudget(resolvedOptions.budget, usage, turnPool);
  const journalPath = workflowJournalPath(ctx.cwd, runId);
  const resumePath = resolvedOptions.resumeFromRunId ? workflowJournalPath(ctx.cwd, resolvedOptions.resumeFromRunId) : undefined;
  const runStore = new ProjectWorkflowRunStore(ctx.cwd);
  const semaphore = new Semaphore(resolvedOptions.concurrency);
  const diagnostics = new RunDiagnostics({ semaphore, resuming: resumePath !== undefined, budget });
  const script = await sealRunScript(ctx.cwd, runId, mod, input, diagnostics);
  const chainedFrom = resolvedOptions.fromRuns?.map((run) => run.runId) ?? [];
  let persistenceFailureReported = false;
  const initialRecord = createWorkflowRunRecord({
    runId,
    workflow: mod,
    options: resolvedOptions,
    progress: progress.snapshot(),
    argumentsPresent: workflowInputPresent(input),
    scriptPersisted: script.path !== undefined,
    scriptSeal: script.seal,
    argsDigest: script.argsDigest,
    chainedFrom,
  });
  const durableRun = new DurableWorkflowRun(
    runStore,
    initialRecord,
    (error) => {
      diagnostics.warn("record_write_failed");
      if (persistenceFailureReported) return;
      persistenceFailureReported = true;
      process.stderr.write(`[${mod.meta.name}] run persistence failed: ${unknownErrorMessage(error)}\n`);
    },
  );
  durableProgress = durableRun;
  const progressSource = {
    snapshot: () => progress.snapshot(),
    state: () => durableRun.state,
    skipAgent: (agentId: number) => progress.skipAgent(agentId),
    diagnostics: () => diagnostics.snapshot(),
  };
  const worktrees = dependencies.worktrees ?? new WorktreeRegistry(ctx.cwd);
  const runAbortController = new AbortController();
  const unlinkContextAbortSignal = linkAbortSignal(ctx.signal, runAbortController);
  const unlinkOptionAbortSignal = linkAbortSignal(resolvedOptions.signal, runAbortController);
  // From here agents may spend, so the turn pool counts this run's live spend beside every other run's until the
  // run settles its share below, once, whatever its outcome. The workflow returns only after the calls it left
  // running were aborted and drained, so the share settles with the spend the run's record keeps.
  const poolShare = turnPool?.attach(() => usage.liveOutput());
  const workflowOutcome = await captureOutcome(async () => {
    await notifyLifecycleObserver(progress, "progress source callback", () => resolvedOptions.onProgressSource?.(progressSource));
    if (resolvedOptions.inspect && ctx.hasUI && ctx.mode === "tui") {
      void showWorkflowInspector(ctx.ui, progressSource.snapshot, () => ({ state: progressSource.state(), chainedFrom }), progressSource)
        .catch((error: unknown) => {
          try {
            progress.log(`inspector failed: ${unknownErrorMessage(error)}`);
          } catch {
            // Inspector reporting is detached and must never become another rejection.
          }
        });
    }

    const journal = await createWorkflowJournal({ resumePath, writePath: journalPath });
    durableRun.transition({ state: "running", progress: progress.snapshot() });
    await durableRun.flush().catch(() => undefined);
    await notifyLifecycleObserver(progress, "run metadata callback", () =>
      resolvedOptions.onRunMetadata?.({
        runId,
        resumedFromRunId: resolvedOptions.resumeFromRunId,
        journalPath,
        recordPath: workflowRunRecordPath(ctx.cwd, runId),
        ...(script.path === undefined ? {} : { scriptPath: script.path }),
        ...(script.argsDigest === undefined || script.seal === undefined ? {} : { argsSealed: true }),
        ...(chainedFrom.length === 0 ? {} : { chainedFrom }),
      }),
    );
    progress.log(resolvedOptions.resumeFromRunId ? `${RUN_ID_LOG_PREFIX}${runId} (resuming from ${resolvedOptions.resumeFromRunId})` : `${RUN_ID_LOG_PREFIX}${runId}`);
    const trustedWorkspaceFingerprint = await resolveRunResumeTrust({
      cwd: ctx.cwd,
      options: resolvedOptions,
      runStore,
      diagnostics,
      progress,
      signal: runAbortController.signal,
    });
    const modelProfiles = dependencies.modelProfiles ?? resolveWorkflowModelProfiles({
      cwd: ctx.cwd,
      modelRegistry: ctx.modelRegistry,
      hostModel: ctx.model,
    });
    const rc: WorkflowRunContext = {
      cwd: ctx.cwd,
      runId,
      hostModel: ctx.model,
      modelRegistry: ctx.modelRegistry,
      createSession: dependencies.createSession,
      semaphore,
      globalSlots: { slots: processAgentSlots, capacity: globalConcurrencyCap(resolvedOptions.concurrency) },
      agentLimiter: new WorkflowAgentLimiter(resolvedOptions.maxAgents),
      agentTimeoutMs: resolvedOptions.agentTimeoutMs,
      agentRetries: resolvedOptions.agentRetries,
      // A background run pauses on a usage window and can resume itself; a synchronous one stops admitting agents
      // and reports it, since a resume in the background would lose the host's MCP tools.
      usageLimit: resolvedOptions.background === undefined ? { kind: "breaker", breaker: new UsageLimitBreaker() } : { kind: "pause" },
      providerCooldowns: dependencies.providerCooldowns ?? processProviderCooldowns,
      resumeEditedWorkflow: resolvedOptions.resumeEditedWorkflow,
      resuming: resumePath !== undefined,
      trustedWorkspaceFingerprint,
      retryScheduler: dependencies.retryScheduler ?? defaultAgentRetryScheduler,
      modelProfiles,
      progress,
      signal: runAbortController.signal,
      perf,
      usage,
      budget,
      journal,
      worktrees,
      diagnostics,
      stopRun: (reason) => runAbortController.abort(reason),
      runSignal: runAbortController.signal,
      hostTools: resolvedOptions.hostTools,
      classifierRoutes: new Map(),
    };

    // perf.total_ms wraps the whole tree: sub-workflows run inside this span via api.workflow().
    return perf.time("workflow.total_ms", () =>
      runWorkflowWithContext(rc, progress, mod, input, {
        abortController: runAbortController,
        submissionLimit: resolvedOptions.parallelSubmissionLimit ?? resolvedOptions.concurrency * 2,
        resolveWorkflow: resolvedOptions.resolveWorkflow,
        depth: 0,
        progressPrefix: "",
        fromRuns: resolvedOptions.fromRuns,
      }),
    );
  });
  poolShare?.settle();

  const workspaceFingerprintAtEnd = await captureEndOfRunFingerprint(ctx.cwd, diagnostics);
  // A turn of the event loop, so Node has reported what rejected as the script returned (a last `forEach(async ...)`).
  await new Promise((resolve) => setImmediate(resolve));
  diagnostics.closeScript();
  const finalizationOutcome = await captureOutcome(() =>
    finalizeWorkflowRun({
      cwd: ctx.cwd,
      options: resolvedOptions,
      perf,
      usage,
      progress,
      diagnostics,
      runStore,
      worktrees,
      unlinkSignals: [unlinkContextAbortSignal, unlinkOptionAbortSignal],
    }),
  );

  let outcome: Outcome<unknown> = workflowOutcome;
  if (!finalizationOutcome.ok) {
    outcome = workflowOutcome.ok
      ? finalizationOutcome
      : { ok: false, error: combinedWorkflowError(workflowOutcome.error, finalizationOutcome.error) };
  }
  const pauseError = outcome.ok ? undefined : backgroundPauseError(outcome.error, ctx.signal, resolvedOptions.signal);
  // The record keeps the counts and codes; transcript-only detail is dropped as it is persisted.
  const health = diagnostics.snapshot();
  if (outcome.ok) {
    durableRun.transition({
      state: "completed",
      progress: progress.snapshot(),
      usage: usage.snapshot(),
      result: outcome.value,
      health,
      workspaceFingerprintAtEnd,
    });
  } else if (pauseError instanceof WorkflowProviderUsageLimitError) {
    durableRun.transition({
      state: "paused",
      progress: progress.snapshot(),
      ...createProviderUsageLimitPauseRecord(pauseError, resolvedOptions, workflowRunRelaunchBlocker(initialRecord)),
      health,
      workspaceFingerprintAtEnd,
    });
  } else if (pauseError) {
    durableRun.transition({
      state: "paused",
      progress: progress.snapshot(),
      message: unknownErrorMessage(pauseError),
      health,
      workspaceFingerprintAtEnd,
    });
  } else {
    durableRun.transition({
      state: ctx.signal?.aborted || resolvedOptions.signal?.aborted ? "stopped" : "failed",
      progress: progress.snapshot(),
      usage: usage.snapshot(),
      error: outcome.error,
      health,
      workspaceFingerprintAtEnd,
    });
  }
  await durableRun.flush().catch(() => undefined);

  if (outcome.ok) return outcome.value;
  throw outcome.error;
}

/**
 * Seal every run whose source is verifiable for this install, so a repository cannot ship a run record whose
 * relaunch runs its own code or steers prompts with its own args, or whose journal a `workflow` tool resume from
 * another session replays. An inline run's script and any run's args are also written beside its record; a saved
 * script resolves again by name, and the seal pins the content that ran. A failed write or seal only costs the run
 * its relaunch from `/workflow:runs`, a resume its args, and a resume outside this session the run itself.
 */
async function sealRunScript(
  cwd: string,
  runId: string,
  mod: LoadedWorkflow,
  input: unknown,
  diagnostics: RunDiagnostics,
): Promise<{ readonly path?: string; readonly seal?: string; readonly argsDigest?: string }> {
  const { source } = mod;
  // Nothing relaunches or resumes a workflow whose source is unverifiable, so it keeps nothing to seal.
  if (source.kind === "unverifiable") return {};
  let path: string | undefined;
  if (mod.inlineScript !== undefined && source.kind === "fingerprint") {
    try {
      path = await persistWorkflowRunScript(cwd, runId, mod.inlineScript);
    } catch (error) {
      process.stderr.write(`[${mod.meta.name}] script persistence failed: ${unknownErrorMessage(error)}\n`);
      diagnostics.warn("script_persist_failed");
      return {};
    }
  }
  let argsDigest: string | undefined;
  if (workflowInputPresent(input)) {
    try {
      argsDigest = await persistWorkflowRunArgs(cwd, runId, input);
    } catch (error) {
      process.stderr.write(`[${mod.meta.name}] args persistence failed: ${unknownErrorMessage(error)}\n`);
      diagnostics.warn("args_persist_failed");
    }
  }
  // An inline run that kept neither its script nor its args has nothing a seal could cover.
  if (source.kind === "fingerprint" && path === undefined && argsDigest === undefined) return {};
  try {
    return { path, argsDigest, seal: await sealWorkflowRunScript({ runId, sourceFingerprint: source.fingerprint, argsDigest }) };
  } catch (error) {
    process.stderr.write(`[${mod.meta.name}] run seal failed, so only this session can resume this run and /workflow:runs will not relaunch it: ${unknownErrorMessage(error)}\n`);
    diagnostics.warn("seal_failed");
    return { path, argsDigest };
  }
}

/**
 * Unverified entries replay only against the workspace this run ended with, so the record keeps its hash once
 * agents are done, before the finalizers report the Health block. When it cannot be taken, no resume can trust
 * those entries, so the Health block stops offering resumeTrust for them and says why.
 */
async function captureEndOfRunFingerprint(cwd: string, diagnostics: RunDiagnostics): Promise<string | undefined> {
  if (!diagnostics.hasUnverifiedCalls()) return undefined;
  const capture = await captureWorkspaceFingerprint(cwd).catch((error: unknown) => ({
    kind: "unverifiable" as const,
    reason: unknownErrorMessage(error),
  }));
  if (capture.kind === "verified") return capture.fingerprint;
  diagnostics.recordUntrustableCalls(capture.reason);
  return undefined;
}

/**
 * Keep the prior fingerprint only if the user enabled trust and the workspace still matches.
 * A later live agent can change it, so unverified journal hits must match it again.
 */
async function resolveRunResumeTrust(input: {
  readonly cwd: string;
  readonly options: ResolvedWorkflowRunOptions;
  readonly runStore: WorkflowRunStore;
  readonly diagnostics: RunDiagnostics;
  readonly progress: ProgressTracker;
  readonly signal: AbortSignal;
}): Promise<string | undefined> {
  const { resumeFromRunId, resumeTrust } = input.options;
  if (resumeTrust === undefined || resumeFromRunId === undefined) return undefined;
  const prior = await input.runStore.load(resumeFromRunId).catch(() => undefined);
  const trust = await resolveResumeTrust(input.cwd, prior?.workspaceFingerprintAtEnd, input.signal);
  input.diagnostics.recordResumeTrust(trust.outcome);
  input.progress.log(`resume trust ${describeResumeTrust(trust.outcome)}${trust.detail === undefined ? "" : ` (${trust.detail})`}`);
  return trust.outcome === "applied" ? prior?.workspaceFingerprintAtEnd : undefined;
}

function backgroundPauseError(error: unknown, ...signals: Array<AbortSignal | undefined>): unknown {
  if (isWorkflowPauseError(error)) return error;
  for (const signal of signals) {
    if (!signal?.aborted) continue;
    const reason = abortReason(signal);
    if (isWorkflowPauseError(reason)) return reason;
  }
  return undefined;
}

async function captureOutcome<T>(operation: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    return { ok: false, error };
  }
}

interface WorkflowFinalizationInput {
  readonly cwd: string;
  readonly options: ResolvedWorkflowRunOptions;
  readonly perf: PerfSink;
  readonly usage: WorkflowUsageSink;
  readonly progress: ProgressTracker;
  readonly diagnostics: RunDiagnostics;
  readonly runStore: WorkflowRunStore;
  readonly worktrees: WorktreeRegistry;
  readonly unlinkSignals: readonly (() => void)[];
}

async function finalizeWorkflowRun(input: WorkflowFinalizationInput): Promise<void> {
  await runFinalizers(
    [
      {
        name: "usage snapshot callback",
        criticality: "best-effort",
        run: () => input.options.onUsageSnapshot?.(input.usage.snapshot()),
      },
      {
        name: "performance snapshot callback",
        criticality: "best-effort",
        run: async () => {
          if (!input.options.perf) return;
          const snapshot = input.perf.snapshot();
          await input.options.onPerfSnapshot?.(snapshot);
          input.progress.log(formatPerfSummary(snapshot.aggregates));
        },
      },
      ...input.unlinkSignals.map((run, index) => ({
        name: `abort signal unlink ${index + 1}`,
        criticality: "required" as const,
        run,
      })),
      {
        name: "worktree cleanup",
        criticality: "required",
        run: () => input.worktrees.removeAll(),
      },
      { name: "journal pruning", criticality: "best-effort", run: () => pruneWorkflowJournals(input.cwd) },
      { name: "run record pruning", criticality: "best-effort", run: () => input.runStore.prune() },
      { name: "progress completion", criticality: "best-effort", run: () => input.progress.done() },
      {
        name: "progress snapshot callback",
        criticality: "best-effort",
        run: () => input.options.onProgressSnapshot?.(input.progress.snapshot()),
      },
      {
        name: "diagnostics snapshot callback",
        criticality: "best-effort",
        run: () => input.options.onDiagnosticsSnapshot?.(input.diagnostics.snapshot()),
      },
      {
        name: "progress source clear",
        criticality: "best-effort",
        run: () => input.options.onProgressSource?.(undefined),
      },
    ],
    {
      onBestEffortFailure: (failure) => input.progress.log(`${failure.name} failed: ${unknownErrorMessage(failure.error)}`),
    },
  );
}

function combinedWorkflowError(workflowError: unknown, finalizationError: unknown): AggregateError {
  return new AggregateError(
    [workflowError, finalizationError],
    `Workflow failed: ${unknownErrorMessage(workflowError)}; finalization also failed: ${unknownErrorMessage(finalizationError)}`,
  );
}

function createWorkflowAgent(
  rc: WorkflowRunContext,
  scope: WorkflowScope,
  mod: LoadedWorkflow,
  resumeContext: AgentResumeBaseContext,
  calls: WorkflowCallScope,
): WorkflowApi["agent"] {
  function agent<S extends TSchema>(
    prompt: string,
    opts: AgentOptions<S> & { schema: S; isolation: "worktree" },
  ): Promise<IsolatedAgentResult<Static<S>>>;
  function agent(prompt: string, opts: AgentOptions & { isolation: "worktree" }): Promise<IsolatedAgentResult<string>>;
  function agent<S extends TSchema>(prompt: string, opts: AgentOptions<S> & { schema: S }): Promise<Static<S>>;
  function agent(prompt: string, opts?: AgentOptions): Promise<string>;
  function agent(prompt: string, agentOpts?: AgentOptions): Promise<unknown> {
    // All of it runs inside the scope's call, so an option it cannot read rejects the call like any other failure.
    return calls.call(() => startAgent(prompt, withoutUnsetOptions(agentOpts)));
  }
  function startAgent(prompt: string, agentOpts: AgentOptions | undefined): Promise<unknown> {
    const routedOptions = withPhaseProfile(mod.meta, agentOpts);
    for (const warning of agentAuthoringWarnings(mod.meta, agentOpts, routedOptions)) {
      rc.diagnostics.recordAuthoringWarning(warning.kind, warning.example, scope);
    }
    const scopedOptions = scope.agentOptions(routedOptions);
    const executionOptions: AgentExecutionOptions =
      scopedOptions.isolation === "worktree" && mod.isolatedWorktreeBaseline !== undefined
        ? { ...scopedOptions, worktreeBaseline: mod.isolatedWorktreeBaseline }
        : scopedOptions;
    return runAgent(rc, prompt, executionOptions, resumeContext);
  }
  return agent;
}

/**
 * A script writes `schema: wantJson ? Findings : null` or `tools: readOnly ? ["read"] : null` for "leave it unset", so
 * a `null` option, or a `false` schema, is dropped here and nothing downstream has to tell the two apart.
 */
function withoutUnsetOptions(opts: AgentOptions | undefined): AgentOptions | undefined {
  if (typeof opts !== "object" || opts === null) return undefined;
  const set = Object.entries(opts).filter(([key, value]) => value !== null && !(key === "schema" && value === false));
  return set.length === Object.keys(opts).length ? opts : Object.fromEntries(set);
}

/**
 * Routing order is the agent's `model`, then its `profile`, then its declared phase's `profile`, then
 * the host. Only an explicit `opts.phase` selects a phase profile: the global `phase()` is shared
 * state that concurrent `parallel`/`pipeline` branches race on.
 */
function withPhaseProfile(meta: WorkflowMeta, opts: AgentOptions | undefined): AgentOptions | undefined {
  if (opts?.phase === undefined || opts.model !== undefined || opts.profile !== undefined) return opts;
  const profile = meta.phases?.find((phase) => phase.title === opts.phase)?.profile;
  return profile === undefined ? opts : { ...opts, profile };
}

/**
 * Build the `WorkflowApi` from an existing run context and invoke the module. Reused for both
 * the top-level run and every `api.workflow()` sub-step, so children share the parent's semaphore,
 * abort signal, and perf sink. No setup/teardown of its own — that belongs to `runWorkflow`.
 */
export async function runWorkflowWithContext(
  rc: WorkflowRunContext,
  progress: WorkflowProgress,
  mod: LoadedWorkflow,
  input: unknown,
  opts: WorkflowContextOptions,
): Promise<unknown> {
  const depth = opts.depth ?? 0;
  // Converted before any agent runs, so an argument with no JSON form rejects the call up front.
  const args = workflowArgsText(input);
  const scope = createWorkflowScope(progress, opts.progressPrefix ?? "", opts.progressNamespace);
  const resumeContext: AgentResumeBaseContext = {
    workflow: await captureWorkflowResumeContext(mod, rc.signal),
  };

  // A child's script lines are not the parent's, so its warnings and script errors name the child.
  const scriptOwner = depth === 0 ? undefined : mod.meta.name;
  // The compiler's lint warnings reach the Health block once the script runs.
  for (const warning of mod.lintWarnings ?? []) {
    rc.diagnostics.recordAuthoringWarning(warning.kind, `${scriptName(scriptOwner)} line ${warning.line}`, progress, { distinct: true });
  }
  throwIfAborted(rc.signal);
  // The script's agent(), classify() and workflow() calls run under this scope's signal, so the ones it leaves
  // running when it returns stop without stopping the run (or, for a sub-workflow, its parent).
  const calls = new WorkflowCallScope({
    signal: rc.signal,
    runSignal: rc.runSignal,
    subWorkflow: opts.subWorkflow,
    watch: rc.diagnostics.runaway,
    onRunaway: (count) => stopRunawayLoop(rc, count),
  });
  const scopeRc: WorkflowRunContext = { ...rc, signal: calls.signal };
  const agent = createWorkflowAgent(scopeRc, scope, mod, resumeContext, calls);

  const runChild = async (
    call: SubWorkflowCall,
    ref: WorkflowRef,
    childArgs: unknown,
    options: SubWorkflowOptions | undefined,
  ): Promise<unknown> => {
    if (depth >= 1) throw new Error("workflow() can only nest one level deep");
    const resolveWorkflow = opts.resolveWorkflow;
    if (!resolveWorkflow) throw new Error("sub-workflows are not enabled in this context");
    // A malformed allotment is the script's own bug, not the child's failure.
    const allotment = subWorkflowAllotment(options);
    let childMod: LoadedWorkflow | undefined;
    try {
      childMod = await resolveWorkflow(ref);
      // A child controller isolates the child's failures from the parent (so the parent can
      // try/catch a failed sub-workflow), while still cancelling the child when the run aborts.
      const childController = new AbortController();
      const unlink = linkAbortSignal(scopeRc.signal, childController);
      try {
        const childInput = childArgs === undefined ? "" : childArgs;
        return await runWorkflowWithContext(childRunContext(scopeRc, childController.signal, allotment), progress, childMod, childInput, {
          abortController: childController,
          submissionLimit: opts.submissionLimit,
          resolveWorkflow,
          depth: depth + 1,
          progressPrefix: `${childMod.meta.name} ▸ `,
          progressNamespace: childMod.meta.name,
          subWorkflow: call,
        });
      } finally {
        unlink();
        scope.restorePhase();
      }
    } catch (error) {
      if (isFatalWorkflowError(error, scopeRc.signal)) throw error;
      // Attributed to the sub-workflow, so a fan-out over children does not count it as this script's error.
      rc.diagnostics.recordSubWorkflowFailure(error, workflowRefLabel(ref), {
        log: scope.log,
        locate: childMod?.locateScriptError,
        workflow: childMod?.meta.name,
      });
      // A thrown primitive cannot be marked, so it reaches the parent as an Error that can.
      const failure = isObjectLike(error) ? error : new Error(unknownErrorMessage(error), { cause: error });
      rc.diagnostics.markReported(failure);
      throw failure;
    }
  };
  const workflow: WorkflowApi["workflow"] = (ref, childArgs, options) =>
    calls.subWorkflow((call) => runChild(call, ref, childArgs, options));

  const scriptErrors = { log: scope.log, locate: mod.locateScriptError, quote: mod.quoteScriptLine, workflow: scriptOwner };
  const fanOut: PipelineOptions = {
    signal: rc.signal,
    abortController: opts.abortController,
    limit: opts.submissionLimit,
    startFanOut: (start) => calls.fanOut(start),
    reportFanOut: (call) => rc.diagnostics.openFanOut(call, scriptErrors),
    reportMisuse: (error, kind) => rc.diagnostics.recordFanOutMisuse(error, kind, scriptErrors),
  };
  const script: ScriptOwner = {
    onUnawaited: (reason) => {
      if (!rc.signal?.aborted) rc.diagnostics.recordUnawaitedRejection(reason, scriptErrors);
    },
  };
  const api: WorkflowApi = {
    agent,
    classify: (context, classifyOpts) =>
      calls.call(
        () => runClassifier(scopeRc, context, { ...classifyOpts, phase: scope.agentOptions({ phase: classifyOpts?.phase }).phase }),
        "classifier",
      ),
    workflow,
    parallel: bindParallel(fanOut),
    pipeline: bindPipeline(fanOut),
    phase: scope.phase,
    log: scope.log,
    progress: scope.event,
    args,
    input,
    // Keyed by run id; a sub-workflow is passed none.
    fromRuns: Object.fromEntries((opts.fromRuns ?? []).map((run) => [run.runId, run.value])),
    cwd: rc.cwd,
    budget: rc.budget,
    agents: { max: rc.agentLimiter.maxAgents, remaining: () => rc.agentLimiter.remaining() },
    signal: scriptSignal(script, rc.signal),
  };

  let result: unknown;
  let running: Promise<unknown> | undefined;
  try {
    // A top-level script is raced against its run's stop, so one that swallows the stop (or a refusal loop the engine
    // stopped) cannot keep the run alive. A sub-workflow's is awaited directly: a bridge between it and its parent's
    // script would cut the async stack its errors are located by, and the parent's race already ends the run.
    // A drop-in module's default export need not be async; `Promise.resolve` returns an async one's promise as it is.
    running = Promise.resolve(withScriptFrames(() => runScript(script, () => mod.default(api))));
    result = await (depth === 0 ? untilAborted(running, rc.signal) : running);
    throwIfAborted(rc.signal);
  } catch (error) {
    // A child's failure is attributed where its parent called it, as a sub-workflow failure. A runaway loop stopped
    // the run, but is the script's: its record keeps the line that made the call that stopped it.
    if (depth === 0 && (!isFatalWorkflowError(error, rc.signal) || error instanceof WorkflowRunawayLoopError)) {
      rc.diagnostics.recordRunFailure(error, workflowErrorLocation(mod, error));
    }
    // Nothing reads the calls a failed script left running either; a stopped one gets to clean up.
    await calls.close(depth === 0 ? { script: running } : {});
    throw error;
  }
  // The result is captured, so stopping the calls the script left running cannot change it.
  rc.diagnostics.recordOrphanedCalls(await calls.close(), scope);
  return result;
}

/**
 * Stop the whole run because its script loops on calls that start no agent. When the script making them is a
 * sub-workflow that swallowed its own pause (a usage window), the run pauses as it would have, so it can resume.
 */
function stopRunawayLoop(rc: WorkflowRunContext, calls: number): void {
  if (!rc.stopRun) return;
  const swallowed: unknown = rc.signal?.aborted ? abortReason(rc.signal) : undefined;
  if (isWorkflowPauseError(swallowed)) {
    rc.stopRun(swallowed);
    return;
  }
  const runaway = new WorkflowRunawayLoopError(calls);
  rc.diagnostics.markReported(runaway);
  rc.diagnostics.warn("runaway_loop");
  rc.progress.log(runaway.message);
  rc.stopRun(runaway);
}

/**
 * `api.workflow()`'s allotment, checked before the child resolves: a malformed one is the calling script's bug.
 */
function subWorkflowAllotment(options: SubWorkflowOptions | undefined): SubWorkflowOptions {
  if (options === undefined) return {};
  if (typeof options !== "object" || options === null) {
    throw new TypeError(`workflow() options must be an object such as { maxAgents: 4, budget: 50000 }; received ${String(options)}`);
  }
  const { maxAgents, budget } = options;
  for (const [key, value] of [["maxAgents", maxAgents], ["budget", budget]] as const) {
    if (value !== undefined && !(Number.isSafeInteger(value) && value >= 1)) {
      throw new TypeError(`workflow() ${key} must be a positive integer; received ${String(value)}`);
    }
  }
  return { maxAgents, budget };
}

/**
 * A sub-workflow's run context: the parent's, under the child's own signal, with its own slice of the parent's
 * live-agent limit and output budget when `api.workflow()` gave it an allotment. A budget slice counts the child's
 * spend through its own usage view, which still records everything into the run's.
 */
function childRunContext(rc: WorkflowRunContext, signal: AbortSignal, allotment: SubWorkflowOptions): WorkflowRunContext {
  const child: WorkflowRunContext = { ...rc, signal };
  if (allotment.maxAgents !== undefined) child.agentLimiter = new WorkflowAgentLimiter(allotment.maxAgents, rc.agentLimiter);
  if (allotment.budget !== undefined) {
    const usage = createChildUsageSink(rc.usage);
    child.usage = usage;
    child.budget = createChildBudget(rc.budget, allotment.budget, usage);
  }
  return child;
}

function isObjectLike(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function workflowRefLabel(ref: WorkflowRef): string {
  return typeof ref === "string" ? ref : ref.scriptPath;
}

interface WorkflowScope {
  agentOptions(opts: AgentOptions | undefined): AgentOptions;
  phase(title: string): void;
  log(message: string): void;
  event(event: WorkflowProgressEvent): void;
  restorePhase(): void;
}

function createWorkflowScope(progress: WorkflowProgress, prefix: string, namespace: string | undefined): WorkflowScope {
  let currentPhase = `${prefix}Workflow`;
  const display = (title: string) => `${prefix}${title}`;
  return {
    agentOptions(opts) {
      const phase = opts?.phase ? display(opts.phase) : currentPhase;
      return opts ? { ...opts, phase } : { phase };
    },
    phase(title) {
      currentPhase = display(title);
      progress.phase(currentPhase);
    },
    log(message) {
      progress.log(namespace ? `${namespace}: ${message}` : message);
    },
    event(event) {
      progress.event(namespace ? namespaceProgressEvent(namespace, event) : event);
    },
    restorePhase() {
      progress.phase(currentPhase);
    },
  };
}

function namespaceProgressEvent(namespace: string, event: WorkflowProgressEvent): WorkflowProgressEvent {
  switch (event.type) {
    case "counter":
    case "counter_delta":
    case "summary":
      return { ...event, key: `${namespace}.${event.key}` };
    case "lane_item":
      return { ...event, lane: `${namespace} ▸ ${event.lane}` };
  }
}

async function notifyLifecycleObserver(
  progress: ProgressTracker,
  name: string,
  notify: () => void | Promise<void>,
): Promise<void> {
  try {
    await notify();
  } catch (error) {
    try {
      progress.log(`${name} failed: ${unknownErrorMessage(error)}`);
    } catch {
      // Lifecycle observers are advisory and must not replace the workflow outcome.
    }
  }
}
