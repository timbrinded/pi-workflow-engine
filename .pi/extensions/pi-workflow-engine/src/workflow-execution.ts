import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./guards.ts";
import type { ResolvedWorkflowRunOptions } from "./options.ts";
import type { PerfAggregate, PerfSink, PerfSnapshot } from "./perf.ts";
import type { WorkflowProgressSnapshot } from "./progress-types.ts";
import type { RunDiagnosticsSnapshot } from "./run-diagnostics.ts";
import { formatRecoveryHint, formatRunHealth, isRunHealthDegraded } from "./run-health.ts";
import { quoteWorkflowErrorLine } from "./script-error-location.ts";
import type {
  LoadedWorkflow,
  WorkflowProgressSource,
  WorkflowRef,
  WorkflowRunMetadata,
} from "./types.ts";
import type { WorkflowUsageSnapshot } from "./usage.ts";
import { workflowInputPresent } from "./workflow-input.ts";

export interface WorkflowPerfDetails {
  readonly aggregates: readonly PerfAggregate[];
}

export interface WorkflowResultEnvelope {
  readonly name: string;
  readonly result: unknown;
  /** Optional so envelopes persisted before it existed still render. */
  readonly startedAt?: number;
  readonly completedAt: number;
  readonly usage?: WorkflowUsageSnapshot;
  readonly perf?: WorkflowPerfDetails;
  readonly runId?: string;
  readonly resumedFromRunId?: string;
  /** The run whose sealed args this resume reused because its call passed none. */
  readonly argsReusedFromRunId?: string;
  /** Whether an inline run's script was persisted beside its journal. */
  readonly scriptPersisted?: boolean;
  /** The run's Health block; absent on envelopes persisted before it existed. */
  readonly health?: readonly string[];
  /** The exact call that resumes a degraded run. */
  readonly recovery?: readonly string[];
}

/** What the host model reads about how a run went, beside its result or its error. */
export interface WorkflowRunReport {
  readonly health?: readonly string[];
  readonly recovery?: readonly string[];
  /** A failed run's `at script line N: <text>`: the script line its error escaped from. */
  readonly excerpt?: string;
}

/** A workflow result's own summary: the result itself when it is a string, else its string `summary` field. */
export function workflowResultSummary(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  return isRecord(result) && typeof result.summary === "string" ? result.summary : undefined;
}

export type ResolvedWorkflowRunner = (
  ctx: ExtensionContext,
  mod: LoadedWorkflow,
  args: unknown,
  options: ResolvedWorkflowRunOptions,
) => Promise<unknown>;

export interface WorkflowExecutionInput {
  readonly ctx: ExtensionContext;
  readonly name: string;
  readonly mod: LoadedWorkflow;
  /** A slash command's argument string, or a tool call's string or JSON value. */
  readonly args: unknown;
  readonly options: ResolvedWorkflowRunOptions;
  readonly perfRecorder?: PerfSink;
  readonly runResolvedWorkflow: ResolvedWorkflowRunner;
  readonly resolveWorkflow: (ref: WorkflowRef) => Promise<LoadedWorkflow>;
  readonly onUsageSnapshot?: (snapshot: WorkflowUsageSnapshot) => void;
  readonly onProgressSource?: (source: WorkflowProgressSource | undefined) => void | Promise<void>;
  readonly onProgressSnapshot?: (snapshot: WorkflowProgressSnapshot) => void | Promise<void>;
  /** Called once the run settles, before its result returns or its error is rethrown. */
  readonly onSettled?: (report: WorkflowRunReport) => void;
}

/** Shared command/tool execution path. The engine remains lazy-loaded by the caller. */
export async function executeWorkflowInvocation(input: WorkflowExecutionInput): Promise<WorkflowResultEnvelope> {
  let perfSnapshot: PerfSnapshot | undefined;
  let usageSnapshot: WorkflowUsageSnapshot | undefined;
  let runMetadata: WorkflowRunMetadata | undefined;
  let progressSnapshot: WorkflowProgressSnapshot | undefined;
  let diagnosticsSnapshot: RunDiagnosticsSnapshot | undefined;
  const { options } = input;
  const runOptions: ResolvedWorkflowRunOptions = {
    ...options,
    perfRecorder: input.perfRecorder,
    resolveWorkflow: input.resolveWorkflow,
    onProgressSource(source) {
      return notifyLifecycleObservers(
        () => input.onProgressSource?.(source),
        () => options.onProgressSource?.(source),
      );
    },
    onPerfSnapshot(snapshot) {
      perfSnapshot = snapshot;
      return notifyLifecycleObservers(() => options.onPerfSnapshot?.(snapshot));
    },
    onUsageSnapshot(snapshot) {
      usageSnapshot = snapshot;
      return notifyLifecycleObservers(
        () => input.onUsageSnapshot?.(snapshot),
        () => options.onUsageSnapshot?.(snapshot),
      );
    },
    onRunMetadata(metadata) {
      runMetadata = metadata;
      return notifyLifecycleObservers(() => options.onRunMetadata?.(metadata));
    },
    onProgressSnapshot(snapshot) {
      progressSnapshot = snapshot;
      return notifyLifecycleObservers(
        () => input.onProgressSnapshot?.(snapshot),
        () => options.onProgressSnapshot?.(snapshot),
      );
    },
    onDiagnosticsSnapshot(snapshot) {
      diagnosticsSnapshot = snapshot;
      return notifyLifecycleObservers(() => options.onDiagnosticsSnapshot?.(snapshot));
    },
  };
  const report = (failure?: { readonly error: unknown }): WorkflowRunReport =>
    workflowRunReport({
      name: input.name,
      mod: input.mod,
      args: input.args,
      progress: progressSnapshot,
      diagnostics: diagnosticsSnapshot,
      run: runMetadata,
      failure: failure && { error: failure.error, stopped: options.signal?.aborted === true },
    });
  const startedAt = Date.now();
  let result: unknown;
  try {
    result = await input.runResolvedWorkflow(input.ctx, input.mod, input.args, runOptions);
  } catch (error) {
    input.onSettled?.(report({ error }));
    throw error;
  }
  const { health, recovery } = report();
  input.onSettled?.({ health, recovery });
  return {
    name: input.name,
    result,
    startedAt,
    completedAt: Date.now(),
    usage: usageSnapshot,
    perf: perfSnapshot?.enabled ? { aggregates: perfSnapshot.aggregates } : undefined,
    runId: runMetadata?.runId,
    resumedFromRunId: runMetadata?.resumedFromRunId,
    scriptPersisted: runMetadata?.scriptPath !== undefined,
    health,
    recovery,
  };
}

/**
 * The Health block of a settled run and, for one that failed or lost coverage, the exact call that resumes
 * it. Undefined parts are what the run never reported: a run that failed before it started has no snapshot.
 * A run the user stopped gets no resume call, nor one a call cannot resume: a workflow whose source is
 * unverifiable, such as an internal follow-up that no name resolves to, replays nothing.
 */
export function workflowRunReport(input: {
  readonly name: string;
  readonly mod: Pick<LoadedWorkflow, "inlineScript" | "source" | "locateScriptError" | "quoteScriptLine">;
  readonly args: unknown;
  readonly progress?: WorkflowProgressSnapshot;
  readonly diagnostics?: RunDiagnosticsSnapshot;
  readonly run?: WorkflowRunMetadata;
  readonly failure?: { readonly error: unknown; readonly stopped: boolean };
}): WorkflowRunReport {
  const { progress, diagnostics, run, failure } = input;
  const excerpt = failure === undefined ? undefined : quoteWorkflowErrorLine(input.mod, failure.error);
  if (progress === undefined) return { excerpt };
  const health = formatRunHealth(progress, diagnostics, { audience: "transcript", runFailed: failure !== undefined });
  const inline = input.mod.inlineScript !== undefined;
  const lostWork = failure === undefined ? isRunHealthDegraded(progress, diagnostics) : !failure.stopped;
  const resumable = run !== undefined && (inline || input.mod.source.kind !== "unverifiable");
  const recovery = run === undefined || !lostWork || !resumable
    ? undefined
    : formatRecoveryHint(
      {
        runId: run.runId,
        name: input.name,
        inline,
        scriptPersisted: run.scriptPath !== undefined,
        argumentsPresent: workflowInputPresent(input.args),
        argumentsSealed: run.argsSealed === true,
        chainedFrom: run.chainedFrom,
      },
      diagnostics?.counts,
      // A synchronous run that reached a usage window resumes once it resets.
      diagnostics?.usageLimit?.resetAt === undefined ? undefined : { nextEligibleAt: diagnostics.usageLimit.resetAt },
      diagnostics?.warnings,
    );
  return { health, recovery, excerpt };
}

async function notifyLifecycleObservers(...observers: ReadonlyArray<() => void | Promise<void>>): Promise<void> {
  const failures: unknown[] = [];
  for (const observer of observers) {
    try {
      await observer();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Workflow lifecycle observers failed");
}
