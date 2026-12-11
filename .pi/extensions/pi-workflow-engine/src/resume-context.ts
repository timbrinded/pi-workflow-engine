import type { Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { throwIfAborted } from "./cancellation.ts";
import { isMissingPathError } from "./filesystem-error.ts";
import { isGitObjectId, parseGitTopLevel, runGit } from "./git.ts";
import { isRecord } from "./guards.ts";
import type {
  EffectiveAgentSessionIdentity,
  EffectiveToolIdentity,
} from "./agent-session-identity.ts";
import type { BoundedProcessResult } from "./process-runner.ts";
import {
  BoundedFingerprint,
  captureDeclaredInputFingerprint,
  captureSourceTreeFingerprint,
  FINGERPRINT_EXCLUDED_RELATIVE_PATHS,
  isExcludedDeclaredInput,
  isPathWithin,
  resolveDeclaredInputPaths,
  validateTreeFile,
  type FingerprintCapture,
} from "./tree-fingerprint.ts";
import type { LoadedWorkflow } from "./types.ts";
import { canonicalizeIdentity } from "./identity-canonicalization.ts";
import { unknownErrorMessage } from "./unknown-error.ts";

export type VerifiedRepositoryResumeContext =
  | {
      readonly kind: "verified";
      readonly state: "git" | "isolated";
      readonly head: string;
      readonly workingTreeFingerprint: string;
    }
  | {
      readonly kind: "verified";
      readonly state: "unborn" | "non-git" | "inaccessible";
      readonly workingTreeFingerprint: string;
    };

export type RepositoryResumeContext =
  | VerifiedRepositoryResumeContext
  | { readonly kind: "unverifiable"; readonly reason: string };

export type VerifiedWorkflowResumeContext = {
  readonly kind: "verified";
  readonly name: string;
  readonly sourceFingerprint: string;
};

export type WorkflowResumeContext =
  | VerifiedWorkflowResumeContext
  | { readonly kind: "unverifiable"; readonly name: string; readonly reason: string };

export interface ResolvedSkillIdentity {
  readonly name: string;
  readonly path: string;
  readonly fingerprint: string;
}

export interface AgentResumeBaseContext {
  readonly workflow: WorkflowResumeContext;
}

export interface AgentResumeContext {
  readonly workflow: VerifiedWorkflowResumeContext;
  readonly repository: VerifiedRepositoryResumeContext;
  readonly session: EffectiveAgentSessionIdentity;
  readonly skills: readonly ResolvedSkillIdentity[];
}

/**
 * What an unverified journal entry binds: its call's workflow, effective session and skills, but never the
 * repository the call observed. Only a resume that trusts an unchanged workspace replays one.
 */
export type UnverifiedAgentResumeContext = Omit<AgentResumeContext, "repository"> & { readonly repository?: never };

export interface ResumeContextComparisonOptions {
  readonly allowWorkflowSourceMismatch?: boolean;
}

type RepositoryRevision =
  | { readonly state: "git"; readonly head: string }
  | { readonly state: "unborn" };

/** `cwd` is the workflow cwd as a physical path, the spelling Git uses for `root`. */
type RepositoryInspection =
  | { readonly kind: "git"; readonly cwd: string; readonly root: string; readonly revision: RepositoryRevision }
  | { readonly kind: "non-git"; readonly cwd: string }
  | { readonly kind: "unverifiable"; readonly reason: string };

type BoundedProcessFailureResult = Extract<BoundedProcessResult, { readonly ok: false }>;

const GIT_CONTEXT_TIMEOUT_MS = 15_000;
const GIT_CONTEXT_MAX_BYTES = 32 << 20;
const CONTENT_FINGERPRINT_MAX_BYTES = 32 << 20;
const REPOSITORY_INPUT_MAX_ENTRIES = 4096;
const GIT_UNTRACKED_MAX_ENTRIES = 32_768;
const GIT_VISIBLE_PATHS = [
  ".",
  ":(exclude).pi/.workflow-runs/**",
  ":(glob,exclude)**/.pi/.workflow-runs/**",
] as const;

export function unverifiableWorkflowResumeContext(name: string, reason: string): WorkflowResumeContext {
  return { kind: "unverifiable", name, reason };
}

export async function captureRepositoryResumeContext(
  cwd: string,
  additionalInputs: readonly string[],
  signal?: AbortSignal,
): Promise<RepositoryResumeContext> {
  const repository = await inspectRepository(cwd, signal);
  if (repository.kind === "unverifiable") return repository;
  if (repository.kind === "non-git") {
    return await captureNonGitRepositoryContext(repository.cwd, [".", ...additionalInputs], signal);
  }

  const resolvedInputs = resolveDeclaredInputPaths(
    repository.root,
    additionalInputs,
    FINGERPRINT_EXCLUDED_RELATIVE_PATHS,
    repository.cwd,
  );
  if (resolvedInputs.kind === "unverifiable") return resolvedInputs;
  const [gitVisible, explicit] = await Promise.all([
    captureGitVisibleState(repository.root, signal),
    captureRepositoryInputs(repository.root, resolvedInputs.paths, signal),
  ]);
  if (gitVisible.kind === "unverifiable") return gitVisible;
  if (explicit.kind === "unverifiable") return explicit;
  return {
    kind: "verified",
    ...repository.revision,
    workingTreeFingerprint: combineFingerprints([
      ["git-visible", gitVisible.fingerprint],
      ["explicit-inputs", explicit.fingerprint],
    ]),
  };
}

/** Bind isolated replay to the exact immutable commit and tree prepared for its disposable workspace. */
export async function captureIsolatedRepositoryContext(
  cwd: string,
  baselineOid: string,
  signal?: AbortSignal,
): Promise<RepositoryResumeContext> {
  try {
    if (!isGitObjectId(baselineOid)) {
      return { kind: "unverifiable", reason: "isolated baseline is not a full commit object ID" };
    }
    const [commit, tree, entries] = await Promise.all([
      runContextGit(cwd, ["rev-parse", "--verify", `${baselineOid}^{commit}`], signal),
      runContextGit(cwd, ["rev-parse", "--verify", `${baselineOid}^{tree}`], signal),
      runContextGit(cwd, ["ls-tree", "-r", "-z", "--full-tree", baselineOid], signal),
    ]);
    throwIfAborted(signal);
    if (!commit.ok) return { kind: "unverifiable", reason: processFailureReason("isolated baseline commit probe", commit) };
    if (!tree.ok) return { kind: "unverifiable", reason: processFailureReason("isolated baseline tree probe", tree) };
    if (!entries.ok) return { kind: "unverifiable", reason: processFailureReason("isolated baseline entry capture", entries) };

    const commitOid = commit.stdout.trim();
    const treeOid = tree.stdout.trim();
    if (!isGitObjectId(commitOid)) {
      return { kind: "unverifiable", reason: "isolated baseline commit probe returned an invalid object ID" };
    }
    if (!isGitObjectId(treeOid)) {
      return { kind: "unverifiable", reason: "isolated baseline tree probe returned an invalid object ID" };
    }
    for (const record of parseNullTerminatedRecords(entries.stdout, "isolated baseline entry capture")) {
      const entry = parseTreeEntry(record);
      const unsafe = unsafeTrackedModeReason(entry.mode, entry.path);
      if (unsafe) return { kind: "unverifiable", reason: unsafe };
    }
    return { kind: "verified", state: "isolated", head: commitOid, workingTreeFingerprint: treeOid };
  } catch (error) {
    throwIfAborted(signal);
    return { kind: "unverifiable", reason: unknownErrorMessage(error) };
  }
}

async function captureNonGitRepositoryContext(
  cwd: string,
  inputs: readonly string[],
  signal: AbortSignal | undefined,
): Promise<RepositoryResumeContext> {
  const capture = await captureRepositoryInputs(cwd, inputs, signal);
  return capture.kind === "verified"
    ? { kind: "verified", state: "non-git", workingTreeFingerprint: capture.fingerprint }
    : capture;
}

async function captureRepositoryInputs(
  cwd: string,
  inputs: readonly string[],
  signal: AbortSignal | undefined,
): Promise<FingerprintCapture> {
  return await captureDeclaredInputFingerprint({
    root: cwd,
    inputs,
    excludedRelativePaths: FINGERPRINT_EXCLUDED_RELATIVE_PATHS,
    maxBytes: CONTENT_FINGERPRINT_MAX_BYTES,
    maxEntries: REPOSITORY_INPUT_MAX_ENTRIES,
    signal,
  });
}

/** Why the mutation guard, and so the end-of-run workspace fingerprint, cannot be taken outside a Git work tree. */
export const MUTATION_GUARD_NON_GIT_REASON = "isolated mutation guard requires a Git worktree";

/**
 * Capture Git-visible dirty state around an isolated attempt.
 *
 * This guard is intentionally transient rather than part of replay identity:
 * isolated results bind to their worktree baseline, while this snapshot only
 * detects main-checkout mutations without rereading every clean tracked file.
 */
export async function captureRepositoryMutationGuard(
  cwd: string,
  signal?: AbortSignal,
): Promise<FingerprintCapture> {
  const repository = await inspectRepository(cwd, signal);
  if (repository.kind === "unverifiable") return repository;
  if (repository.kind === "non-git") {
    return { kind: "unverifiable", reason: MUTATION_GUARD_NON_GIT_REASON };
  }
  const visible = await captureGitVisibleState(repository.root, signal);
  if (visible.kind === "unverifiable") return visible;
  return {
    kind: "verified",
    fingerprint: combineFingerprints([
      ["revision-state", repository.revision.state],
      ["revision-head", repository.revision.state === "git" ? repository.revision.head : "unborn"],
      ["git-visible", visible.fingerprint],
    ]),
  };
}

async function inspectRepository(
  workflowCwd: string,
  signal: AbortSignal | undefined,
): Promise<RepositoryInspection> {
  // Git reports its root with symlinks resolved, so probe and compare from the physical cwd.
  let cwd: string;
  try {
    cwd = await realpath(workflowCwd);
  } catch (error) {
    throwIfAborted(signal);
    return { kind: "unverifiable", reason: `workflow cwd cannot be resolved: ${unknownErrorMessage(error)}` };
  }
  throwIfAborted(signal);
  const probe = await runContextGit(cwd, ["rev-parse", "--is-inside-work-tree"], signal);
  throwIfAborted(signal);
  if (!probe.ok) {
    if (probe.failure.kind === "exit") {
      const marker = await findGitControlPath(cwd, signal);
      if (marker.kind === "absent") return { kind: "non-git", cwd };
      if (marker.kind === "unknown") return { kind: "unverifiable", reason: marker.reason };
    }
    return { kind: "unverifiable", reason: processFailureReason("git repository probe", probe) };
  }

  const insideWorkTree = probe.stdout.trim();
  if (insideWorkTree === "false") return { kind: "non-git", cwd };
  if (insideWorkTree !== "true") {
    return { kind: "unverifiable", reason: `git repository probe returned an unexpected value: ${insideWorkTree || "<empty>"}` };
  }

  const [rootResult, headResult] = await Promise.all([
    runContextGit(cwd, ["rev-parse", "--show-toplevel"], signal),
    runContextGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], signal),
  ]);
  throwIfAborted(signal);
  if (!rootResult.ok) {
    return { kind: "unverifiable", reason: processFailureReason("git top-level probe", rootResult) };
  }
  const root = parseGitTopLevel(rootResult.stdout, cwd);
  if (!root) return { kind: "unverifiable", reason: "git top-level probe returned an invalid path" };
  if (headResult.ok) {
    const head = headResult.stdout.trim();
    return isGitObjectId(head)
      ? { kind: "git", cwd, root, revision: { state: "git", head } }
      : { kind: "unverifiable", reason: "git HEAD probe returned an invalid revision" };
  }
  return headResult.failure.kind === "exit" && headResult.failure.code === 1
    ? { kind: "git", cwd, root, revision: { state: "unborn" } }
    : { kind: "unverifiable", reason: processFailureReason("git HEAD probe", headResult) };
}

async function captureGitVisibleState(
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<FingerprintCapture> {
  try {
    const diffFlags = [
      "--binary",
      "--full-index",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--ignore-submodules=none",
    ] as const;
    const [unstaged, unstagedRaw, staged, untrackedPaths, indexEntries, trackedFlags] = await Promise.all([
      runContextGit(cwd, ["diff", ...diffFlags, "--", ...GIT_VISIBLE_PATHS], signal),
      runContextGit(cwd, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", ...diffFlags.slice(2), "--", ...GIT_VISIBLE_PATHS], signal),
      runContextGit(cwd, ["diff", "--cached", ...diffFlags, "--", ...GIT_VISIBLE_PATHS], signal),
      runContextGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...GIT_VISIBLE_PATHS], signal),
      runContextGit(cwd, ["ls-files", "--stage", "--full-name", "-z"], signal),
      runContextGit(cwd, ["ls-files", "-v", "--full-name", "-z"], signal),
    ]);
    throwIfAborted(signal);

    const validated = validateGitVisibleOutputs({ unstaged, unstagedRaw, staged, untrackedPaths, indexEntries, trackedFlags });
    if (!validated.ok) return { kind: "unverifiable", reason: validated.reason };

    const untracked = await captureDeclaredInputFingerprint({
      root: cwd,
      inputs: validated.untrackedPaths.filter((path) => !isExcludedDeclaredInput(path, FINGERPRINT_EXCLUDED_RELATIVE_PATHS)),
      excludedRelativePaths: FINGERPRINT_EXCLUDED_RELATIVE_PATHS,
      maxBytes: CONTENT_FINGERPRINT_MAX_BYTES,
      maxEntries: GIT_UNTRACKED_MAX_ENTRIES,
      signal,
    });
    if (untracked.kind === "unverifiable") return untracked;

    return {
      kind: "verified",
      fingerprint: combineFingerprints([
        ["unstaged", validated.unstaged],
        ["staged", validated.staged],
        ["index", validated.indexEntries],
        ["untracked", untracked.fingerprint],
      ]),
    };
  } catch (error) {
    throwIfAborted(signal);
    return { kind: "unverifiable", reason: unknownErrorMessage(error) };
  }
}

interface GitVisibleProcessOutputs {
  readonly unstaged: BoundedProcessResult;
  readonly unstagedRaw: BoundedProcessResult;
  readonly staged: BoundedProcessResult;
  readonly untrackedPaths: BoundedProcessResult;
  readonly indexEntries: BoundedProcessResult;
  readonly trackedFlags: BoundedProcessResult;
}

type ValidatedGitVisibleOutputs =
  | {
      readonly ok: true;
      readonly unstaged: string;
      readonly staged: string;
      readonly indexEntries: string;
      readonly untrackedPaths: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

function validateGitVisibleOutputs(outputs: GitVisibleProcessOutputs): ValidatedGitVisibleOutputs {
  const { unstaged, unstagedRaw, staged, untrackedPaths, indexEntries, trackedFlags } = outputs;
  if (!unstaged.ok) return { ok: false, reason: processFailureReason("git unstaged diff capture", unstaged) };
  if (!unstagedRaw.ok) return { ok: false, reason: processFailureReason("git unstaged mode capture", unstagedRaw) };
  if (!staged.ok) return { ok: false, reason: processFailureReason("git staged diff capture", staged) };
  if (!untrackedPaths.ok) return { ok: false, reason: processFailureReason("git untracked path capture", untrackedPaths) };
  if (!indexEntries.ok) return { ok: false, reason: processFailureReason("git index entry capture", indexEntries) };
  if (!trackedFlags.ok) return { ok: false, reason: processFailureReason("git tracked flag capture", trackedFlags) };

  const unsafeWorktreeMode = rawWorktreeModeFailure(unstagedRaw.stdout);
  if (unsafeWorktreeMode) return { ok: false, reason: unsafeWorktreeMode };

  for (const record of parseNullTerminatedRecords(indexEntries.stdout, "git index entry capture")) {
    const entry = parseIndexEntry(record);
    if (entry.stage !== 0) {
      return { ok: false, reason: "git-visible repository state contains unmerged paths" };
    }
    const unsafe = unsafeTrackedModeReason(entry.mode, entry.path);
    if (unsafe) return { ok: false, reason: unsafe };
  }

  const unsafeFlag = parseNullTerminatedRecords(trackedFlags.stdout, "git tracked flag capture")
    .find((record) => record[0] !== "H");
  if (unsafeFlag) {
    return {
      ok: false,
      reason: `git-visible repository state contains an unsupported tracked-file flag: ${unsafeFlag[0] ?? "unknown"}`,
    };
  }

  return {
    ok: true,
    unstaged: unstaged.stdout,
    staged: staged.stdout,
    indexEntries: indexEntries.stdout,
    untrackedPaths: parseNullTerminatedRecords(untrackedPaths.stdout, "git untracked path capture"),
  };
}

function combineFingerprints(parts: readonly (readonly [label: string, value: string])[]): string {
  const fingerprint = new BoundedFingerprint(0);
  for (const [label, value] of parts) fingerprint.add(label, value);
  return fingerprint.digest();
}

interface GitIndexEntry {
  readonly mode: string;
  readonly stage: number;
  readonly path: string;
}

function parseIndexEntry(record: string): GitIndexEntry {
  const separator = record.indexOf("\t");
  if (separator < 0) throw new Error("git index entry capture returned malformed data");
  const match = /^([0-7]{6}) ([0-9a-f]{40,64}) ([0-3])$/i.exec(record.slice(0, separator));
  if (!match) throw new Error("git index entry capture returned malformed metadata");
  return { mode: match[1]!, stage: Number(match[3]), path: record.slice(separator + 1) };
}

function parseTreeEntry(record: string): { readonly mode: string; readonly path: string } {
  const separator = record.indexOf("\t");
  if (separator < 0) throw new Error("isolated baseline entry capture returned malformed data");
  const match = /^([0-7]{6}) (?:blob|commit) ([0-9a-f]{40,64})$/i.exec(record.slice(0, separator));
  if (!match) throw new Error("isolated baseline entry capture returned malformed metadata");
  return { mode: match[1]!, path: record.slice(separator + 1) };
}

function unsafeTrackedModeReason(mode: string, path: string): string | undefined {
  if (mode === "120000") return `repository replay does not support tracked symbolic links: ${path}`;
  if (mode === "160000") return `repository replay does not support tracked submodules: ${path}`;
  return mode === "100644" || mode === "100755"
    ? undefined
    : `repository replay encountered unsupported tracked mode ${mode}: ${path}`;
}

function rawWorktreeModeFailure(output: string): string | undefined {
  const records = parseNullTerminatedRecords(output, "git unstaged mode capture");
  if (records.length % 2 !== 0) throw new Error("git unstaged mode capture returned incomplete data");
  for (let index = 0; index < records.length; index += 2) {
    const header = records[index]!;
    const path = records[index + 1]!;
    const match = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z][0-9]*)$/i.exec(header);
    if (!match || path.length === 0) throw new Error("git unstaged mode capture returned malformed data");
    if (match[2] === "000000") continue;
    const unsafe = unsafeTrackedModeReason(match[2]!, path);
    if (unsafe) return unsafe;
  }
  return undefined;
}

export async function captureWorkflowResumeContext(
  mod: LoadedWorkflow,
  signal?: AbortSignal,
): Promise<WorkflowResumeContext> {
  throwIfAborted(signal);
  if (mod.source.kind === "unverifiable") {
    return unverifiableWorkflowResumeContext(mod.meta.name, mod.source.reason);
  }
  if (mod.source.kind === "fingerprint" || mod.source.selfContained) {
    return mod.source.fingerprint.length > 0
      ? { kind: "verified", name: mod.meta.name, sourceFingerprint: mod.source.fingerprint }
      : unverifiableWorkflowResumeContext(mod.meta.name, "workflow source fingerprint is empty");
  }

  const sourcePath = resolve(mod.source.path);
  const sourceRoot = resolve(mod.source.root);
  if (!isPathWithin(sourceRoot, sourcePath)) {
    return unverifiableWorkflowResumeContext(mod.meta.name, "workflow source file is outside its declared source root");
  }
  const validation = await validateTreeFile({
    root: sourceRoot,
    path: sourcePath,
    excludedRelativePaths: FINGERPRINT_EXCLUDED_RELATIVE_PATHS,
    signal,
  });
  if (validation.kind === "unverifiable") {
    return unverifiableWorkflowResumeContext(mod.meta.name, `workflow source file is not part of its source tree: ${validation.reason}`);
  }

  const current = await captureSourceTreeFingerprint(sourceRoot, signal);
  if (current.kind === "unverifiable") {
    return unverifiableWorkflowResumeContext(mod.meta.name, `workflow source tree could not be verified: ${current.reason}`);
  }
  if (current.fingerprint !== mod.source.fingerprint) {
    return unverifiableWorkflowResumeContext(mod.meta.name, "workflow source tree changed after the module loaded");
  }
  return { kind: "verified", name: mod.meta.name, sourceFingerprint: mod.source.fingerprint };
}

export function repositoryMismatchReason(
  stored: VerifiedRepositoryResumeContext,
  current: VerifiedRepositoryResumeContext,
): string | undefined {
  if (stored.state !== current.state) return "repository state changed";
  if (
    (stored.state === "git" || stored.state === "isolated") &&
    (current.state === "git" || current.state === "isolated") &&
    stored.head !== current.head
  ) {
    return stored.state === "git" ? "repository HEAD changed" : "isolated baseline changed";
  }
  if (stored.workingTreeFingerprint !== current.workingTreeFingerprint) return "working tree contents changed";
  return undefined;
}

export function resumeContextMismatchReason(
  stored: AgentResumeContext,
  current: AgentResumeContext,
  options: ResumeContextComparisonOptions = {},
): string | undefined {
  return repositoryMismatchReason(stored.repository, current.repository) ?? callContextMismatchReason(stored, current, options);
}

/** Why two calls' workflow, effective session or skills differ: everything an unverified entry binds. */
export function callContextMismatchReason(
  stored: Omit<AgentResumeContext, "repository">,
  current: Omit<AgentResumeContext, "repository">,
  options: ResumeContextComparisonOptions = {},
): string | undefined {
  if (stored.workflow.name !== current.workflow.name) return "workflow name changed";
  if (
    !options.allowWorkflowSourceMismatch
    && stored.workflow.sourceFingerprint !== current.workflow.sourceFingerprint
  ) return "workflow source changed";
  if (stored.session.runtimeVersion !== current.session.runtimeVersion) return "coding-agent runtime changed";
  if (stored.session.systemPromptFingerprint !== current.session.systemPromptFingerprint) return "effective system prompt changed";
  if (
    stored.session.model.provider !== current.session.model.provider ||
    stored.session.model.id !== current.session.model.id
  ) {
    return "effective model changed";
  }
  if (stored.session.thinkingLevel !== current.session.thinkingLevel) return "effective thinking level changed";
  const storedSession = canonicalizeIdentity(stored.session);
  const currentSession = canonicalizeIdentity(current.session);
  if (storedSession.kind === "unverifiable" || currentSession.kind === "unverifiable") {
    return "effective session state could not be verified";
  }
  if (storedSession.value !== currentSession.value) return "effective tools or session state changed";
  const storedSkills = canonicalizeIdentity(stored.skills);
  const currentSkills = canonicalizeIdentity(current.skills);
  if (storedSkills.kind === "unverifiable" || currentSkills.kind === "unverifiable") {
    return "resolved skills could not be verified";
  }
  if (storedSkills.value !== currentSkills.value) return "resolved skills changed";
  return undefined;
}

export function isAgentResumeContext(value: unknown): value is AgentResumeContext {
  return isRecord(value) && isVerifiedRepositoryResumeContext(value.repository) && hasCallContext(value);
}

export function isUnverifiedAgentResumeContext(value: unknown): value is UnverifiedAgentResumeContext {
  return isRecord(value) && value.repository === undefined && hasCallContext(value);
}

function hasCallContext(value: Record<string, unknown>): boolean {
  return (
    isVerifiedWorkflowResumeContext(value.workflow) &&
    isEffectiveAgentSessionIdentity(value.session) &&
    Array.isArray(value.skills) &&
    value.skills.every(isResolvedSkillIdentity)
  );
}

async function runContextGit(cwd: string, args: readonly string[], signal: AbortSignal | undefined): Promise<BoundedProcessResult> {
  return await runGit({
    cwd,
    args,
    label: "git resume-context capture",
    signal,
    timeoutMs: GIT_CONTEXT_TIMEOUT_MS,
    maxBufferBytes: GIT_CONTEXT_MAX_BYTES,
  });
}

/**
 * Decide whether a `.git` entry found during the ancestor walk marks a repository
 * that git may have failed to open, or a stray entry that git's own discovery
 * also skips.
 *
 * The rule mirrors git's discovery loop so that "absent" means git itself would
 * have walked past every `.git` entry and its "not a repository" answer is
 * authoritative:
 *
 * - A regular file is a gitfile. Git halts on any regular `.git` file, even when
 *   its content is malformed or its `gitdir:` target is missing, so the entry is
 *   a marker regardless of content.
 * - A directory is a repository only when `HEAD`, `objects/`, and `refs/` all
 *   exist. Git skips a directory that lacks any of them (an empty `.git` is the
 *   common case), so such a directory is not a marker.
 * - A symbolic link is resolved first, as git uses `stat`. A dangling link is
 *   skipped by git and is therefore not a marker.
 * - Any other entry type (socket, FIFO, device) is skipped by git.
 *
 * A missing path (`ENOENT`) is a negative answer, not a failure. Any other
 * filesystem error propagates so the caller reports the probe as "unknown".
 */
async function isRepositoryMarker(entryPath: string, entry: Stats): Promise<boolean> {
  let target = entry;
  if (entry.isSymbolicLink()) {
    const resolved = await statIfPresent(entryPath);
    if (!resolved) return false;
    target = resolved;
  }
  if (target.isFile()) return true;
  if (!target.isDirectory()) return false;
  for (const name of GIT_DIRECTORY_REQUIRED_ENTRIES) {
    if (!(await statIfPresent(join(entryPath, name)))) return false;
  }
  return true;
}

const GIT_DIRECTORY_REQUIRED_ENTRIES = ["HEAD", "objects", "refs"] as const;

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

type GitControlPathResult =
  | { readonly kind: "present" | "absent" }
  | { readonly kind: "unknown"; readonly reason: string };

async function findGitControlPath(cwd: string, signal: AbortSignal | undefined): Promise<GitControlPathResult> {
  let current = resolve(cwd);
  while (true) {
    throwIfAborted(signal);
    const entryPath = join(current, ".git");
    try {
      const entry = await lstat(entryPath);
      if (await isRepositoryMarker(entryPath, entry)) return { kind: "present" };
    } catch (error) {
      if (!isMissingPathError(error)) {
        return { kind: "unknown", reason: `git control-path probe failed: ${unknownErrorMessage(error)}` };
      }
    }
    const parent = dirname(current);
    if (parent === current) return { kind: "absent" };
    current = parent;
  }
}

function processFailureReason(operation: string, result: BoundedProcessFailureResult): string {
  if (result.failure.kind === "exit") {
    const termination = result.failure.code === null ? `signal ${result.failure.signal ?? "unknown"}` : `exit ${result.failure.code}`;
    const message = sanitizeProcessMessage(result.failure.message);
    return `${operation} failed (${termination}${message ? `: ${message}` : ""})`;
  }
  return `${operation} failed (${result.failure.kind}: ${result.failure.message})`;
}

function isVerifiedRepositoryResumeContext(value: unknown): value is VerifiedRepositoryResumeContext {
  if (!isRecord(value)) return false;
  if (value.kind !== "verified" || typeof value.workingTreeFingerprint !== "string") return false;
  if (value.state === "git" || value.state === "isolated") return typeof value.head === "string";
  return value.state === "unborn" || value.state === "non-git" || value.state === "inaccessible";
}

function isVerifiedWorkflowResumeContext(value: unknown): value is VerifiedWorkflowResumeContext {
  if (!isRecord(value) || typeof value.name !== "string") return false;
  return value.kind === "verified" && typeof value.sourceFingerprint === "string";
}

function isResolvedSkillIdentity(value: unknown): value is ResolvedSkillIdentity {
  return isRecord(value) && typeof value.name === "string" && typeof value.path === "string" && typeof value.fingerprint === "string";
}

function isEffectiveAgentSessionIdentity(value: unknown): value is EffectiveAgentSessionIdentity {
  if (
    !isRecord(value) ||
    typeof value.fingerprint !== "string" ||
    typeof value.runtimeVersion !== "string" ||
    typeof value.systemPromptFingerprint !== "string" ||
    typeof value.thinkingLevel !== "string" ||
    !isRecord(value.model) ||
    typeof value.model.provider !== "string" ||
    typeof value.model.id !== "string" ||
    !Array.isArray(value.tools)
  ) {
    return false;
  }
  return value.tools.every(isEffectiveToolIdentity);
}

function isEffectiveToolIdentity(value: unknown): value is EffectiveToolIdentity {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.definitionFingerprint !== "string" ||
    typeof value.implementationFingerprint !== "string" ||
    !isRecord(value.source)
  ) {
    return false;
  }
  return (
    typeof value.source.path === "string" &&
    typeof value.source.source === "string" &&
    typeof value.source.scope === "string" &&
    typeof value.source.origin === "string" &&
    typeof value.source.fingerprint === "string" &&
    (value.source.baseDir === undefined || typeof value.source.baseDir === "string")
  );
}

function parseNullTerminatedRecords(output: string, operation: string): string[] {
  if (output.length === 0) return [];
  if (!output.endsWith("\0")) throw new Error(`${operation} returned unterminated data`);
  return output.slice(0, -1).split("\0");
}

function sanitizeProcessMessage(message: string): string {
  return message.trim().replace(/\s+/g, " ").slice(0, 500);
}
