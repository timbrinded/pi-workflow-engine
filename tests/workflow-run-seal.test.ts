import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { compileInlineWorkflow } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { resolveWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import {
  createWorkflowRunRecord,
  isWorkflowRunRecord,
  transitionWorkflowRun,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import {
  sealWorkflowRunScript,
  verifyWorkflowRunScriptSeal,
  WORKFLOW_RUN_SEAL_KEY_FILE,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-seal.ts";

test("seals bind a run id to a fingerprint under one private key that concurrent first uses agree on", async () => {
  const agentDir = join(await mkdtemp(join(tmpdir(), "pi-workflow-seal-")), "agent");
  const otherAgentDir = await mkdtemp(join(tmpdir(), "pi-workflow-seal-other-"));
  try {
    assert.equal(await verifyWorkflowRunScriptSeal({ runId: "run", sourceFingerprint: "source" }, "0".repeat(64), agentDir), false);
    await assert.rejects(() => stat(join(agentDir, WORKFLOW_RUN_SEAL_KEY_FILE)), "verifying never creates a key");

    const seals = await Promise.all(Array.from({ length: 8 }, () => sealWorkflowRunScript({ runId: "run", sourceFingerprint: "source" }, agentDir)));
    assert.equal(new Set(seals).size, 1, "every racer seals with the key that won");
    const seal = seals[0] ?? "";
    const key = join(agentDir, WORKFLOW_RUN_SEAL_KEY_FILE);
    assert.equal((await stat(key)).mode & 0o777, 0o600);
    assert.match(await readFile(key, "utf8"), /^[0-9a-f]{64}\n$/);

    assert.equal(await verifyWorkflowRunScriptSeal({ runId: "run", sourceFingerprint: "source" }, seal, agentDir), true);
    assert.equal(await verifyWorkflowRunScriptSeal({ runId: "other-run", sourceFingerprint: "source" }, seal, agentDir), false);
    assert.equal(await verifyWorkflowRunScriptSeal({ runId: "run", sourceFingerprint: "other-source" }, seal, agentDir), false);
    assert.equal(await verifyWorkflowRunScriptSeal({ runId: "run", sourceFingerprint: "source" }, seal.toUpperCase(), agentDir), false);
    assert.notEqual(await sealWorkflowRunScript({ runId: "run", sourceFingerprint: "source" }, otherAgentDir), seal, "another install's key seals differently");

    await writeFile(key, "not a key\n");
    await assert.rejects(sealWorkflowRunScript({ runId: "run", sourceFingerprint: "source" }, agentDir), /seal key .* is malformed/);
  } finally {
    await rm(join(agentDir, ".."), { recursive: true, force: true });
    await rm(otherAgentDir, { recursive: true, force: true });
  }
});

test("a run with kept args seals their digest too, while an args-less seal keeps the input every earlier seal covers", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-workflow-seal-args-"));
  try {
    const plain = await sealWorkflowRunScript({ runId: "run", sourceFingerprint: "source" }, agentDir);
    // Seals made before args were kept covered the run id and fingerprint alone; that input is unchanged.
    const key = Buffer.from((await readFile(join(agentDir, WORKFLOW_RUN_SEAL_KEY_FILE), "utf8")).trim(), "hex");
    assert.equal(plain, createHmac("sha256", key).update("run\0source").digest("hex"));

    const argsDigest = "d".repeat(64);
    const withArgs = await sealWorkflowRunScript({ runId: "run", sourceFingerprint: "source", argsDigest }, agentDir);
    assert.notEqual(withArgs, plain);
    assert.equal(await verifyWorkflowRunScriptSeal({ runId: "run", sourceFingerprint: "source", argsDigest }, withArgs, agentDir), true);
    // A record that drops or swaps the digest its seal covers fails, and an args-less seal covers no args.
    assert.equal(await verifyWorkflowRunScriptSeal({ runId: "run", sourceFingerprint: "source" }, withArgs, agentDir), false);
    assert.equal(await verifyWorkflowRunScriptSeal({ runId: "run", sourceFingerprint: "source", argsDigest: "e".repeat(64) }, withArgs, agentDir), false);
    assert.equal(await verifyWorkflowRunScriptSeal({ runId: "run", sourceFingerprint: "source", argsDigest }, plain, agentDir), false);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("a run record keeps its script seal through transitions and rejects a malformed or orphaned one", () => {
  const progress: WorkflowProgressSnapshot = {
    runId: "sealed-record",
    title: "sealed",
    startedAt: 1,
    currentPhase: "Workflow",
    phases: [],
    counters: [],
    summary: [],
    lanes: [],
    laneOverflow: [],
    logs: [],
  };
  const seal = "a".repeat(64);
  const queued = createWorkflowRunRecord({
    runId: "sealed-record",
    workflow: compileInlineWorkflow('export const meta = { name: "sealed", description: "" };\nexport default async function run() { return 1; }\n'),
    options: resolveWorkflowRunOptions({}, {}),
    progress,
    scriptPersisted: true,
    scriptSeal: seal,
  });
  const running = transitionWorkflowRun(queued, { state: "running", progress, at: 2 });

  assert.equal(running.scriptSeal, seal);
  assert.equal(isWorkflowRunRecord(JSON.parse(JSON.stringify(running))), true);
  assert.equal(isWorkflowRunRecord({ ...running, scriptSeal: "not-hex" }), false);
  assert.equal(isWorkflowRunRecord({ ...running, scriptFile: undefined }), false, "a seal needs the script it covers");

  // A seal may cover kept args alone, whose digest the record carries only for a run that had args.
  const withArgs = transitionWorkflowRun(createWorkflowRunRecord({
    runId: "sealed-record",
    workflow: compileInlineWorkflow('export const meta = { name: "sealed", description: "" };\nexport default async function run() { return 1; }\n'),
    options: resolveWorkflowRunOptions({}, {}),
    progress,
    argumentsPresent: true,
    scriptSeal: seal,
    argsDigest: "b".repeat(64),
  }), { state: "running", progress, at: 2 });
  assert.equal(withArgs.argsDigest, "b".repeat(64));
  assert.equal(isWorkflowRunRecord(JSON.parse(JSON.stringify(withArgs))), true);
  assert.equal(isWorkflowRunRecord({ ...withArgs, argsDigest: "not-hex" }), false);
  assert.equal(isWorkflowRunRecord({ ...withArgs, options: running.options }), false, "an args digest needs args");
  assert.equal(isWorkflowRunRecord({ ...withArgs, argsDigest: undefined }), false, "a seal needs what it covers");
});
