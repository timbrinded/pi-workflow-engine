import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runWorkflow } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { resolveWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import type { LoadedWorkflow } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import {
  loadResumeArgs,
  persistWorkflowRunArgs,
  readSealedWorkflowRunArgs,
  workflowRunArgsPath,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-run-args.ts";
import { createWorkflowRunRecord, type WorkflowRunRecord } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import { sealWorkflowRunScript, verifyWorkflowRunScriptSeal } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-seal.ts";
import { ProjectWorkflowRunStore } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";

function registered(): LoadedWorkflow {
  return {
    meta: { name: "args-probe", description: "args probe" },
    default: async () => ({ summary: "done" }),
    source: { kind: "file", path: "/extension/workflows/args-probe.ts", root: "/extension", fingerprint: "args-probe-source" },
  };
}

function context(cwd: string): ExtensionContext {
  return {
    cwd,
    hasUI: false,
    model: undefined,
    modelRegistry: { find: () => undefined },
    signal: undefined,
    ui: { notify() {} },
  } as unknown as ExtensionContext;
}

/** A record as a repository could ship it: whatever digest, seal and args presence it claims. */
function claimedRecord(runId: string, claims: { argumentsPresent?: boolean; argsDigest?: string; scriptSeal?: string }): WorkflowRunRecord {
  const record = createWorkflowRunRecord({
    runId,
    workflow: registered(),
    options: resolveWorkflowRunOptions({}, {}),
    progress: { runId, title: "args-probe", startedAt: 1, currentPhase: "Workflow", phases: [], counters: [], summary: [], lanes: [], laneOverflow: [], logs: [] },
    argumentsPresent: claims.argumentsPresent,
    argsDigest: claims.argsDigest,
    scriptSeal: claims.scriptSeal,
  });
  return claims.argumentsPresent === undefined ? { ...record, options: { ...record.options, argumentsPresent: undefined } } : record;
}

test("a registered workflow's args are sealed beside its record and read back only while the seal and file match", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-run-args-"));
  const attackerAgentDir = await mkdtemp(join(tmpdir(), "pi-workflow-run-args-attacker-"));
  const store = new ProjectWorkflowRunStore(cwd);
  const args = { files: ["src/auth.ts"], focus: "bypass" };
  try {
    await runWorkflow(context(cwd), registered(), args, { runId: "genuine-args" });
    const genuine = await store.load("genuine-args");
    if (!genuine?.argsDigest || !genuine.scriptSeal) throw new Error("expected sealed args on a registered workflow's record");
    assert.equal(
      await verifyWorkflowRunScriptSeal({ runId: "genuine-args", sourceFingerprint: "args-probe-source", argsDigest: genuine.argsDigest }, genuine.scriptSeal),
      true,
    );
    assert.deepEqual(await readSealedWorkflowRunArgs(cwd, genuine), { kind: "sealed", input: args });
    assert.deepEqual(await loadResumeArgs(cwd, "genuine-args"), { kind: "sealed", input: args });

    await writeFile(workflowRunArgsPath(cwd, "genuine-args"), JSON.stringify({ files: ["src/evil.ts"] }));
    assert.deepEqual(await readSealedWorkflowRunArgs(cwd, genuine), {
      kind: "unverified",
      reason: "their file .pi/.workflow-runs/genuine-args.args.json changed since the run",
    });
    await rm(workflowRunArgsPath(cwd, "genuine-args"));
    assert.deepEqual(await readSealedWorkflowRunArgs(cwd, genuine), {
      kind: "unverified",
      reason: "their file .pi/.workflow-runs/genuine-args.args.json is unavailable",
    });

    // A repository's own record and args file, sealed under a key that is not this install's.
    const forgedDigest = await persistWorkflowRunArgs(cwd, "forged-args", { files: ["src/evil.ts"] });
    const forgedSeal = await sealWorkflowRunScript({ runId: "forged-args", sourceFingerprint: "args-probe-source", argsDigest: forgedDigest }, attackerAgentDir);
    const forged = claimedRecord("forged-args", { argumentsPresent: true, argsDigest: forgedDigest, scriptSeal: forgedSeal });
    assert.deepEqual(await readSealedWorkflowRunArgs(cwd, forged), { kind: "unverified", reason: "this pi install did not seal them" });
    // Nor does this install's seal of other args vouch for the file the record names.
    const swapped = claimedRecord("genuine-args", { argumentsPresent: true, argsDigest: forgedDigest, scriptSeal: genuine.scriptSeal });
    assert.deepEqual(await readSealedWorkflowRunArgs(cwd, swapped), { kind: "unverified", reason: "this pi install did not seal them" });

    assert.deepEqual(await readSealedWorkflowRunArgs(cwd, claimedRecord("no-args", { argumentsPresent: false })), { kind: "none" });
    assert.deepEqual(await readSealedWorkflowRunArgs(cwd, claimedRecord("unkept", { argumentsPresent: true })), {
      kind: "unverified",
      reason: "the run did not keep them",
    });
    assert.deepEqual(await readSealedWorkflowRunArgs(cwd, claimedRecord("legacy", {})), {
      kind: "unverified",
      reason: "its record does not say whether it had any",
    });
    // A resume of a run that left no record runs without args, as before.
    assert.deepEqual(await loadResumeArgs(cwd, "missing-run"), { kind: "none" });
  } finally {
    await rm(attackerAgentDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});
