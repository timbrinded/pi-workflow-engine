import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isExistingPathError, isMissingPathError } from "./filesystem-error.ts";

/**
 * The per-install key that seals inline run scripts, in pi's agent directory. It lives outside every
 * project, so a repository can ship run records and scripts but never a seal this install accepts.
 */
export const WORKFLOW_RUN_SEAL_KEY_FILE = "workflow-run-seal.key";

const KEY_BYTES = 32;
const HEX_256 = /^[0-9a-f]{64}$/;

/** Whether `value` has a seal's shape; only {@link verifyWorkflowRunScriptSeal} says whether it is genuine. */
export function isWorkflowRunScriptSeal(value: unknown): value is string {
  return typeof value === "string" && HEX_256.test(value);
}

/**
 * What a run's seal covers: the run and the source that ran and, for a run whose args were kept beside its
 * record, their digest. A run without kept args seals the original input, so every seal made before args
 * were kept still verifies.
 */
export interface WorkflowRunSealInput {
  readonly runId: string;
  readonly sourceFingerprint: string;
  readonly argsDigest?: string;
}

/** What a run record's seal covers when its source has `sourceFingerprint`: every check builds it here. */
export function workflowRunSealInput(
  record: { readonly runId: string; readonly argsDigest?: string },
  sourceFingerprint: string,
): WorkflowRunSealInput {
  return { runId: record.runId, sourceFingerprint, argsDigest: record.argsDigest };
}

/** Marks the seal input that covers args; a run id never holds `:`, so no args-less input reads as one. */
const ARGS_SEAL_INPUT_VERSION = "v2";

/** The seal a run record carries for what a relaunch runs again, creating this install's key on first use. */
export async function sealWorkflowRunScript(
  input: WorkflowRunSealInput,
  agentDir: string = getAgentDir(),
): Promise<string> {
  const path = join(agentDir, WORKFLOW_RUN_SEAL_KEY_FILE);
  return runSeal((await readSealKey(path)) ?? (await createSealKey(agentDir, path)), input);
}

/** Whether this install sealed `input`. Never creates a key: without one, nothing was sealed here. */
export async function verifyWorkflowRunScriptSeal(
  input: WorkflowRunSealInput,
  seal: string,
  agentDir: string = getAgentDir(),
): Promise<boolean> {
  if (!isWorkflowRunScriptSeal(seal)) return false;
  const key = await readSealKey(join(agentDir, WORKFLOW_RUN_SEAL_KEY_FILE));
  if (key === undefined) return false;
  return timingSafeEqual(Buffer.from(runSeal(key, input), "hex"), Buffer.from(seal, "hex"));
}

function runSeal(key: Buffer, { runId, sourceFingerprint, argsDigest }: WorkflowRunSealInput): string {
  const sealed = argsDigest === undefined
    ? `${runId}\0${sourceFingerprint}`
    : `${ARGS_SEAL_INPUT_VERSION}:${runId}\0${sourceFingerprint}\0${argsDigest}`;
  return createHmac("sha256", key).update(sealed).digest("hex");
}

async function readSealKey(path: string): Promise<Buffer | undefined> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
  const hex = content.trim();
  if (!HEX_256.test(hex)) {
    throw new Error(`workflow run seal key ${path} is malformed; delete it to create a new one, which retires every existing seal`);
  }
  return Buffer.from(hex, "hex");
}

/**
 * Publish a new key with an exclusive hard link from a complete temporary file, so a concurrent reader
 * never sees a partial key. When another process published one first, its key wins and is read back.
 */
async function createSealKey(agentDir: string, path: string): Promise<Buffer> {
  await mkdir(agentDir, { recursive: true });
  const key = randomBytes(KEY_BYTES);
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${key.toString("hex")}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await link(temporaryPath, path);
    return key;
  } catch (error) {
    if (!isExistingPathError(error)) throw error;
    const existing = await readSealKey(path);
    if (existing === undefined) throw error;
    return existing;
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}
