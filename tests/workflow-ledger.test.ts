import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { resolveWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import type { LoadedWorkflow } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { emptyWorkflowUsageTotals } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import {
  buildWorkflowLedger,
  formatWorkflowLedger,
  WORKFLOW_LEDGER_CHAR_LIMIT,
  WORKFLOW_LEDGER_CUSTOM_TYPE,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-ledger.ts";
import { createWorkflowRunRecord, transitionWorkflowRun, type WorkflowRunRecord } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import { ProjectWorkflowRunStore } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { captureWorkflowExtension } from "./workflow-extension-fixtures.ts";

const USAGE = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
const WORKFLOW: LoadedWorkflow = {
  meta: { name: "audit", description: "ledger probe" },
  default: async () => undefined,
  source: { kind: "file", path: "/workflows/audit.ts", root: "/workflows", fingerprint: "source:audit" },
};

function progress(runId: string): WorkflowProgressSnapshot {
  return { runId, title: "audit", startedAt: 1, currentPhase: "Find", phases: [], counters: [], summary: [], lanes: [], laneOverflow: [], logs: [] };
}

function running(runId: string): WorkflowRunRecord {
  const queued = createWorkflowRunRecord({ runId, workflow: WORKFLOW, options: resolveWorkflowRunOptions({}), progress: progress(runId) });
  return transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: 2 });
}

function completed(runId: string, result: unknown): WorkflowRunRecord {
  return transitionWorkflowRun(running(runId), { state: "completed", progress: progress(runId), usage: USAGE, result, at: 3 });
}

function failed(runId: string, message: string): WorkflowRunRecord {
  return transitionWorkflowRun(running(runId), { state: "failed", progress: progress(runId), usage: USAGE, error: new Error(message), at: 3 });
}

function workflowToolResult(runId: string, name: string): SessionEntry {
  return {
    type: "message",
    id: `result-${runId}`,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "toolResult", toolCallId: runId, toolName: "workflow", content: [], details: { runId, name }, isError: false, timestamp: 0 },
  };
}

function compactContext(cwd: string, entries: readonly SessionEntry[]): ExtensionContext {
  return { cwd, sessionManager: { getEntries: () => entries } } as unknown as ExtensionContext;
}

test("after a compaction the ledger lists the session's runs with state and outcome in one hidden message, never a turn", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-ledger-"));
  try {
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(completed("run-done", { summary: "Found 3 issues.\nDetails follow." }));
    await store.save(failed("run-failed", "provider timed out"));
    await store.save(running("run-live"));
    const entries = [
      workflowToolResult("run-done", "audit"),
      workflowToolResult("run-failed", "audit"),
      workflowToolResult("run-live", "audit"),
      workflowToolResult("run-pruned", "old-scan"),
    ];
    const extension = captureWorkflowExtension();
    const [compact] = extension.handlers.get("session_compact") ?? [];
    if (compact === undefined) throw new Error("expected a session_compact handler");

    await compact({ type: "session_compact", reason: "threshold", willRetry: false }, compactContext(cwd, entries));

    assert.equal(extension.sentMessages.length, 1);
    assert.deepEqual(extension.sentMessageOptions[0], { triggerTurn: false });
    const message = extension.sentMessages[0];
    assert.ok(typeof message === "object" && message !== null && "content" in message && typeof message.content === "string");
    assert.deepEqual({ ...message, content: "" }, {
      customType: WORKFLOW_LEDGER_CUSTOM_TYPE,
      content: "",
      display: false,
      details: { runIds: ["run-done", "run-failed", "run-live", "run-pruned"] },
    });
    assert.deepEqual(message.content.split("\n"), [
      "Workflow runs in this session, kept across context compaction (oldest first):",
      "- run-done audit · completed · Found 3 issues.",
      "- run-failed audit · failed · provider timed out",
      "- run-live audit · running",
      "- run-pruned old-scan · record no longer retained",
      'Check one with workflow_runs status; hand a completed run\'s full result to a new workflow with inputFromRun: "<runId>" instead of copying it.',
    ]);

    // A compaction that retries the overflowed turn leaves the ledger for the next turn instead of racing it.
    await compact({ type: "session_compact", reason: "overflow", willRetry: true }, compactContext(cwd, entries));
    assert.deepEqual(extension.sentMessageOptions[1], { deliverAs: "nextTurn" });

    await compact({ type: "session_compact", reason: "manual", willRetry: false }, compactContext(cwd, []));
    assert.equal(extension.sentMessages.length, 2, "a session that ran no workflow gets no ledger");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the ledger stays under its limit by dropping the oldest runs first and says how many it dropped", async () => {
  const records = new Map<string, WorkflowRunRecord>();
  const entries: SessionEntry[] = [];
  for (let index = 0; index < 40; index++) {
    const runId = `0000000${index}`.slice(-8) + "-run-id-long-enough-to-matter";
    records.set(runId, completed(runId, { summary: `Outcome ${index}: ${"detail ".repeat(40)}` }));
    entries.push(workflowToolResult(runId, "audit"));
  }
  const ledger = await buildWorkflowLedger(entries, { load: async (runId) => records.get(runId) });
  const text = ledger?.text ?? "";
  assert.ok(text.length <= WORKFLOW_LEDGER_CHAR_LIMIT, `${text.length} chars`);
  const lines = text.split("\n");
  const omitted = /^- … (\d+) earlier runs; workflow_runs list shows the project's recent runs$/.exec(lines[1] ?? "");
  assert.ok(omitted, lines[1]);
  const kept = lines.slice(2, -1);
  assert.equal(Number(omitted[1]) + kept.length, 40);
  assert.match(kept.at(-1) ?? "", /^- 00000039-run-id-long-enough-to-matter audit · completed · Outcome 39: /, "the newest run is kept");
  assert.ok(kept.every((line) => line.length < 300));
  assert.equal(ledger?.details.runIds.length, 40, "details still name every run");

  assert.equal(formatWorkflowLedger(["- a audit · completed"]).split("\n").length, 3, "nothing is omitted when everything fits");
});

test("a failed synchronous run stays in the ledger: its failed tool result keeps the run id", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-ledger-failed-"));
  const entries: SessionEntry[] = [];
  const ctx = {
    cwd,
    isProjectTrusted: () => true,
    model: undefined,
    modelRegistry: { find: () => undefined },
    sessionManager: { getSessionFile: () => undefined, getSessionId: () => "ledger-failed-session", getBranch: () => entries, getEntries: () => entries },
    hasUI: false,
    signal: undefined,
  } as unknown as ExtensionContext;
  const script = `
export const meta = { name: "ledger-fail", description: "fails for the ledger" };
export default async function run() {
  throw new Error("consumer failed after reading 1");
}
`;
  try {
    const extension = captureWorkflowExtension();
    const failedCall: unknown = await extension.tool.execute("call-ledger-fail", { script }, undefined, () => {}, ctx);
    if (typeof failedCall !== "object" || failedCall === null || !("details" in failedCall)) throw new Error("expected a tool result");
    // The tool result as pi keeps it in the session file.
    entries.push({
      type: "message",
      id: "result-ledger-fail",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "toolResult", toolCallId: "call-ledger-fail", toolName: "workflow", content: [], details: JSON.parse(JSON.stringify(failedCall.details)), isError: true, timestamp: 0 },
    });
    const [record] = await new ProjectWorkflowRunStore(cwd).list();
    if (record === undefined) throw new Error("expected the failed run's record");

    const ledger = await buildWorkflowLedger(entries, new ProjectWorkflowRunStore(cwd));

    assert.deepEqual(ledger?.details.runIds, [record.runId]);
    assert.match(ledger?.text ?? "", new RegExp(`\\n- ${record.runId} ledger-fail \\(inline\\) · failed · consumer failed after reading 1\\n`));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the ledger marks a run its session already resumed, unless every resume failed, so the host does not resume it again", async () => {
  const resumeOf = (runId: string, source: string, state: "completed" | "failed"): WorkflowRunRecord => {
    const queued = createWorkflowRunRecord({ runId, workflow: WORKFLOW, options: resolveWorkflowRunOptions({ resumeFromRunId: source }), progress: progress(runId) });
    const started = transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: 2 });
    return state === "completed"
      ? transitionWorkflowRun(started, { state, progress: progress(runId), usage: USAGE, result: { summary: "3 files audited" }, at: 3 })
      : transitionWorkflowRun(started, { state, progress: progress(runId), usage: USAGE, error: new Error("resume broke"), at: 3 });
  };
  const records = new Map<string, WorkflowRunRecord>([
    ["first-try", failed("first-try", "null is not an object (evaluating 'verdict.split')")],
    ["second-try", resumeOf("second-try", "first-try", "completed")],
    ["lone-failure", failed("lone-failure", "provider timed out")],
    ["broken-resume", resumeOf("broken-resume", "lone-failure", "failed")],
  ]);
  const entries = [...records.keys()].map((runId) => workflowToolResult(runId, "audit"));

  const ledger = await buildWorkflowLedger(entries, { load: async (runId) => records.get(runId) });

  assert.deepEqual(ledger?.text.split("\n").slice(1, 5), [
    "- first-try audit · failed · resumed as second-try · null is not an object (evaluating 'verdict.split')",
    "- second-try audit · completed · 3 files audited",
    // Its only resume failed, so it still needs recovery.
    "- lone-failure audit · failed · provider timed out",
    "- broken-resume audit · failed · resume broke",
  ]);

  // A record outside the session cannot mark one of its runs superseded.
  const planted = resumeOf("planted-resume", "lone-failure", "completed");
  const withPlanted = await buildWorkflowLedger(entries, { load: async (runId) => records.get(runId) ?? (runId === planted.runId ? planted : undefined) });
  assert.match(withPlanted?.text ?? "", /\n- lone-failure audit · failed · provider timed out\n/);
});
