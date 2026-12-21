import { randomUUID } from "node:crypto";
import { readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { inlineScriptFingerprint } from "./inline-workflow.ts";
import { ensureWorkflowRunsDir, validateWorkflowRunId, WORKFLOW_RUNS_DIR } from "./journal.ts";
import type { WorkflowProgressSnapshot } from "./progress-types.ts";
import {
  dropUnknownRunRecordVocabulary,
  isWorkflowRunPatchFile,
  isWorkflowRunRecord,
  transitionWorkflowRun,
  updateWorkflowRunProgress,
  WORKFLOW_RUN_ARGS_SUFFIX,
  WORKFLOW_RUN_SCRIPT_SUFFIX,
  workflowRunScriptFile,
  type WorkflowRunRecord,
  type WorkflowRunState,
  type WorkflowRunTransition,
} from "./workflow-run-record.ts";
import { verifyWorkflowRunScriptSeal, workflowRunSealInput } from "./workflow-run-seal.ts";

export const WORKFLOW_RUN_RECORD_KEEP = 50;
export const WORKFLOW_RUN_RECORD_SUFFIX = ".run.json";

const MAX_RECORD_BYTES = 4 << 20;

export interface WorkflowRunStore {
  save(record: WorkflowRunRecord): Promise<void>;
  load(runId: string): Promise<WorkflowRunRecord | undefined>;
  list(): Promise<WorkflowRunRecord[]>;
  prune(keep?: number): Promise<void>;
}

export class ProjectWorkflowRunStore implements WorkflowRunStore {
  constructor(private readonly cwd: string) {}

  async save(record: WorkflowRunRecord): Promise<void> {
    const path = workflowRunRecordPath(this.cwd, record.runId);
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const content = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(content) > MAX_RECORD_BYTES) {
      throw new Error(`Workflow run record exceeded ${MAX_RECORD_BYTES} bytes.`);
    }
    await ensureWorkflowRunsDir(dirname(path));
    try {
      await writeFile(temporaryPath, content, { encoding: "utf8", mode: 0o600 });
      await rename(temporaryPath, path);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async load(runId: string): Promise<WorkflowRunRecord | undefined> {
    return await loadWorkflowRunRecord(workflowRunRecordPath(this.cwd, runId));
  }

  async list(): Promise<WorkflowRunRecord[]> {
    const records = await Promise.all((await this.recordPaths()).map(loadWorkflowRunRecord));
    return records
      .filter((record): record is WorkflowRunRecord => record !== undefined)
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  async prune(keep = WORKFLOW_RUN_RECORD_KEEP): Promise<void> {
    const candidates = await Promise.all(
      (await this.recordPaths()).map(async (path) => {
        try {
          const info = await stat(path);
          return { path, mtimeMs: info.mtimeMs };
        } catch {
          return undefined;
        }
      }),
    );
    const stale = candidates
      .filter((entry): entry is { readonly path: string; readonly mtimeMs: number } => entry !== undefined)
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
      .slice(Math.max(0, keep));
    // A pruned record takes its persisted script, args and salvaged patches with it: they are only ever reached
    // through their record.
    const files = stale.length === 0 ? [] : await this.runFiles();
    const paths = stale.flatMap((entry) => {
      const base = entry.path.slice(0, -WORKFLOW_RUN_RECORD_SUFFIX.length);
      const runId = basename(base);
      const patches = files.filter((file) => isWorkflowRunPatchFile(runId, file)).map((file) => join(dirname(base), file));
      return [entry.path, `${base}${WORKFLOW_RUN_SCRIPT_SUFFIX}`, `${base}${WORKFLOW_RUN_ARGS_SUFFIX}`, ...patches];
    });
    await Promise.all(paths.map((path) => rm(path, { force: true }).catch(() => undefined)));
  }

  /** File names in the runs directory; empty when it cannot be read. */
  private async runFiles(): Promise<string[]> {
    try {
      return await readdir(join(this.cwd, WORKFLOW_RUNS_DIR));
    } catch {
      return [];
    }
  }

  /** Record file paths in the runs directory; empty when the directory cannot be read. */
  private async recordPaths(): Promise<string[]> {
    const dir = join(this.cwd, WORKFLOW_RUNS_DIR);
    return (await this.runFiles()).filter((file) => file.endsWith(WORKFLOW_RUN_RECORD_SUFFIX)).map((file) => join(dir, file));
  }
}

/** Owns one run record and coalesces progress writes while a prior atomic save is in flight. */
export class DurableWorkflowRun {
  private record: WorkflowRunRecord;
  private pending: WorkflowRunRecord | undefined;
  private draining: Promise<void> | undefined;
  private writeFailure: unknown;
  private writeFailed = false;

  constructor(
    private readonly store: WorkflowRunStore,
    initial: WorkflowRunRecord,
    private readonly onWriteFailure?: (error: unknown) => void,
  ) {
    this.record = initial;
    this.queue(initial);
  }

  get state(): WorkflowRunState {
    return this.record.state;
  }

  /** Ignored once the run ended or paused: the saved record is then others' to change, as by a user's stop. */
  updateProgress(progress: WorkflowProgressSnapshot, at = Date.now()): void {
    if (this.record.state !== "queued" && this.record.state !== "running") return;
    this.record = updateWorkflowRunProgress(this.record, progress, at);
    this.queue(this.record);
  }

  transition(transition: WorkflowRunTransition): void {
    this.record = transitionWorkflowRun(this.record, transition);
    this.queue(this.record);
  }

  async flush(): Promise<void> {
    while (this.draining) await this.draining;
    if (this.writeFailed) throw this.writeFailure;
  }

  private queue(record: WorkflowRunRecord): void {
    this.pending = record;
    if (this.draining) return;
    this.draining = this.drain().finally(() => {
      this.draining = undefined;
      if (this.pending) this.queue(this.pending);
    });
  }

  private async drain(): Promise<void> {
    while (this.pending) {
      const next = this.pending;
      this.pending = undefined;
      try {
        await this.store.save(next);
      } catch (error) {
        this.writeFailed = true;
        this.writeFailure = error;
        try {
          this.onWriteFailure?.(error);
        } catch {
          // Persistence observers must not create an unhandled rejection.
        }
      }
    }
  }
}

export function workflowRunRecordPath(cwd: string, runId: string): string {
  return join(cwd, WORKFLOW_RUNS_DIR, `${validateWorkflowRunId(runId)}${WORKFLOW_RUN_RECORD_SUFFIX}`);
}

export function workflowRunScriptPath(cwd: string, runId: string): string {
  return join(cwd, WORKFLOW_RUNS_DIR, workflowRunScriptFile(validateWorkflowRunId(runId)));
}

/**
 * Persist an inline run's script beside its record, which redacts prompts and so cannot hold it. This
 * adds no new exposure: pi's session transcript already holds the script as the tool call's arguments.
 */
export async function persistWorkflowRunScript(cwd: string, runId: string, source: string): Promise<string> {
  const path = workflowRunScriptPath(cwd, runId);
  await ensureWorkflowRunsDir(dirname(path));
  await writeFile(path, source, { encoding: "utf8", mode: 0o600 });
  return path;
}

export async function readWorkflowRunScript(cwd: string, runId: string): Promise<string> {
  return await readFile(workflowRunScriptPath(cwd, runId), "utf8");
}

/** An inline run's persisted script as {@link readSealedWorkflowRunScript} finds it. */
export type SealedWorkflowRunScript =
  /** This install sealed the run, and the file still hashes to the sealed fingerprint. */
  | { readonly kind: "sealed"; readonly source: string; readonly fingerprint: string }
  /** No seal of this install covers the run: the record and script may have come with the repository. */
  | { readonly kind: "unsealed" }
  /** This install sealed the run, but the file changed since, as fixing a script error does. */
  | { readonly kind: "changed" }
  /** This install sealed the run, but the file cannot be read. */
  | { readonly kind: "unavailable"; readonly error: unknown };

/**
 * An inline run's persisted script, read only after the record's seal verifies under this install's key and
 * returned only while it still hashes to the sealed fingerprint: a repository can ship a record and script of
 * its own. An error checking the seal, such as a malformed key, propagates.
 */
export async function readSealedWorkflowRunScript(cwd: string, record: WorkflowRunRecord): Promise<SealedWorkflowRunScript> {
  const fingerprint = await sealedRecordFingerprint(record);
  if (fingerprint === undefined) return { kind: "unsealed" };
  let source: string;
  try {
    source = await readWorkflowRunScript(cwd, record.runId);
  } catch (error) {
    return { kind: "unavailable", error };
  }
  return inlineScriptFingerprint(source) === fingerprint ? { kind: "sealed", source, fingerprint } : { kind: "changed" };
}

/**
 * Whether this install recorded the run: the record's seal verifies under this install's key. A repository can
 * ship records of its own, but never a seal this install accepts. A seal that cannot be checked, such as under a
 * malformed key, reads as none.
 */
export async function isSealedByThisInstall(record: WorkflowRunRecord): Promise<boolean> {
  try {
    return (await sealedRecordFingerprint(record)) !== undefined;
  } catch {
    return false;
  }
}

/** The source fingerprint the record's seal covers, once that seal verifies; an error checking it propagates. */
async function sealedRecordFingerprint(record: WorkflowRunRecord): Promise<string | undefined> {
  const fingerprint = record.workflow.sourceFingerprint;
  if (fingerprint === undefined || record.scriptSeal === undefined) return undefined;
  return (await verifyWorkflowRunScriptSeal(workflowRunSealInput(record, fingerprint), record.scriptSeal)) ? fingerprint : undefined;
}

async function loadWorkflowRunRecord(path: string): Promise<WorkflowRunRecord | undefined> {
  try {
    const content = await readFile(path, "utf8");
    if (Buffer.byteLength(content) > MAX_RECORD_BYTES) return undefined;
    const parsed = JSON.parse(content) as unknown;
    dropUnknownRunRecordVocabulary(parsed);
    if (!isWorkflowRunRecord(parsed)) return undefined;
    const file = basename(path);
    const pathRunId = file.slice(0, -WORKFLOW_RUN_RECORD_SUFFIX.length);
    return parsed.runId === pathRunId ? parsed : undefined;
  } catch {
    return undefined;
  }
}
