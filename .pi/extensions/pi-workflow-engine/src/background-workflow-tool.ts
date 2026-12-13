import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BackgroundWorkflowCoordinator, backgroundOrigin, type BackgroundRunTranscript } from "./background-workflows.ts";
import { createWorkflowRunId, WORKFLOW_RUNS_DIR } from "./journal.ts";
import type { ResolvedWorkflowRunOptions } from "./options.ts";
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
  readonly options: ResolvedWorkflowRunOptions;
  /** Deliver the completion with a new agent turn instead of silently. */
  readonly wakeOnComplete?: boolean;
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
    background: backgroundOrigin(input.ctx, Date.now(), input.wakeOnComplete),
  };
  let scriptPersisted = false;
  try {
    await input.coordinator.start({
      ctx: input.ctx,
      runId,
      name: input.name,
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
      details: { error: "background_start_failed", message, runId },
      isError: true,
    };
  }
  return {
    content: [{
      type: "text",
      text: `Background workflow "${input.name}" started.\nRun ID: ${runId}\nDurable record: .pi/.workflow-runs/${runId}.run.json${scriptPersisted ? `\nScript: ${join(WORKFLOW_RUNS_DIR, workflowRunScriptFile(runId))}` : ""}`,
    }],
    details: { background: true, state: "running", name: input.name, runId },
  };
}
