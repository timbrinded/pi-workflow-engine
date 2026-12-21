import type { ScriptErrorLocation, ScriptErrorLocator } from "./run-diagnostics.ts";
import { truncateText } from "./text.ts";
import type { LoadedWorkflow } from "./types.ts";

/**
 * Where a compiled script's default expression sits in its original source and in the compiled function.
 * The compiler wraps the expression, so a stack frame's line is offset from the line the author wrote.
 */
export interface CompiledScriptPosition {
  /** The `//# sourceURL` that names the compiled function in stack frames. */
  readonly url: string;
  /** The line, as the compiled function's frames number it, holding the expression's first line. */
  readonly compiledLine: number;
  /** Lines the default expression spans. */
  readonly lineCount: number;
  /** 1-based source line of the expression's first line. */
  readonly sourceLine: number;
  /** 0-based source column at which the expression starts on that line (after `export default `). */
  readonly sourceColumn: number;
}

/**
 * A script error's location, attached to an error escaping a compiled script: the line that threw it, or for
 * an engine error the line that awaited the failing call.
 */
export interface AttachedScriptErrorLocation extends ScriptErrorLocation {
  /** Content fingerprint of the script the line belongs to: a nested `scriptPath` child has its own. */
  readonly scriptFingerprint: string;
}

/** The terminators JavaScript engines count when numbering lines; `\r\n` is one. */
const LINE_TERMINATOR = /\r\n|[\n\r\u2028\u2029]/g;
const SCRIPT_ERROR_LOCATION = Symbol.for("pi-workflow-engine.scriptErrorLocation");
const MAX_EXCERPT_LENGTH = 200;

/**
 * The `sourceURL` a compiled script's frames carry: distinct per script content, so a nested child's frames
 * never map against its parent's source. The name is reduced to URL- and regex-safe characters.
 */
export function scriptSourceUrl(name: string, fingerprint: string): string {
  const slug = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "workflow";
  return `pi-workflow/${slug}-${fingerprint.slice(0, 12)}.js`;
}

/** 1-based line and 0-based column of `offset` in `source`. */
export function sourcePosition(source: string, offset: number): { readonly line: number; readonly column: number } {
  let line = 1;
  let lineStart = 0;
  for (const match of source.slice(0, offset).matchAll(LINE_TERMINATOR)) {
    line++;
    lineStart = match.index + match[0].length;
  }
  return { line, column: offset - lineStart };
}

export function countLines(text: string): number {
  return text.split(LINE_TERMINATOR).length;
}

/**
 * Map the first stack frame naming `compiled.url` that falls inside the default expression to the original
 * script. A runtime frame reads `url:line:column`; a parse-only SyntaxError names `url:line` alone, so its
 * location has no column. Columns are the engine's own: bun and node point at different tokens of a throw.
 */
export function locateScriptError(error: unknown, compiled: CompiledScriptPosition): ScriptErrorLocation | undefined {
  const stack = readProperty(error, "stack");
  if (typeof stack !== "string") return undefined;
  const frame = new RegExp(`(?:^|[\\s(@])${escapeRegExp(compiled.url)}:(\\d+)(?::(\\d+))?`, "gm");
  for (const match of stack.matchAll(frame)) {
    const offset = Number(match[1]) - compiled.compiledLine;
    if (offset < 0 || offset >= compiled.lineCount) continue;
    const line = compiled.sourceLine + offset;
    if (match[2] === undefined) return { line };
    // Only the expression's first line shares its source line with the `export default ` the compiler cut.
    return { line, column: Number(match[2]) + (offset === 0 ? compiled.sourceColumn : 0) };
  }
  return undefined;
}

/**
 * Attach the location `locate` maps an error to onto the error object itself, as structured data beside its
 * message: the message reaches the run record, so it never carries the source line. The first script to
 * attach wins, so a nested child's own line survives as its error passes through the parent. Primitives and
 * frozen errors stay unlocated.
 */
export function attachScriptErrorLocation(error: unknown, scriptFingerprint: string, locate: ScriptErrorLocator): void {
  if (!isObjectLike(error) || scriptErrorLocation(error) !== undefined) return;
  const location = locate(error);
  if (location === undefined) return;
  try {
    Object.defineProperty(error, SCRIPT_ERROR_LOCATION, { value: { ...location, scriptFingerprint }, configurable: true });
  } catch {
    // A non-extensible or exotic error keeps its outcome, only without a location.
  }
}

/** The location a compiled script attached to an error it threw; undefined for any other error. */
export function scriptErrorLocation(error: unknown): AttachedScriptErrorLocation | undefined {
  const value = readProperty(error, SCRIPT_ERROR_LOCATION);
  if (!isObjectLike(value)) return undefined;
  const line = readProperty(value, "line");
  const column = readProperty(value, "column");
  const scriptFingerprint = readProperty(value, "scriptFingerprint");
  if (typeof line !== "number" || typeof scriptFingerprint !== "string") return undefined;
  return typeof column === "number" ? { line, column, scriptFingerprint } : { line, scriptFingerprint };
}

/**
 * `at script line 41: <source line>`, for transcript text only: the line may quote prompt text, so it never
 * enters an error message or a run record. `script` names the script, `child script` for a sub-workflow's.
 * Undefined when the script has no such line.
 */
export function formatScriptLineExcerpt(source: string, location: ScriptErrorLocation, script = "script"): string | undefined {
  if (!Number.isInteger(location.line) || location.line < 1) return undefined;
  const text = source.split(LINE_TERMINATOR)[location.line - 1];
  if (text === undefined) return undefined;
  return `at ${script} line ${location.line}: ${truncateText(text.trim(), MAX_EXCERPT_LENGTH)}`;
}

/** A string or template literal as an engine quotes it from source. */
const QUOTED_LITERAL = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;

/**
 * An engine message for an error in script code, without the script text it quotes, for the run record.
 * JavaScriptCore (bun) quotes the offending literal of a SyntaxError (`Unexpected string literal "…"`) and the
 * source expression of a TypeError (`(In 'agent("…")', 'agent' is undefined)`, `(evaluating 'a("…").b')`), and
 * a literal there may be prompt text. Those literals go; the message's identifiers and punctuation stay, as does
 * any message without those clauses, such as one the script threw itself.
 */
export function scrubScriptSourceQuotes(message: string): string {
  return message
    // `o.f is not a function. (In 'o.f("…")', 'o.f' is undefined)`: the sentence before it names the callee.
    .replace(/\s*\(In '[\s\S]*', '[\s\S]*?' is [^)]*\)$/, "")
    // `Unexpected string literal "…"`, `Unterminated regular expression literal '/…'`.
    .replace(/\b(literal) (?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g, "$1")
    // Greedy, so a single-quoted literal inside the expression does not end it.
    .replace(/\(evaluating '([\s\S]*)'\)/, (_clause, expression: string) => `(evaluating '${expression.replace(QUOTED_LITERAL, "<literal>")}')`);
}

/**
 * The line of `workflow`'s own script an error escaped from: the line it attached when it belongs to this
 * script, else this script's line that awaited the failing call (a nested child's own line names the child's
 * script). Undefined when `workflow` is not a compiled script or no frame of it maps.
 */
export function workflowErrorLocation(
  workflow: Pick<LoadedWorkflow, "source" | "locateScriptError">,
  error: unknown,
): ScriptErrorLocation | undefined {
  const { locateScriptError, source } = workflow;
  try {
    const attached = scriptErrorLocation(error);
    const own = source.kind !== "unverifiable" && attached?.scriptFingerprint === source.fingerprint;
    return own ? attached : locateScriptError?.(error);
  } catch {
    return undefined;
  }
}

/** The `at script line N: <text>` excerpt for an error that escaped `workflow`'s script, for transcript text only. */
export function quoteWorkflowErrorLine(
  workflow: Pick<LoadedWorkflow, "source" | "locateScriptError" | "quoteScriptLine">,
  error: unknown,
): string | undefined {
  const { quoteScriptLine } = workflow;
  if (!quoteScriptLine) return undefined;
  const location = workflowErrorLocation(workflow, error);
  if (location === undefined) return undefined;
  try {
    return quoteScriptLine(location);
  } catch {
    return undefined;
  }
}

function readProperty(value: unknown, key: PropertyKey): unknown {
  if (!isObjectLike(value)) return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function isObjectLike(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Stack frames kept while a script or one of its calls starts: the engine's own would fill V8's default 10. */
const SCRIPT_STACK_FRAMES = 50;

/** Start something whose errors must reach back to the script line that started it. */
export function withScriptFrames<T>(start: () => T): T {
  const frames = Error.stackTraceLimit;
  Error.stackTraceLimit = Math.max(frames, SCRIPT_STACK_FRAMES);
  try {
    return start();
  } finally {
    Error.stackTraceLimit = frames;
  }
}
