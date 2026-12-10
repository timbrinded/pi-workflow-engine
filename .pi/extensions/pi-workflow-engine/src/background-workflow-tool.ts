import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  BackgroundWorkflowCoordinator,
  backgroundOrigin,
  type BackgroundDeliveryOrigin,
  type BackgroundRunTranscript,
} from "./background-workflows.ts";
import { holdTurnBudget, turnBudgetSpentMessage, type DynamaxTurnBudget } from "./dynamax.ts";
import { createWorkflowRunId, WORKFLOW_RUNS_DIR } from "./journal.ts";
import { WORKFLOW_BUDGET_MIN, type ResolvedWorkflowRunOptions } from "./options.ts";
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
  /** The wake group, and the Dynamax request and turn pool remainder the run's wake continues. */
  readonly delivery?: BackgroundDeliveryOrigin;
  /** When the request the run serves was made; an automatic resume keeps its original run's. Defaults to now. */
  readonly requestedAt?: number;
  /** The run whose sealed args this resume reuses because its call passed none; the receipt says so. */
  readonly argsReusedFromRunId?: string;
  /**
   * The Dynamax turn pool the run's budget comes from: the run holds its budget from the pool while it runs and
   * settles with its actual output spend, returning the rest.
   */
  readonly turnPool?: DynamaxTurnBudget;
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
  const budget = input.options.budget ?? undefined;
  const hold = input.turnPool === undefined || budget === undefined
    ? undefined
    : holdTurnBudget(input.turnPool, budget, WORKFLOW_BUDGET_MIN);
  if (hold?.kind === "spent") {
    return {
      content: [{ type: "text", text: turnBudgetSpentMessage(hold.total, hold.reserved) }],
      details: { error: "turn_budget_spent", total: hold.total, ...(hold.reserved > 0 ? { reserved: hold.reserved } : {}) },
      isError: true,
    };
  }
  const lease = hold?.lease;
  const runId = createWorkflowRunId();
  const backgroundOptions: ResolvedWorkflowRunOptions = {
    ...input.options,
    ...(hold === undefined ? {} : { budget: hold.budget }),
    inspect: false,
    resultViewer: "skip",
    runId,
    background: backgroundOrigin(input.ctx, input.requestedAt ?? Date.now(), input.wakeOnComplete, input.delivery),
  };
  let scriptPersisted = false;
  let ran = false;
  try {
    await input.coordinator.start({
      ctx: input.ctx,
      runId,
      name: input.name,
      turnPool: input.turnPool,
      run: async (signal, onStarted) => {
        ran = true;
        let spent = 0;
        try {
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
              onUsageSnapshot(snapshot) {
                spent = snapshot.totals.output;
                return backgroundOptions.onUsageSnapshot?.(snapshot);
              },
            },
            (transcript) => input.coordinator.rememberTranscript(runId, transcript),
          );
        } finally {
          // Before the coordinator delivers the run, so the turn its delivery wakes sees the refund.
          lease?.settle(spent);
        }
      },
    });
  } catch (error) {
    // A run that never started spent nothing; one that did settles its hold as it ends.
    if (!ran) lease?.settle(0);
    const message = unknownErrorMessage(error);
    return {
      content: [{ type: "text", text: `Background workflow did not start: ${message}` }],
      details: { error: "background_start_failed", message, runId },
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
