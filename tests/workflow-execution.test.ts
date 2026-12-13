import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { resolveWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import { RunDiagnostics } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import type { LoadedWorkflow } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import {
  executeWorkflowInvocation,
  workflowRunReport,
  type ResolvedWorkflowRunner,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-execution.ts";

const snapshot: WorkflowProgressSnapshot = {
  runId: "workflow-execution-test",
  title: "test",
  startedAt: 0,
  currentPhase: "test",
  phases: [],
  counters: [],
  summary: [],
  lanes: [],
  laneOverflow: [],
  logs: [],
};

test("workflow execution invokes composed lifecycle observers independently", async () => {
  let optionSourceCalls = 0;
  let inputSnapshotCalls = 0;
  const observerFailures: unknown[] = [];
  const options = resolveWorkflowRunOptions({
    onProgressSource() {
      optionSourceCalls++;
    },
    async onProgressSnapshot() {
      throw new Error("option snapshot failed");
    },
  }, {});
  const runResolvedWorkflow: ResolvedWorkflowRunner = async (_ctx, _mod, _args, runOptions) => {
    try {
      await runOptions.onProgressSource?.({ snapshot: () => snapshot });
    } catch (error) {
      observerFailures.push(error);
    }
    try {
      await runOptions.onProgressSnapshot?.(snapshot);
    } catch (error) {
      observerFailures.push(error);
    }
    return "ok";
  };
  const mod: LoadedWorkflow = {
    meta: { name: "observer-test", description: "observer test" },
    default: async () => "ok",
    source: { kind: "fingerprint", fingerprint: "observer-test" },
  };

  const envelope = await executeWorkflowInvocation({
    ctx: { cwd: process.cwd() } as ExtensionContext,
    name: mod.meta.name,
    mod,
    args: "",
    options,
    runResolvedWorkflow,
    resolveWorkflow: async () => mod,
    async onProgressSource() {
      throw new Error("input source failed");
    },
    onProgressSnapshot() {
      inputSnapshotCalls++;
    },
  });

  assert.equal(envelope.result, "ok");
  assert.equal(optionSourceCalls, 1);
  assert.equal(inputSnapshotCalls, 1);
  assert.equal(observerFailures.length, 2);
  assert.match(String(observerFailures[0]), /input source failed/);
  assert.match(String(observerFailures[1]), /option snapshot failed/);
});

test("a run report gives a resume call only for lost work a call can resume", () => {
  const run = { runId: "report-run", journalPath: "journal", recordPath: "record" };
  const named = (kind: "fingerprint" | "unverifiable"): Pick<LoadedWorkflow, "source"> =>
    ({ source: kind === "unverifiable" ? { kind, reason: "internal follow-up" } : { kind, fingerprint: "report" } });
  const failure = { error: new Error("agent failed"), stopped: false };

  const resumable = workflowRunReport({ name: "report", mod: named("fingerprint"), args: "", progress: snapshot, run, failure });
  assert.deepEqual(resumable.recovery?.[0], 'Next: call workflow { name: "report", resumeFromRunId: "report-run" } to resume this run.');
  // No name resolves to an unverifiable workflow, and its calls never replay.
  assert.equal(workflowRunReport({ name: "report", mod: named("unverifiable"), args: "", progress: snapshot, run, failure }).recovery, undefined);
  // Thunks run for their side effects resolve to undefined: a hint, not lost work.
  const clean = new RunDiagnostics({ semaphore: new Semaphore(1) }).snapshot();
  const diagnostics = { ...clean, counts: { ...clean.counts, undefinedSlots: 2 } };
  const sideEffects = workflowRunReport({ name: "report", mod: named("fingerprint"), args: "", progress: snapshot, run, diagnostics });
  assert.equal(sideEffects.recovery, undefined);
  assert.equal(sideEffects.health?.[0], "Health: no agents ran · 2 undefined slots");
});
