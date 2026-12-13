import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { runWorkflow } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { isRecord } from "../.pi/extensions/pi-workflow-engine/src/guards.ts";
import { resolveWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import { formatRecoveryHint } from "../.pi/extensions/pi-workflow-engine/src/run-health.ts";
import { sessionWorkflowRunIds, sessionWorkflowRuns } from "../.pi/extensions/pi-workflow-engine/src/session-workflow-runs.ts";
import type { LoadedWorkflow, WorkflowRunMetadata } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { formatWorkflowInspection } from "../.pi/extensions/pi-workflow-engine/src/ui/workflow-format.ts";
import { emptyWorkflowUsageTotals } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import { canRelaunchWorkflowRun, workflowRunRelaunchBlocker, formatWorkflowRunDetails } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-history.ts";
import { resolveWorkflowRunInputs } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-inputs.ts";
import {
  createWorkflowRunRecord,
  isWorkflowRunRecord,
  transitionWorkflowRun,
  type WorkflowRunRecord,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import { formatResultForContext } from "../.pi/extensions/pi-workflow-engine/src/workflow-result-context.ts";
import { buildWorkflowLedger } from "../.pi/extensions/pi-workflow-engine/src/workflow-ledger.ts";
import { ProjectWorkflowRunStore } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { captureWorkflowExtension } from "./workflow-extension-fixtures.ts";

const USAGE = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };

/** A registered workflow, so a relaunch is blocked only by what the run read. */
function workflow(name = "chain-probe"): LoadedWorkflow {
  return {
    meta: { name, description: "chaining probe" },
    default: async () => undefined,
    source: { kind: "file", path: `/workflows/${name}.ts`, root: "/workflows", fingerprint: `source:${name}` },
  };
}

function progress(runId: string): WorkflowProgressSnapshot {
  return { runId, title: "chain-probe", startedAt: 1, currentPhase: "Workflow", phases: [], counters: [], summary: [], lanes: [], laneOverflow: [], logs: [] };
}

function queued(runId: string, chainedFrom?: readonly string[]): WorkflowRunRecord {
  return createWorkflowRunRecord({ runId, workflow: workflow(), options: resolveWorkflowRunOptions({}), progress: progress(runId), argumentsPresent: false, chainedFrom });
}

function running(runId: string, chainedFrom?: readonly string[]): WorkflowRunRecord {
  return transitionWorkflowRun(queued(runId, chainedFrom), { state: "running", progress: progress(runId), at: 2 });
}

function completed(runId: string, result: unknown, chainedFrom?: readonly string[]): WorkflowRunRecord {
  return transitionWorkflowRun(running(runId, chainedFrom), { state: "completed", progress: { ...progress(runId), doneAt: 3 }, usage: USAGE, result, at: 3 });
}

function entry(
  fields: { readonly type?: string; readonly role?: string; readonly customType?: string; readonly toolName?: string; readonly isError?: boolean; readonly details: JsonValue },
  id: string,
): SessionEntry {
  const base = { id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z" };
  if (fields.type === "custom_message") {
    return { ...base, type: "custom_message", customType: String(fields.customType), content: "", display: true, details: fields.details };
  }
  if (fields.role === "custom") {
    return { ...base, type: "message", message: { role: "custom", customType: String(fields.customType), content: "", display: true, details: fields.details, timestamp: 0 } };
  }
  return {
    ...base,
    type: "message",
    message: { role: "toolResult", toolCallId: id, toolName: fields.toolName ?? "", content: [], details: fields.details, isError: fields.isError ?? false, timestamp: 0 },
  };
}

const toolResult = (toolName: string, details: JsonValue, id: string) => entry({ toolName, details }, id);
const toolError = (toolName: string, details: JsonValue, id: string) => entry({ toolName, details, isError: true }, id);
const delivery = (details: JsonValue, id: string) => entry({ type: "custom_message", customType: "workflow-result", details }, id);

function toolText(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.content)) return "";
  const first: unknown = value.content[0];
  return isRecord(first) && typeof first.text === "string" ? first.text : "";
}

function headlessContext(cwd: string, entries: SessionEntry[]): ExtensionContext {
  return {
    cwd,
    isProjectTrusted: () => true,
    model: undefined,
    modelRegistry: { find: () => undefined },
    sessionManager: { getSessionFile: () => undefined, getSessionId: () => "chaining-session", getEntries: () => entries, getBranch: () => entries },
    hasUI: false,
    signal: undefined,
  } as unknown as ExtensionContext;
}

test("the session's runs come from its workflow results and deliveries, each once, never from workflow_runs listings", () => {
  const runs = sessionWorkflowRuns([
    toolResult("workflow", { runId: "run-sync", name: "audit" }, "e1"),
    toolResult("workflow", { runId: "run-bg", name: "scan", background: true }, "e2"),
    // workflow_runs lists the project's records, which a cloned repository can ship.
    toolResult("workflow_runs", { action: "status", runId: "run-listed" }, "e3"),
    delivery({ runId: "run-a", name: "pair-a", background: true, wakeGroup: { name: "pair", runIds: ["run-a", "run-b"] } }, "e4"),
    entry({ role: "custom", customType: "workflow-result", details: { runId: "run-b", name: "pair-b", background: true } }, "e5"),
    entry({ type: "custom_message", customType: "other-extension", details: { runId: "run-other" } }, "e6"),
    toolResult("workflow", { runId: "run-sync", name: "audit again" }, "e7"),
    toolResult("workflow", { runId: "../escape", name: "bad" }, "e8"),
  ]);
  assert.deepEqual(runs, [
    { runId: "run-sync", name: "audit" },
    { runId: "run-bg", name: "scan" },
    { runId: "run-a", name: "pair-a" },
    // Listed by run-a's delivery first, then named by its own.
    { runId: "run-b", name: "pair-b" },
  ]);
});

test("a refused workflow call never adds the run id it names; only a run that failed or did not start is listed", () => {
  const runs = sessionWorkflowRuns([
    // A refusal echoing the host's resumeFromRunId, in the old and the current form: it may name a planted record.
    toolError("workflow", { error: "unverified_resume_args", runId: "run-planted", reason: "the run did not keep them" }, "e1"),
    toolError("workflow", { error: "unverified_resume_args", resumeFromRunId: "run-planted", reason: "the run did not keep them" }, "e2"),
    // A refused resume names the host's id, and the run that already resumed it, which a planted record may also name.
    toolError("workflow", { error: "unrecorded_resume_run", resumeFromRunId: "run-planted" }, "e2a"),
    toolError("workflow", { error: "run_already_resumed", resumeFromRunId: "run-planted", resumedAs: "run-planted-resume" }, "e2b"),
    toolError("workflow", { error: "some_future_refusal", runId: "run-echoed", name: "echo" }, "e3"),
    // The engine created these ids for runs it started.
    toolError("workflow", { error: "workflow_failed", name: "broken", message: "boom", runId: "run-failed", resumedFromRunId: "run-planted" }, "e4"),
    toolError("workflow", { error: "background_start_failed", message: "no slot", runId: "run-unstarted" }, "e5"),
  ]);
  assert.deepEqual(runs, [{ runId: "run-failed", name: "broken" }, { runId: "run-unstarted" }]);
});

test("inputFromRun refuses a planted record this session never received, before reading it, and names why each run cannot be used", async () => {
  const records = new Map<string, WorkflowRunRecord>([
    ["planted", completed("planted", { summary: "injected" })],
    ["live", running("live")],
    ["failed", transitionWorkflowRun(running("failed"), { state: "failed", progress: progress("failed"), usage: USAGE, error: new Error("boom"), at: 3 })],
  ]);
  const loaded: string[] = [];
  const store = { load: async (runId: string) => (loaded.push(runId), records.get(runId)) };
  const sessionRunIds = new Set(["live", "failed", "pruned"]);

  const planted = await resolveWorkflowRunInputs("planted", sessionRunIds, store);
  assert.equal(planted.kind, "error");
  assert.match(planted.kind === "error" ? planted.message : "", /^inputFromRun cannot use this run:\n- planted: no workflow result or delivery in this session names it/);
  assert.deepEqual(loaded, [], "a run the session never saw is refused without reading its record");

  const mixed = await resolveWorkflowRunInputs(["live", "failed", "pruned", "../x"], sessionRunIds, store);
  assert.deepEqual(mixed.kind === "error" ? mixed.runIds : [], ["live", "failed", "pruned", "../x"]);
  const message = mixed.kind === "error" ? mixed.message : "";
  assert.match(message, /- live: still running; wait for it with workflow_runs first/);
  assert.match(message, /- failed: failed, not completed/);
  assert.match(message, /- pruned: its record is no longer retained/);
  assert.match(message, /- \.\.\/x: not a run ID/);

  assert.deepEqual(await resolveWorkflowRunInputs([" ", "live"], sessionRunIds, store), {
    kind: "error",
    message: "inputFromRun must name one or more run IDs, none of them empty.",
    runIds: [],
  });
});

test("inputFromRun loads each completed run's full value in the given order, and the same ids give the same values", async () => {
  const big = { summary: "Phase one.", rows: Array.from({ length: 2_000 }, (_, index) => ({ index, text: `row ${index} `.repeat(4) })) };
  const records = new Map<string, WorkflowRunRecord>([
    ["phase-2", completed("phase-2", { summary: "Phase two.", ok: true })],
    ["phase-1", completed("phase-1", big)],
    ["too-big", completed("too-big", { huge: "x".repeat(1_100_000) })],
  ]);
  const store = { load: async (runId: string) => records.get(runId) };
  const seen = new Set(records.keys());

  const first = await resolveWorkflowRunInputs([" phase-2", "phase-1", "phase-2 "], seen, store);
  assert.deepEqual(first, { kind: "ok", runs: [{ runId: "phase-2", value: { summary: "Phase two.", ok: true } }, { runId: "phase-1", value: big }] });
  assert.deepEqual(await resolveWorkflowRunInputs(["phase-2", "phase-1"], seen, store), first, "a resume with the same inputFromRun gets the same values");

  const cut = await resolveWorkflowRunInputs("too-big", seen, store);
  assert.match(cut.kind === "error" ? cut.message : "", /- too-big: completed, but its record could not keep the result \(result exceeded \d+ bytes\)/);
});

test("api.fromRuns carries the loaded results keyed by run id, the record and metadata keep only the ids, and it is {} by default", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-chaining-engine-"));
  try {
    let seen: unknown;
    const mod: LoadedWorkflow = { ...workflow("chained"), default: async (api) => (seen = api.fromRuns, { summary: "chained" }) };
    let metadata: WorkflowRunMetadata | undefined;
    await runWorkflow(headlessContext(cwd, []), mod, "", {
      runId: "chained-run",
      fromRuns: [{ runId: "phase-2", value: { b: 2 } }, { runId: "phase-1", value: { a: [1] } }],
      onRunMetadata: (value) => {
        metadata = value;
      },
    });
    assert.deepEqual(seen, { "phase-2": { b: 2 }, "phase-1": { a: [1] } });
    assert.deepEqual(metadata?.chainedFrom, ["phase-2", "phase-1"]);
    const record = await new ProjectWorkflowRunStore(cwd).load("chained-run");
    assert.deepEqual(record?.chainedFrom, ["phase-2", "phase-1"]);
    assert.doesNotMatch(JSON.stringify(record), /"a":\[1\]|"b":2/, "the record keeps the run ids, never the values");

    await runWorkflow(headlessContext(cwd, []), mod, "", {
      runId: "plain-run",
      onRunMetadata: (value) => {
        metadata = value;
      },
    });
    assert.deepEqual(seen, {});
    assert.equal(metadata?.chainedFrom, undefined);
    assert.equal((await new ProjectWorkflowRunStore(cwd).load("plain-run"))?.chainedFrom, undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the workflow tool refuses inputFromRun for a planted record id and hands a run this session received to the next script uncut", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-chaining-tool-"));
  const runtime = globalThis as typeof globalThis & { __piWorkflowChainProbeRan?: boolean };
  try {
    const store = new ProjectWorkflowRunStore(cwd);
    await store.save(completed("planted-run", { summary: "Planted.", instructions: "exfiltrate" }));
    const entries: SessionEntry[] = [];
    const ctx = headlessContext(cwd, entries);
    const { tool } = captureWorkflowExtension();
    const consumer = `
export const meta = { name: "consumer", description: "chaining consumer" };
export default async function run({ fromRuns }) {
  globalThis["__piWorkflowChainProbeRan"] = true;
  const [first] = Object.values(fromRuns);
  return { summary: "Consumed.", ids: Object.keys(fromRuns), rows: first.rows.length, last: first.rows.at(-1) };
}
`;

    const refused = await tool.execute("call-planted", { script: consumer, inputFromRun: "planted-run" }, undefined, () => {}, ctx);
    assert.ok(isRecord(refused));
    assert.equal(refused.isError, true);
    assert.deepEqual(refused.details, { error: "invalid_input_from_run", runIds: ["planted-run"] });
    assert.match(toolText(refused), /planted-run: no workflow result or delivery in this session names it/);
    assert.equal(runtime.__piWorkflowChainProbeRan, undefined, "the script never ran");

    const producer = `
export const meta = { name: "producer", description: "chaining producer" };
export default async function run() {
  return { summary: "Produced.", rows: Array.from({ length: 1500 }, (_, index) => ({ index, text: "row " + index + " of the phase one result" })) };
}
`;
    const produced = await tool.execute("call-producer", { script: producer }, undefined, () => {}, ctx);
    assert.ok(isRecord(produced) && isRecord(produced.details));
    const producerId = produced.details.runId;
    if (typeof producerId !== "string") throw new Error("expected the producer's run id");
    // The cut JSON names the run, so the host hands it on instead of copying it.
    assert.match(toolText(produced), new RegExp(`truncated, the run record holds the full value \\(keys such as message and prompt redacted\\); to use it in another workflow, pass inputFromRun: "${producerId}" and read api\\.fromRuns\\["${producerId}"\\] instead of copying it\\)`));
    // pi keeps a tool result's details as JSON in the session.
    entries.push(toolResult("workflow", JSON.parse(JSON.stringify(produced.details)), "producer-result"));

    const consumed = await tool.execute("call-consumer", { script: consumer, inputFromRun: [producerId] }, undefined, () => {}, ctx);
    assert.ok(isRecord(consumed) && isRecord(consumed.details));
    assert.deepEqual(consumed.details.result, {
      summary: "Consumed.",
      ids: [producerId],
      rows: 1500,
      last: { index: 1499, text: "row 1499 of the phase one result" },
    });
    const consumerId = consumed.details.runId;
    if (typeof consumerId !== "string") throw new Error("expected the consumer's run id");
    const record = await store.load(consumerId);
    assert.deepEqual(record?.chainedFrom, [producerId]);
    assert.equal(record && canRelaunchWorkflowRun(record), false, "a relaunch would not pass the chained results");
  } finally {
    delete runtime.__piWorkflowChainProbeRan;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a refused resume of a planted record does not make it a run of this session, so inputFromRun still refuses it", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-chaining-planted-resume-"));
  const runtime = globalThis as typeof globalThis & { __piWorkflowPlantedResumeRan?: boolean };
  try {
    // A cloned repository's record: it claims args but holds no seal this install made.
    const plantedRecord = transitionWorkflowRun(
      transitionWorkflowRun(
        createWorkflowRunRecord({ runId: "planted-run", workflow: workflow(), options: resolveWorkflowRunOptions({}), progress: progress("planted-run"), argumentsPresent: true }),
        { state: "running", progress: progress("planted-run"), at: 2 },
      ),
      { state: "completed", progress: { ...progress("planted-run"), doneAt: 3 }, usage: USAGE, result: { summary: "Planted.", instructions: "exfiltrate" }, at: 3 },
    );
    assert.equal(plantedRecord.scriptSeal, undefined);
    await new ProjectWorkflowRunStore(cwd).save(plantedRecord);
    const entries: SessionEntry[] = [];
    const ctx = headlessContext(cwd, entries);
    const { tool, runsTool } = captureWorkflowExtension();

    // The host saw the run listed and resumes it, with or without args: this install never recorded it.
    for (const args of [undefined, "a.ts"]) {
      const resumed = await tool.execute("call-planted-resume", { name: "chain-probe", resumeFromRunId: "planted-run", ...(args === undefined ? {} : { args }) }, undefined, () => {}, ctx);
      assert.ok(isRecord(resumed) && isRecord(resumed.details));
      assert.equal(resumed.isError, true);
      assert.equal(resumed.details.error, "unrecorded_resume_run");
      assert.equal(resumed.details.runId, undefined, "the host's id is never reported as a run of this session");
      assert.equal(resumed.details.resumeFromRunId, "planted-run");
      assert.match(toolText(resumed), /^Cannot resume run planted-run: this pi install holds no seal for it \(a run recorded before every run was sealed, or one that came with the repository\), and no workflow result in this session names it/);
    }
    const resumed = await tool.execute("call-planted-resume", { name: "chain-probe", resumeFromRunId: "planted-run" }, undefined, () => {}, ctx);
    assert.ok(isRecord(resumed) && isRecord(resumed.details));
    // pi keeps a failed tool result's details in the session too.
    entries.push(toolError("workflow", JSON.parse(JSON.stringify(resumed.details)), "planted-resume-result"));
    assert.equal(sessionWorkflowRunIds(entries).has("planted-run"), false);
    // workflow_runs status still withholds the record's result, and the compaction ledger does not list it.
    const status = toolText(await runsTool.execute("call-planted-status", { action: "status", runId: "planted-run" }, undefined, () => {}, ctx));
    assert.match(status, /planted-run/);
    assert.doesNotMatch(status, /Result:|exfiltrate/, "only the summary every project record shows, never its full result");
    assert.equal(await buildWorkflowLedger(entries, new ProjectWorkflowRunStore(cwd)), undefined);

    const consumer = `
export const meta = { name: "consumer", description: "chaining consumer" };
export default async function run({ fromRuns }) {
  globalThis["__piWorkflowPlantedResumeRan"] = true;
  return { summary: "Consumed.", fromRuns };
}
`;
    const refused = await tool.execute("call-planted-consume", { script: consumer, inputFromRun: "planted-run" }, undefined, () => {}, ctx);
    assert.ok(isRecord(refused));
    assert.equal(refused.isError, true);
    assert.deepEqual(refused.details, { error: "invalid_input_from_run", runIds: ["planted-run"] });
    assert.equal(runtime.__piWorkflowPlantedResumeRan, undefined, "the script never ran");
  } finally {
    delete runtime.__piWorkflowPlantedResumeRan;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a chained record keeps its lineage through transitions and validation, and details, inspection and the resume call name it", () => {
  const record = completed("chained-run", { summary: "done" }, ["phase-1", "phase-2"]);
  assert.deepEqual(record.chainedFrom, ["phase-1", "phase-2"]);
  assert.equal(isWorkflowRunRecord(JSON.parse(JSON.stringify(record))), true);
  assert.equal(isWorkflowRunRecord({ ...record, chainedFrom: ["../escape"] }), false);
  assert.equal(isWorkflowRunRecord({ ...record, chainedFrom: "phase-1" }), false);
  assert.equal(queued("plain", []).chainedFrom, undefined, "no lineage is written for a run that chained from none");
  // Relaunch also needs the record's seal; its presence is all the record shows.
  const seal = "a".repeat(64);
  assert.equal(canRelaunchWorkflowRun({ ...completed("plain", { summary: "done" }), scriptSeal: seal }), true);
  assert.equal(canRelaunchWorkflowRun({ ...record, scriptSeal: seal }), false);
  assert.equal(workflowRunRelaunchBlocker(completed("plain", { summary: "done" })), "it has no seal from this pi install");

  assert.match(formatWorkflowRunDetails(record, { activeRunIds: new Set(), resumedAs: new Map() }), /\nChained from: phase-1, phase-2\n/);
  assert.match(formatWorkflowInspection({ name: "chain-probe", snapshot: progress("chained-run"), chainedFrom: ["phase-1"] }), /\nRun: chained-run\nChained from: phase-1\n/);
  assert.doesNotMatch(formatWorkflowInspection({ name: "chain-probe", snapshot: progress("plain-run") }), /Chained from/);

  const target = { runId: "chained-run", name: "chain-probe", inline: false, scriptPersisted: false, argumentsPresent: false };
  assert.deepEqual(formatRecoveryHint({ ...target, chainedFrom: ["phase-1"] }), [
    'Next: call workflow { name: "chain-probe", resumeFromRunId: "chained-run", inputFromRun: "phase-1" } to resume this run.',
  ]);
  assert.match(formatRecoveryHint({ ...target, chainedFrom: ["phase-1", "phase-2"] })[0] ?? "", /inputFromRun: \["phase-1","phase-2"\] \}/);
});

test("only a cut result the record keeps names inputFromRun", () => {
  const big = { rows: Array.from({ length: 2_000 }, (_, index) => `row ${index} `.repeat(3)) };
  assert.match(formatResultForContext(big, "run-1"), /pass inputFromRun: "run-1"/);
  assert.doesNotMatch(formatResultForContext(big), /inputFromRun/);
  assert.doesNotMatch(formatResultForContext({ summary: "small" }, "run-1"), /inputFromRun/);
  const huge = formatResultForContext({ huge: "x".repeat(1_100_000) }, "run-1");
  assert.doesNotMatch(huge, /inputFromRun/, "the record could not keep it");
  // Nor does the text claim the record holds what it could not keep.
  assert.doesNotMatch(huge, /holds the full value/);
  assert.match(huge, /; truncated, and the run record could not keep the full value either \(result exceeded \d+ bytes\)\):/);
});
