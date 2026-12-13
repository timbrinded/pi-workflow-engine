import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { WorkflowAgentTimeoutError } from "./agent-limits.ts";
import type { AgentProgress, AgentRunnerSession } from "./agent-runner-types.ts";
import type { AgentWorkspace } from "./agent-workspace.ts";
import { safeInstanceOf, WorkflowAgentSkippedError } from "./cancellation.ts";
import { isExistingPathError } from "./filesystem-error.ts";
import { ensureWorkflowRunsDir, WORKFLOW_RUNS_DIR } from "./journal.ts";
import type { RunDiagnostics } from "./run-diagnostics.ts";
import { truncateText } from "./text.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import { workflowRunPatchFile } from "./workflow-run-record.ts";

type SessionMessages = AgentRunnerSession["messages"];

/** An agent's text in error details is cut to this many characters: enough to see what it said, never a transcript. */
export const AGENT_TEXT_EXCERPT_CHARS = 500;
/** How long a failed isolated agent's patch capture may take; the run's own signal is already aborted by then. */
export const PATCH_SALVAGE_TIMEOUT_MS = 10_000;
/** The largest salvaged patch written; git's diff capture of a worktree has the same cap. */
export const SALVAGED_PATCH_MAX_BYTES = 16 << 20;
/** Newest assistant messages a structured-output salvage reads. */
const SALVAGE_MESSAGE_LIMIT = 8;
/** JSON values one message offers a structured-output salvage. */
const SALVAGE_CANDIDATE_LIMIT = 16;
/** Agents sharing a label get numbered patch files, up to this many. */
const PATCH_FILES_PER_LABEL = 100;

/**
 * What a failed agent left behind, added to its error's `details` so a settled-mode caller and the host can use it.
 * Transcript only: a run record keeps an agent's error code, never its details.
 */
export interface AgentSalvageDetails {
  /** The start of the agent's newest non-empty assistant text, for an agent that timed out or was skipped. */
  readonly partialText?: string;
  /** Where a failed isolated agent's worktree changes were written, relative to the workflow cwd. */
  readonly patchPath?: string;
}

/** The start of the agent's newest non-empty assistant text, cut to {@link AGENT_TEXT_EXCERPT_CHARS}. */
export function lastAssistantTextExcerpt(messages: SessionMessages): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const text = assistantText(messages[index]).trim();
    if (text !== "") return truncateText(text, AGENT_TEXT_EXCERPT_CHARS);
  }
  return undefined;
}

/**
 * Only a complete answer in the final turn can replace a repair. Reject examples embedded in prose,
 * earlier tool turns and truncated generations, even when a fragment happens to match the schema.
 */
export function completeStructuredAnswer(messages: SessionMessages, schema: TSchema): { found: true; value: unknown } | undefined {
  const last = messages.at(-1);
  if (last?.role !== "assistant" || last.stopReason !== "stop" || last.content.some((part) => part.type === "toolCall")) return;
  const text = assistantText(last).trim();
  const json = /^```json([\s\S]*)```$/i.exec(text)?.[1]?.trim() ?? text;
  if (!json.startsWith("{") && !json.startsWith("[")) return;
  const parsed = parseJson(json);
  if (parsed.ok && matchesSchema(schema, parsed.value)) return { found: true, value: parsed.value };
}

/**
 * A schema-valid answer the agent wrote as text instead of calling `final_answer`: its assistant messages newest
 * first, in each the last ```json fence, then its outermost JSON objects and arrays, last first. Only a value that
 * passes the schema is returned, so a salvaged answer is one `final_answer` would have accepted.
 */
export function salvageStructuredAnswer(
  messages: SessionMessages,
  schema: TSchema,
): { readonly found: true; readonly value: unknown } | { readonly found: false } {
  let read = 0;
  for (let index = messages.length - 1; index >= 0 && read < SALVAGE_MESSAGE_LIMIT; index--) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    read++;
    for (const candidate of jsonCandidates(assistantText(message))) {
      if (matchesSchema(schema, candidate)) return { found: true, value: candidate };
    }
  }
  return { found: false };
}

/**
 * JSON values in an agent's text, most likely answer first: the last ```json fence, then each outermost balanced
 * object or array that parses, last first.
 */
export function jsonCandidates(text: string): unknown[] {
  const candidates: unknown[] = [];
  const fences = [...text.matchAll(/```json[^\S\n]*\n([\s\S]*?)```/gi)];
  const fenced = fences.at(-1)?.[1];
  if (fenced !== undefined) {
    const parsed = parseJson(fenced);
    if (parsed.ok) candidates.push(parsed.value);
  }
  const spans = balancedJsonSpans(text);
  for (let index = spans.length - 1; index >= 0 && candidates.length < SALVAGE_CANDIDATE_LIMIT; index--) {
    const parsed = parseJson(spans[index] ?? "");
    if (parsed.ok) candidates.push(parsed.value);
  }
  return candidates;
}

/**
 * Add what a failed agent left behind to its error's `details`, keeping what they held. An error that is not an
 * object, or whose `details` cannot be set, stays as it is.
 */
export function attachAgentSalvage(error: unknown, salvage: AgentSalvageDetails): void {
  if (salvage.partialText === undefined && salvage.patchPath === undefined) return;
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return;
  try {
    const current: unknown = Reflect.get(error, "details");
    const details = typeof current === "object" && current !== null ? { ...current, ...salvage } : { ...salvage };
    Object.defineProperty(error, "details", { value: details, configurable: true, enumerable: true, writable: true });
  } catch {
    // A frozen or hostile error keeps its own details.
  }
}

export interface AgentSalvageContext {
  readonly cwd: string;
  /** Unset, the run keeps no files to write a patch beside, so none is salvaged. */
  readonly runId?: string;
  readonly progress: Pick<AgentProgress, "log">;
  readonly diagnostics: Pick<RunDiagnostics, "recordSalvagedPatch">;
}

/** Capture the diff while the worktree exists. Only the final failure writes it beside the run record. */
export async function captureFailedAgentPatch(input: {
  readonly rc: AgentSalvageContext;
  /** The run's own signal, not the agent's. */
  readonly runSignal: AbortSignal | undefined;
  readonly error: unknown;
  readonly messages: SessionMessages;
  readonly workspace: AgentWorkspace;
  readonly label: string;
}): Promise<string | undefined> {
  const { rc, runSignal, error, messages, workspace, label } = input;
  if (runSignal?.aborted) return;
  if (safeInstanceOf(error, WorkflowAgentTimeoutError) || safeInstanceOf(error, WorkflowAgentSkippedError)) {
    attachAgentSalvage(error, { partialText: lastAssistantTextExcerpt(messages) });
  }
  if (workspace.kind !== "isolated" || rc.runId === undefined) return;
  const timeout = AbortSignal.timeout(PATCH_SALVAGE_TIMEOUT_MS);
  try {
    const captured = await workspace.capturePatch(runSignal ? AbortSignal.any([runSignal, timeout]) : timeout);
    if ("error" in captured) {
      rc.progress.log(`${label}: could not salvage its worktree changes (${captured.error})`);
      return undefined;
    }
    if (!captured.changed) return undefined;
    if (Buffer.byteLength(captured.patch) > SALVAGED_PATCH_MAX_BYTES) {
      rc.progress.log(`${label}: its worktree changes are too large to salvage (over ${SALVAGED_PATCH_MAX_BYTES} bytes)`);
      return undefined;
    }
    return captured.patch;
  } catch (error) {
    rc.progress.log(`${label}: could not salvage its worktree changes (${unknownErrorMessage(error)})`);
    return undefined;
  }
}

export async function saveFailedAgentPatch(rc: AgentSalvageContext, label: string, patch: string, failure: unknown): Promise<void> {
  if (rc.runId === undefined) return;
  try {
    const patchPath = await writeSalvagedPatch(rc.cwd, rc.runId, label, patch);
    rc.diagnostics.recordSalvagedPatch(patchPath, label, rc.progress);
    attachAgentSalvage(failure, { patchPath });
  } catch (error) {
    rc.progress.log(`${label}: could not salvage its worktree changes (${unknownErrorMessage(error)})`);
  }
}

/**
 * Write a salvaged patch to `.pi/.workflow-runs/<runId>.<label>.patch`, numbering it when an agent with the same
 * label already left one; returns its path relative to `cwd`.
 */
export async function writeSalvagedPatch(cwd: string, runId: string, label: string, patch: string): Promise<string> {
  const dir = join(cwd, WORKFLOW_RUNS_DIR);
  await ensureWorkflowRunsDir(dir);
  const base = patchFileLabel(label);
  for (let attempt = 1; ; attempt++) {
    const file = workflowRunPatchFile(runId, attempt === 1 ? base : `${base}-${attempt}`);
    try {
      await writeFile(join(dir, file), patch, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return join(WORKFLOW_RUNS_DIR, file);
    } catch (error) {
      if (!isExistingPathError(error) || attempt >= PATCH_FILES_PER_LABEL) throw error;
    }
  }
}

/** A label as a file name part: letters, digits, `_` and `-` only, at most 64 characters. */
export function patchFileLabel(label: string): string {
  return label.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "agent";
}

function assistantText(message: SessionMessages[number] | undefined): string {
  if (message?.role !== "assistant") return "";
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function matchesSchema(schema: TSchema, value: unknown): boolean {
  try {
    return Value.Check(schema, value);
  } catch {
    return false;
  }
}

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Each outermost `{...}` or `[...]` span, brackets inside JSON strings ignored. */
function balancedJsonSpans(text: string): string[] {
  const spans: string[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (depth === 0) {
      if (char === "{" || char === "[") {
        start = index;
        depth = 1;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") {
      depth--;
      if (depth === 0) spans.push(text.slice(start, index + 1));
    }
  }
  return spans;
}
