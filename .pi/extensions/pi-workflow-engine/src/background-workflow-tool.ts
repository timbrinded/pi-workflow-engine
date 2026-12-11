import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  BackgroundWorkflowCoordinator,
  backgroundOrigin,
  type BackgroundDeliveryOrigin,
  type BackgroundRunTranscript,
} from "./background-workflows.ts";
import { createWorkflowRunId, WORKFLOW_RUNS_DIR } from "./journal.ts";
import type { ResolvedWorkflowRunOptions } from "./options.ts";
import { BACKGROUND_START_FAILED_ERROR } from "./session-workflow-runs.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import { workflowRunScriptFile } from "./workflow-run-record.ts";

export interface BackgroundWorkflowToolResult {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: Readonly<Record<string, unknown>>;
  readonly isError?: true;
}

export interface BackgroundWorkflowToolStartInput {
  readonly coordinator: BackgroundWorkflowCoordinator;
  readonly ctx: ExtensionContext;
  readonly name: string;
  /** Its `turnPool`, when set, is the Dynamax turn pool the run draws on live and its waking delivery continues on. */
  readonly options: ResolvedWorkflowRunOptions;
  /** Deliver the completion with a new agent turn instead of silently. */
  readonly wakeOnComplete?: boolean;
  /** The wake group, and whether the run's wake continues the Dynamax request it started under. */
  readonly delivery?: BackgroundDeliveryOrigin;
  /** When the request the run serves was made; an automatic resume keeps its original run's. Defaults to now. */
  readonly requestedAt?: number;
  /** The run whose sealed args this resume reuses because its call passed none; the receipt says so. */
  readonly argsReusedFromRunId?: string;
  /** `remember` hands the settled run's transcript text to its delivery. */
  readonly execute: (
    ctx: ExtensionContext,
    options: ResolvedWorkflowRunOptions,
    remember: (transcript: BackgroundRunTranscript) => void,
  ) => Promise<void>;
}

export function backgroundUnavailableResult(mode: ExtensionContext["mode"]): BackgroundWorkflowToolResult | undefined {
  if (mode !== "print" && mode !== "json") return undefined;
  return {
    content: [{
      type: "text",
      text: `Background workflows are unavailable in ${mode} mode because pi exits after the prompt. Run synchronously or use TUI/RPC mode.`,
    }],
    details: { error: "background_unavailable", mode },
    isError: true,
  };
}

export async function startBackgroundWorkflowTool(
  input: BackgroundWorkflowToolStartInput,
): Promise<BackgroundWorkflowToolResult> {
  const runId = createWorkflowRunId();
  const backgroundOptions: ResolvedWorkflowRunOptions = {
    ...input.options,
    inspect: false,
    resultViewer: "skip",
    runId,
    background: backgroundOrigin(input.ctx, input.requestedAt ?? Date.now(), input.wakeOnComplete, input.delivery),
  };
  let scriptPersisted = false;
  try {
    await input.coordinator.start({
      ctx: input.ctx,
      runId,
      name: input.name,
      // The engine counts the run's spend against the pool live and settles it as the run ends, before the
      // coordinator delivers it; the coordinator keeps the pool for the turn the delivery wakes.
      turnPool: input.options.turnPool,
      run: async (signal, onStarted) => {
        await input.execute(
          { ...input.ctx, signal },
          {
            ...backgroundOptions,
            signal,
            onRunMetadata(metadata) {
              scriptPersisted = metadata.scriptPath !== undefined;
              onStarted();
              return backgroundOptions.onRunMetadata?.(metadata);
            },
          },
          (transcript) => input.coordinator.rememberTranscript(runId, transcript),
        );
      },
    });
  } catch (error) {
    const message = unknownErrorMessage(error);
    return {
      content: [{ type: "text", text: `Background workflow did not start: ${message}` }],
      details: { error: BACKGROUND_START_FAILED_ERROR, message, runId },
      isError: true,
    };
  }
  const wakeGroup = input.delivery?.wakeGroup;
  const stillRunning = input.coordinator.stillRunningLines(input.ctx, new Set([runId]));
  const lines = [
    `Background workflow "${input.name}" started.`,
    `Run ID: ${runId}`,
    ...(input.argsReusedFromRunId === undefined ? [] : [`Args reused from run ${input.argsReusedFromRunId}.`]),
    `Durable record: .pi/.workflow-runs/${runId}.run.json`,
    ...(scriptPersisted ? [`Script: ${join(WORKFLOW_RUNS_DIR, workflowRunScriptFile(runId))}`] : []),
    ...(wakeGroup === undefined ? [] : [`Wake group: ${wakeGroup}; its members deliver together once the last of them settles.`]),
    ...(stillRunning.length === 0 ? [] : ["", ...stillRunning]),
  ];
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: { background: true, state: "running", name: input.name, runId, ...(wakeGroup === undefined ? {} : { wakeGroup }) },
  };
}
