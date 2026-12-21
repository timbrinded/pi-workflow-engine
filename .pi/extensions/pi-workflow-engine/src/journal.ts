import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, appendFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentOptions } from "./types.ts";
import type { WorktreeBaseline } from "./worktree.ts";
import { canonicalizeIdentity } from "./identity-canonicalization.ts";
import { isExistingPathError } from "./filesystem-error.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import {
  callContextMismatchReason,
  isAgentResumeContext,
  isUnverifiedAgentResumeContext,
  resumeContextMismatchReason,
  type AgentResumeContext,
  type ResumeContextComparisonOptions,
  type UnverifiedAgentResumeContext,
} from "./resume-context.ts";

export const WORKFLOW_RUNS_DIR = join(".pi", ".workflow-runs");
export const WORKFLOW_JOURNAL_KEEP = 50;
/** Why a lookup that several prior entries match replays none of them. */
export const AMBIGUOUS_JOURNAL_MATCH_REASON = "multiple cached entries match this agent call";

/** Ignores everything in the runs directory, including this file, so user projects never commit run data. */
const WORKFLOW_RUNS_GITIGNORE = "*\n";

interface JournalEntryFields {
  readonly version: 2;
  readonly key: string;
  /** The call's label and phase, for a reader of the file: outside the key and identity, so replay ignores them. */
  readonly label?: string;
  readonly phase?: string;
  readonly result: unknown;
}

/**
 * A verified entry binds the repository state its call observed, so any resume replays it while that state
 * holds. An unverified entry (`replay: "unverified"`) binds only its call, so only a resume that trusts an
 * unchanged workspace replays it. Journals written before unverified entries existed have no `replay`.
 */
export type JournalEntryV2 =
  | (JournalEntryFields & { readonly replay?: "verified"; readonly identity: AgentResumeContext })
  | (JournalEntryFields & { readonly replay: "unverified"; readonly identity: UnverifiedAgentResumeContext });

/** What a lookup or record names its call by: an identity without a repository is unverified. */
export type JournalIdentity = AgentResumeContext | UnverifiedAgentResumeContext;

/** What a journal entry says about its call beyond the replay contract; see {@link JournalEntryV2.label}. */
export interface JournalEntryLabel {
  readonly label: string;
  readonly phase: string;
}

/** Parsed so journals written before effective-session identity can fail closed without aborting resume. */
export interface LegacyJournalEntryV2 {
  readonly version: 2;
  readonly key: string;
  readonly replay?: unknown;
  readonly result: unknown;
  readonly identity: unknown;
}

/** Parsed only so resume can explain why an older entry is not replayed. */
export interface LegacyJournalEntryV1 {
  readonly version?: 1;
  readonly key: string;
  readonly value: unknown;
  readonly context?: unknown;
}

export type JournalEntry = LegacyJournalEntryV2 | LegacyJournalEntryV1;

export type JournalLookup = { readonly hit: true; readonly value: unknown } | { readonly hit: false; readonly reason?: string };
export type JournalRecordResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

export type AgentJournalKeyCapture =
  | { readonly kind: "verified"; readonly key: string }
  | { readonly kind: "unverifiable"; readonly reason: string };

export interface WorkflowJournal {
  /** Whether the prior run journaled any call under `key`; without one, `lookup` misses whatever the identity. */
  has(key: string): boolean;
  /** A verified identity reads only the prior run's verified entries, an unverified one only its unverified entries. */
  lookup(key: string, identity: JournalIdentity, options?: ResumeContextComparisonOptions): JournalLookup;
  /** An unverified identity writes an unverified entry. */
  record(key: string, result: unknown, identity: JournalIdentity, label?: JournalEntryLabel): Promise<JournalRecordResult>;
}

export class WorkflowJournalLoadError extends Error {
  override readonly name = "WorkflowJournalLoadError";
}

/**
 * Create the directory that holds run files, with a `.gitignore` that ignores all of them: records,
 * journals, and scripts can carry prompts and results, and user projects do not list this directory in
 * their own ignore files. An existing `.gitignore` is never overwritten.
 */
export async function ensureWorkflowRunsDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(join(dir, ".gitignore"), WORKFLOW_RUNS_GITIGNORE, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (!isExistingPathError(error)) throw error;
  }
}

export function createWorkflowRunId(): string {
  return randomUUID();
}

export function workflowJournalPath(cwd: string, runId: string): string {
  return join(cwd, WORKFLOW_RUNS_DIR, `${validateWorkflowRunId(runId)}.jsonl`);
}

/** Capture a replay key without allowing hostile or oversized schemas to escape as exceptions. */
export function captureAgentJournalKey(
  prompt: string,
  opts: AgentOptions = {},
  worktreeBaseline?: WorktreeBaseline,
): AgentJournalKeyCapture {
  const behavior = captureAgentCallHash(prompt, opts, worktreeBaseline);
  if (behavior.kind === "unverifiable") return behavior;
  let cacheKey: string | undefined;
  try {
    cacheKey = opts.cacheKey?.trim();
  } catch {
    return { kind: "unverifiable", reason: "agent cache key could not be inspected" };
  }
  if (!cacheKey) return { kind: "verified", key: `agent:${behavior.hash}` };
  const cacheKeyHash = createHash("sha256").update(cacheKey).digest("hex");
  return { kind: "verified", key: `agent:${cacheKeyHash}:${behavior.hash}` };
}

type AgentCallHashCapture =
  | { readonly kind: "verified"; readonly hash: string }
  | { readonly kind: "unverifiable"; readonly reason: string };

function captureAgentCallHash(
  prompt: string,
  opts: AgentOptions,
  worktreeBaseline: WorktreeBaseline | undefined,
): AgentCallHashCapture {
  try {
    const behavior = {
      prompt,
      opts: {
        thinkingLevel: opts.thinkingLevel,
        tools: opts.tools,
        toolHints: opts.toolHints,
        requireToolHints: opts.requireToolHints === true ? true : undefined,
        skills: opts.skills,
        schema: opts.schema,
        isolation: opts.isolation,
        candidatePatch: opts.candidatePatch ? { baselineOid: opts.candidatePatch.baselineOid, hash: createHash("sha256").update(opts.candidatePatch.patch).digest("hex") } : undefined,
        worktreeBaseline: worktreeBaseline
          ? {
              ref: worktreeBaseline.ref,
              patchFingerprint: createHash("sha256").update(worktreeBaseline.patch ?? "").digest("hex"),
            }
          : undefined,
      },
    };
    const canonical = canonicalizeIdentity(behavior);
    return canonical.kind === "verified"
      ? { kind: "verified", hash: createHash("sha256").update(canonical.value).digest("hex") }
      : canonical;
  } catch {
    return { kind: "unverifiable", reason: "agent replay inputs could not be inspected" };
  }
}

export async function loadJournalEntries(path: string, options: { readonly required?: boolean } = {}): Promise<JournalEntry[]> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if (options.required) {
      throw new WorkflowJournalLoadError(`Could not load workflow resume journal at ${path}: ${unknownErrorMessage(error)}`);
    }
    return [];
  }

  const entries: JournalEntry[] = [];
  let lineNumber = 0;
  for (const line of content.split(/\r?\n/)) {
    lineNumber += 1;
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isJournalEntry(parsed)) {
        entries.push(parsed);
        continue;
      }
      if (options.required) {
        throw new WorkflowJournalLoadError(`Workflow resume journal at ${path}:${lineNumber} has an incompatible entry format.`);
      }
    } catch (error) {
      if (options.required) {
        if (error instanceof WorkflowJournalLoadError) throw error;
        throw new WorkflowJournalLoadError(`Workflow resume journal at ${path}:${lineNumber} is not valid JSON.`);
      }
    }
  }
  return entries;
}

/**
 * The run's own journal file is created before the resumed one is read, so a run that fails because that journal
 * is missing or incompatible still leaves a journal of its own, and a resume of it starts rather than failing again.
 */
export async function createWorkflowJournal(options: {
  readonly resumePath?: string;
  readonly writePath: string;
}): Promise<WorkflowJournal> {
  await ensureWorkflowRunsDir(dirname(options.writePath));
  await appendFile(options.writePath, "", "utf8");
  const priorEntries = options.resumePath ? await loadJournalEntries(options.resumePath, { required: true }) : [];
  return createMemoryBackedJournal(priorEntries, options.writePath);
}

export function createMemoryBackedJournal(priorEntries: readonly JournalEntry[] = [], writePath?: string): WorkflowJournal {
  const priorByKey = new Map<string, JournalEntry[]>();
  for (const entry of priorEntries) {
    const entries = priorByKey.get(entry.key) ?? [];
    entries.push(entry);
    priorByKey.set(entry.key, entries);
  }

  return {
    has: (key) => priorByKey.has(key),
    lookup(key, identity, options) {
      const entries = priorByKey.get(key);
      if (!entries || entries.length === 0) return { hit: false };
      if (!isVerifiedJournalIdentity(identity)) {
        const unverified = entries.flatMap((entry) =>
          entry.version === 2 && entry.replay === "unverified" && isUnverifiedAgentResumeContext(entry.identity)
            ? [{ result: entry.result, identity: entry.identity }]
            : []);
        return unverified.length === 0
          ? { hit: false }
          : lookupMatching(unverified, (stored) => callContextMismatchReason(stored, identity, options));
      }

      // Unverified entries bind no repository state, so a verified lookup never reads them.
      const verifiable = entries.filter((entry) => entry.version !== 2 || entry.replay === undefined || entry.replay === "verified");
      if (verifiable.length === 0) return { hit: false };
      const current = verifiable.flatMap((entry) =>
        entry.version === 2 && isAgentResumeContext(entry.identity) ? [{ result: entry.result, identity: entry.identity }] : []);
      if (current.length === 0) {
        return {
          hit: false,
          reason: verifiable.some((entry) => entry.version === 2)
            ? "journal entry predates effective replay identity"
            : "journal entry predates replay contract v2",
        };
      }
      return lookupMatching(current, (stored) => resumeContextMismatchReason(stored, identity, options));
    },
    async record(key, result, identity, label) {
      const fields = { version: 2 as const, key, ...(label === undefined ? {} : { label: label.label, phase: label.phase }), result };
      const entry: JournalEntryV2 = isVerifiedJournalIdentity(identity)
        ? { ...fields, identity }
        : { ...fields, replay: "unverified", identity };
      if (writePath) {
        try {
          await ensureWorkflowRunsDir(dirname(writePath));
          await appendFile(writePath, `${JSON.stringify(entry)}\n`, "utf8");
        } catch (error) {
          return { ok: false, error: unknownErrorMessage(error) };
        }
      }
      return { ok: true };
    },
  };
}

/** Whether an identity binds the repository state its call observed, so its entry is verified. */
export function isVerifiedJournalIdentity(identity: JournalIdentity): identity is AgentResumeContext {
  return identity.repository !== undefined;
}

/** The one prior entry whose identity matches; several matches are ambiguous, and none explains the first mismatch. */
function lookupMatching<Identity>(
  entries: readonly { readonly result: unknown; readonly identity: Identity }[],
  mismatchReason: (stored: Identity) => string | undefined,
): JournalLookup {
  const matches = entries.filter((entry) => mismatchReason(entry.identity) === undefined);
  if (matches.length === 1) return { hit: true, value: matches[0]!.result };
  if (matches.length > 1) return { hit: false, reason: AMBIGUOUS_JOURNAL_MATCH_REASON };
  return { hit: false, reason: mismatchReason(entries[0]!.identity) };
}

export async function pruneWorkflowJournals(cwd: string, keep = WORKFLOW_JOURNAL_KEEP): Promise<void> {
  const dir = join(cwd, WORKFLOW_RUNS_DIR);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return;
  }

  const candidates = await Promise.all(
    files
      .filter((file) => file.endsWith(".jsonl"))
      .map(async (file) => {
        const path = join(dir, file);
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
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(Math.max(0, keep));

  await Promise.all(stale.map((entry) => rm(entry.path, { force: true }).catch(() => undefined)));
}

export function validateWorkflowRunId(runId: string): string {
  const trimmed = runId.trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
    throw new Error("Workflow run id must contain only letters, numbers, dots, underscores, or hyphens.");
  }
  return trimmed;
}

function isJournalEntry(value: unknown): value is JournalEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as {
    readonly version?: unknown;
    readonly key?: unknown;
    readonly result?: unknown;
    readonly identity?: unknown;
    readonly value?: unknown;
    readonly context?: unknown;
  };
  if (entry.version === 2) {
    return typeof entry.key === "string" && "result" in entry && "identity" in entry;
  }
  return (
    (entry.version === undefined || entry.version === 1) &&
    typeof entry.key === "string" &&
    "value" in entry &&
    (entry.context === undefined || isLegacyAgentResumeContext(entry.context))
  );
}

function isLegacyAgentResumeContext(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const context = value as { readonly repository?: unknown; readonly workflow?: unknown; readonly model?: unknown };
  return "repository" in context && "workflow" in context && "model" in context;
}
