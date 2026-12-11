import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensureWorkflowRunsDir, validateWorkflowRunId, WORKFLOW_RUNS_DIR } from "./journal.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import { workflowRunArgsFile, type WorkflowRunRecord } from "./workflow-run-record.ts";
import { verifyWorkflowRunScriptSeal, workflowRunSealInput } from "./workflow-run-seal.ts";
import { ProjectWorkflowRunStore, type WorkflowRunStore } from "./workflow-run-store.ts";

/** The args a relaunch or resume of a run passes again: none, the run's own, or why they cannot be trusted. */
export type KeptWorkflowRunArgs =
  | { readonly kind: "none" }
  | { readonly kind: "sealed"; readonly input: unknown }
  | { readonly kind: "unverified"; readonly reason: string };

export function workflowRunArgsPath(cwd: string, runId: string): string {
  return join(cwd, WORKFLOW_RUNS_DIR, workflowRunArgsFile(validateWorkflowRunId(runId)));
}

/**
 * Persist a run's args beside its record, which never holds them since they steer every prompt. This adds no new
 * exposure: pi's session transcript already holds them as the tool call's arguments or the command line. Returns
 * the file's digest, which the record keeps and the run's seal covers.
 */
export async function persistWorkflowRunArgs(cwd: string, runId: string, input: unknown): Promise<string> {
  const content = JSON.stringify(input);
  if (content === undefined) throw new Error("the args have no JSON form");
  const path = workflowRunArgsPath(cwd, runId);
  await ensureWorkflowRunsDir(dirname(path));
  await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
  return argsDigest(content);
}

/**
 * A run's args as a relaunch or resume passes them again, read only from the file this install sealed: the seal
 * must cover the record's digest and the file must still hash to it, since a repository can ship a record and an
 * args file of its own. `none` when the run had no args; a reason, worded after "its args", when they cannot be used.
 */
export async function readSealedWorkflowRunArgs(cwd: string, record: WorkflowRunRecord): Promise<KeptWorkflowRunArgs> {
  const { argumentsPresent } = record.options;
  if (argumentsPresent === false) return { kind: "none" };
  const { runId, argsDigest: digest, scriptSeal } = record;
  const sourceFingerprint = record.workflow.sourceFingerprint;
  if (digest === undefined || scriptSeal === undefined || sourceFingerprint === undefined) {
    return { kind: "unverified", reason: argumentsPresent === undefined ? "its record does not say whether it had any" : "the run did not keep them" };
  }
  try {
    if (!(await verifyWorkflowRunScriptSeal(workflowRunSealInput(record, sourceFingerprint), scriptSeal))) {
      return { kind: "unverified", reason: "this pi install did not seal them" };
    }
  } catch (error) {
    return { kind: "unverified", reason: `their seal could not be checked: ${unknownErrorMessage(error)}` };
  }
  const file = join(WORKFLOW_RUNS_DIR, workflowRunArgsFile(runId));
  let content: string;
  try {
    content = await readFile(workflowRunArgsPath(cwd, runId), "utf8");
  } catch {
    return { kind: "unverified", reason: `their file ${file} is unavailable` };
  }
  // The digest pins the engine's own write, so the content parses.
  if (argsDigest(content) !== digest) return { kind: "unverified", reason: `their file ${file} changed since the run` };
  return { kind: "sealed", input: JSON.parse(content) };
}

/**
 * The args a `workflow` tool resume of `runId` reuses when the call passes none. `none` when that run had none, or
 * left no record to say, so the resume runs without args.
 */
export async function loadResumeArgs(
  cwd: string,
  runId: string,
  store: WorkflowRunStore = new ProjectWorkflowRunStore(cwd),
): Promise<KeptWorkflowRunArgs> {
  const record = await store.load(runId).catch(() => undefined);
  return record === undefined ? { kind: "none" } : await readSealedWorkflowRunArgs(cwd, record);
}

function argsDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
