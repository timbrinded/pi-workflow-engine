import { Type } from "typebox";
import { createHash } from "node:crypto";
import { Script } from "node:vm";
import type { ScriptLintWarning } from "./authoring-warnings.ts";
import type { ScriptErrorLocation } from "./run-diagnostics.ts";
import {
  attachScriptErrorLocation,
  countLines,
  formatScriptLineExcerpt,
  locateScriptError,
  scriptSourceUrl,
  scrubScriptSourceQuotes,
  sourcePosition,
  type CompiledScriptPosition,
} from "./script-error-location.ts";
import type { LoadedWorkflow, WorkflowApi, WorkflowMeta } from "./types.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import { parseWorkflowMeta } from "./workflow-module.ts";

/**
 * v1 inline workflow source contract:
 * - The script starts with `export const meta = { ... };` where the object is a pure literal.
 * - The script contains exactly one `export default async ...` workflow function with a block body,
 *   followed by nothing but an optional `;` and comments.
 * - Inline scripts must not use `import` or any exports other than `meta` and the default function.
 * - `Type` is injected lexically by the host; scripts must use that `Type`, not import typebox.
 *
 * Errors point at lines of the original script: the compiled function carries a `//# sourceURL` per script
 * content, and its frames map back past the wrapper to the line the author wrote.
 *
 * A lint over the code-only view rejects `Promise.all`/`allSettled`/`race` over `agent()` or `workflow()`
 * calls and warns about `phase()` inside fan-out callbacks; the run reports those warnings.
 */

export class InlineWorkflowCompileError extends Error {
  /**
   * Where in the script compilation failed, when known. The message names the line too, never its text: a parser
   * message that quotes a literal from it loses the literal.
   */
  readonly scriptLocation?: ScriptErrorLocation;

  constructor(message: string, scriptLocation?: ScriptErrorLocation) {
    super(message);
    this.name = "InlineWorkflowCompileError";
    if (scriptLocation !== undefined) this.scriptLocation = scriptLocation;
  }
}

type InlineWorkflowExecutor = (api: WorkflowApi, typebox: typeof Type) => Promise<unknown>;
type AsyncFunctionConstructor = new (...args: string[]) => InlineWorkflowExecutor;

const AsyncFunction = Object.getPrototypeOf(async function inlineWorkflowCompilerSentinel() {}).constructor as AsyncFunctionConstructor;

/** `async function anonymous(api,Type` and `) {`: the lines bun and node alike put before an AsyncFunction body. */
const ASYNC_FUNCTION_HEADER_LINES = 2;
/** `"use strict";` and `const workflow = (`: the compiled body's lines before the default expression. */
const WRAPPER_LINES = 2;

export function compileInlineWorkflow(source: string): LoadedWorkflow {
  const { workflow, lint } = compileLinted(source);
  rejectLintErrors(lint.errors);
  return workflow;
}

/** What `validateOnly` reports about a script that compiles but for its lint errors, which it lists instead of throwing. */
export interface InlineWorkflowPreflight {
  readonly meta: WorkflowMeta;
  readonly lint: ScriptLintResult;
  /** `agent(` calls in the code, strings and comments excluded: a static count, so a call in a loop counts once. */
  readonly agentCallSites: number;
}

/**
 * Compile a script without running it and report what a run would reject or warn about. Throws
 * `InlineWorkflowCompileError` for every failure but a lint error, as `compileInlineWorkflow` does.
 */
export function preflightInlineWorkflow(source: string): InlineWorkflowPreflight {
  const { workflow, lint, code } = compileLinted(source);
  return { meta: workflow.meta, lint, agentCallSites: [...code.matchAll(AGENT_CALL)].length };
}

/** Every compile step, the lint included, leaving its errors to the caller. */
function compileLinted(source: string): { readonly workflow: LoadedWorkflow; readonly lint: ScriptLintResult; readonly code: string } {
  const code = maskNonCode(source);
  rejectImportSyntax(code);
  const metaLiteral = extractMetaLiteral(source);
  const parsedMeta = parseWorkflowMeta(metaLiteral.value);
  if ("reason" in parsedMeta) throw new InlineWorkflowCompileError(parsedMeta.reason);

  const fingerprint = inlineScriptFingerprint(source);
  const url = scriptSourceUrl(parsedMeta.meta.name, fingerprint);
  const expression = extractDefaultWorkflowExpression(source, code, metaLiteral.endOffset, url);
  const { executor, position } = compileExecutor(source, expression, url);
  const lint = lintMaskedScript(source, code);
  const locate = (error: unknown) => locateScriptError(error, position);
  const workflow: LoadedWorkflow = {
    meta: parsedMeta.meta,
    default: async (api) => {
      try {
        return await executor(api, Type);
      } catch (error) {
        attachScriptErrorLocation(error, fingerprint, locate);
        throw error;
      }
    },
    source: { kind: "fingerprint", fingerprint },
    inlineScript: source,
    locateScriptError: locate,
    quoteScriptLine: (location, script) => formatScriptLineExcerpt(source, location, script),
    lintWarnings: lint.warnings,
  };
  return { workflow, lint, code };
}

/** A compiled script can import nothing, so the hash of its source is its whole identity. */
export function inlineScriptFingerprint(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

/** The script's pure-literal meta, read without compiling or running anything; undefined when it does not parse. */
export function readInlineWorkflowMeta(source: string): WorkflowMeta | undefined {
  try {
    const parsed = parseWorkflowMeta(extractMetaLiteral(source).value);
    return "meta" in parsed ? parsed.meta : undefined;
  } catch {
    return undefined;
  }
}

function extractMetaLiteral(source: string): { readonly value: unknown; readonly endOffset: number } {
  const start = skipWhitespace(source, 0);
  const prefix = /export\s+const\s+meta\s*=/y;
  prefix.lastIndex = start;
  const match = prefix.exec(source);
  if (!match || match.index !== start) {
    throw new InlineWorkflowCompileError("inline workflow must start with `export const meta = { ... }`;");
  }

  const objectStart = skipWhitespace(source, prefix.lastIndex);
  if (source[objectStart] !== "{") {
    throw new InlineWorkflowCompileError("inline workflow meta must be an object literal");
  }

  const parser = new LiteralParser(source, objectStart);
  const value = parser.parseValue();
  let endOffset = skipWhitespace(source, parser.offset);
  if (source[endOffset] === ";") endOffset++;

  return { value, endOffset };
}

/**
 * Enforce the no-`import` rule on code only, so prompts may mention imports. This is a lint
 * against honest mistakes, not a security boundary: inline code can still reach eval.
 */
function rejectImportSyntax(code: string): void {
  // `import` as a keyword: not part of a longer identifier, a `.import` member, or an `import:` key.
  const match = /(?<![\w$]|[^.]\.)import(?![\w$])(?!\s*:)(\s*\()?/.exec(code);
  if (!match) return;
  throw new InlineWorkflowCompileError(
    match[1] === undefined
      ? "inline workflows must not contain import statements; use injected Type instead"
      : "inline workflows must not use dynamic import()",
  );
}

/** A fan-out the compiler rejects, at its 1-based position in the original script. */
export interface ScriptLintError extends Required<ScriptErrorLocation> {
  readonly message: string;
}

export interface ScriptLintResult {
  readonly errors: readonly ScriptLintError[];
  readonly warnings: readonly ScriptLintWarning[];
}

const PROMISE_COMBINATOR_CALL = /(?<![\w$])Promise\s*\.\s*(all|allSettled|race)\s*\(/g;
const ORCHESTRATION_CALL = /(?<![\w$])(?:agent|workflow)\s*\(/g;
const API_FAN_OUT_CALL = /(?<![\w$])(?:parallel|pipeline)\s*\(/g;
const FAN_OUT_CALL = /(?<![\w$])(?:parallel|pipeline)\s*\(|\.\s*map\s*\(/g;
const PHASE_CALL = /(?<![\w$])phase\s*\(/g;
const AGENT_CALL = /(?<![\w$])agent\s*\(/g;
const PARALLEL_CALL = /(?<![\w$])parallel\s*\(/g;
/** A `.map(` whose callback's expression body calls `agent(` or `workflow(` itself, instead of returning a thunk that does. */
const EAGER_MAP_CALL = /\.\s*map\s*\(\s*(?:async\s+)?(?:\([^()]*\)|[\w$]+)\s*=>\s*(?:api\s*\.\s*)?(?:agent|workflow)\s*\(/g;

/** Why each combinator loses work over agents, and the api call that does not. */
const PROMISE_COMBINATOR_FIXES: Readonly<Record<string, string | undefined>> = {
  all: "rejects on the first failure and discards every other result; use api.parallel(thunks), where a failure becomes a null slot, or api.pipeline(items, ...stages)",
  allSettled: "skips the run's submission limit and sibling cancellation; use api.parallel(thunks, { settled: true })",
  race: "leaves the losing agents running and spending budget; use api.parallel(thunks) and choose among the results",
};

/**
 * The static lint the compiler applies, for any workflow source (a test also runs it over the built-ins).
 * Like the import rule it reads the code-only view, so prompts may mention `Promise.all(agent(...))`.
 */
export function lintWorkflowScript(source: string): ScriptLintResult {
  return lintMaskedScript(source, maskNonCode(source));
}

/**
 * Errors: `Promise.all`, `allSettled` or `race` whose bracketed argument calls `agent(` or `workflow(`, which
 * the engine cannot see as a fan-out. A call inside a nested `parallel(` or `pipeline(` is that fan-out's, and
 * those never reject on a recoverable failure, so combining them is fine. Also an error: a `parallel(` whose
 * argument is a `.map(` whose arrow calls `agent(`/`workflow(` directly, so it passes promises, not thunks
 * (the engine rejects that at run time too, but only after every agent has started). Warnings: `phase(` inside a
 * `parallel(`, `pipeline(` or `.map(` bracket. It aims for no false positives, not full coverage: agents a
 * helper defined outside the bracket starts go unseen.
 */
function lintMaskedScript(source: string, code: string): ScriptLintResult {
  const errors: ScriptLintError[] = [];
  const apiFanOuts = bracketRanges(code, API_FAN_OUT_CALL);
  for (const match of code.matchAll(PROMISE_COMBINATOR_CALL)) {
    const open = match.index + match[0].length - 1;
    const close = findClosingBracket(code, open) ?? code.length;
    const exposed = [...code.slice(open + 1, close).matchAll(ORCHESTRATION_CALL)].some((call) => {
      const at = open + 1 + call.index;
      return !apiFanOuts.some((fanOut) => fanOut.open > open && at > fanOut.open && at < fanOut.close);
    });
    if (!exposed) continue;
    const method = match[1] ?? "all";
    const { line, column } = sourcePosition(source, match.index);
    errors.push({
      line,
      column: column + 1,
      message: `Promise.${method} over agent() or workflow() calls ${PROMISE_COMBINATOR_FIXES[method] ?? ""}`,
    });
  }
  for (const parallelCall of bracketRanges(code, PARALLEL_CALL)) {
    for (const match of code.slice(parallelCall.open + 1, parallelCall.close).matchAll(EAGER_MAP_CALL)) {
      const at = parallelCall.open + 1 + match.index;
      // Only the argument's own `.map(` chain: a map nested in another bracket is not what parallel() receives.
      if (bracketDepth(code, parallelCall.open + 1, at) !== 0) continue;
      const { line, column } = sourcePosition(source, at);
      errors.push({
        line,
        column: column + 1,
        message:
          "api.parallel() takes functions, but this .map() callback calls agent() or workflow() directly, which starts every call as the array is built, outside the run's submission limit; write items.map((item) => () => api.agent(...))",
      });
    }
  }
  errors.sort((a, b) => a.line - b.line || a.column - b.column);

  const fanOuts = bracketRanges(code, FAN_OUT_CALL);
  const warnings: ScriptLintWarning[] = [];
  for (const match of code.matchAll(PHASE_CALL)) {
    if (!fanOuts.some(({ open, close }) => match.index > open && match.index < close)) continue;
    warnings.push({ kind: "phase_in_fan_out", line: sourcePosition(source, match.index).line });
  }
  return { errors, warnings };
}

/** The open and close offsets of each call bracket `pattern` (ending in its `(`) matches. */
function bracketRanges(code: string, pattern: RegExp): Array<{ readonly open: number; readonly close: number }> {
  return [...code.matchAll(pattern)].map((match) => {
    const open = match.index + match[0].length - 1;
    return { open, close: findClosingBracket(code, open) ?? code.length };
  });
}

/** Net open brackets of any kind in `code` from `start` up to `end`. */
function bracketDepth(code: string, start: number, end: number): number {
  let depth = 0;
  for (let index = start; index < end; index++) {
    const char = code[index];
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
  }
  return depth;
}

function rejectLintErrors(errors: readonly ScriptLintError[]): void {
  const [first] = errors;
  if (first === undefined) return;
  throw new InlineWorkflowCompileError(
    errors.map((error) => `inline workflow lint error at script line ${error.line}: ${error.message}`).join("\n"),
    { line: first.line, column: first.column },
  );
}

/** Source offsets of the default export's expression: from after `export default` to its closing brace. */
function extractDefaultWorkflowExpression(
  source: string,
  code: string,
  startOffset: number,
  url: string,
): { readonly start: number; readonly end: number } {
  const start = skipWhitespace(code, startOffset);
  if (start === code.length) throw new InlineWorkflowCompileError("inline workflow must export a default async function");
  const prefix = /export\s+default\b\s*/y;
  prefix.lastIndex = start;
  if (!prefix.test(code)) {
    throw new InlineWorkflowCompileError("inline workflow default export must directly follow the meta declaration");
  }

  const expressionStart = prefix.lastIndex;
  let expressionEnd: number;
  try {
    expressionEnd = defaultFunctionEnd(code, expressionStart);
  } catch (error) {
    if (!(error instanceof InlineWorkflowCompileError) || error.message !== UNCLOSED_BRACKET) throw error;
    throw locateUnclosedBracket(source, code, expressionStart, url) ?? error;
  }
  let after = skipWhitespace(code, expressionEnd);
  if (code[after] === ";") after = skipWhitespace(code, after + 1);
  if (after < code.length) {
    // An extra closing brace ends the function early and leaves the rest of its body behind it.
    const closed = sourcePosition(source, expressionEnd - 1).line;
    const trailing = sourcePosition(source, after).line;
    throw new InlineWorkflowCompileError(
      `inline workflow must not contain code after the default export, found at script line ${trailing} (the default export's function body closes at script line ${closed})`,
      { line: trailing },
    );
  }
  return { start: expressionStart, end: expressionEnd };
}

/**
 * The bracket scanner finds an unclosed bracket before the parser sees the script, with no line of its own.
 * A bracket closed by the wrong kind (`{ label: "a" ;` or `[1, 2;`) is the usual cause, so parse the rest of
 * the script as the compiler would wrap it and let the parser name the line. Undefined when the parser
 * errors only past the script's end, as it does for a bracket that is never closed at all.
 */
function locateUnclosedBracket(source: string, code: string, expressionStart: number, url: string): InlineWorkflowCompileError | undefined {
  // The contract allows one `;` after the export; inside the wrapper's parentheses it would be the first error.
  const end = Math.max(expressionStart, /;\s*$/.exec(code)?.index ?? source.length);
  const { body, position } = wrapDefaultExpression(source, { start: expressionStart, end }, url);
  const syntax = parseSyntaxError(body, position);
  return syntax === undefined
    ? undefined
    : new InlineWorkflowCompileError(`inline workflow syntax error at script line ${syntax.location.line}: ${syntax.message}`, syntax.location);
}

/**
 * End of the default export in the code-only view: the brace closing the function's block body.
 * The parser cannot find it, because `fn, 5` and `fn\n(api)` (an immediate call) both parse as
 * one expression; cutting here rejects them before any workflow code runs. Like the import rule,
 * this is a lint over the masked view, not a security boundary.
 */
function defaultFunctionEnd(code: string, start: number): number {
  const head = /async\s+(?<keyword>function\b)\s*(?:[A-Za-z_$][\w$]*\s*)?(?=\()|async\s*(?=\()|async\s+[A-Za-z_$][\w$]*\s*(?==>)/y;
  head.lastIndex = start;
  const match = head.exec(code);
  if (!match) {
    throw new InlineWorkflowCompileError("inline workflow default export must be an async function or async arrow function");
  }

  let cursor = head.lastIndex;
  if (code[cursor] === "(") cursor = skipWhitespace(code, closingBracket(code, cursor) + 1);
  if (match.groups?.keyword === undefined) {
    if (!code.startsWith("=>", cursor)) throw new InlineWorkflowCompileError("default async arrow workflow must use =>");
    cursor = skipWhitespace(code, cursor + 2);
  }
  if (code[cursor] !== "{") throw new InlineWorkflowCompileError("default async workflow must use a block body");
  return closingBracket(code, cursor) + 1;
}

const UNCLOSED_BRACKET = "inline workflow default export has an unclosed bracket";

function closingBracket(code: string, open: number): number {
  const close = findClosingBracket(code, open);
  if (close === undefined) throw new InlineWorkflowCompileError(UNCLOSED_BRACKET);
  return close;
}

/** Index of the bracket closing the one at `open`, counting every bracket kind in the code-only view. */
function findClosingBracket(code: string, open: number): number | undefined {
  let depth = 0;
  for (let index = open; index < code.length; index++) {
    const char = code[index];
    if (char === "(" || char === "[" || char === "{") depth++;
    else if ((char === ")" || char === "]" || char === "}") && --depth === 0) return index;
  }
  return undefined;
}

function compileExecutor(
  source: string,
  expression: { readonly start: number; readonly end: number },
  url: string,
): { readonly executor: InlineWorkflowExecutor; readonly position: CompiledScriptPosition } {
  const { body, position } = wrapDefaultExpression(source, expression, url);
  try {
    return { executor: new AsyncFunction("api", "Type", body), position };
  } catch (error) {
    const message = scrubScriptSourceQuotes(unknownErrorMessage(error));
    const location = parseSyntaxError(body, position)?.location;
    throw location === undefined
      ? new InlineWorkflowCompileError(`inline workflow default export did not compile: ${message}`)
      : new InlineWorkflowCompileError(`inline workflow syntax error at script line ${location.line}: ${message}`, location);
  }
}

/** The compiled function's body around the default expression, and where its lines sit in the original script. */
function wrapDefaultExpression(
  source: string,
  expression: { readonly start: number; readonly end: number },
  url: string,
): { readonly body: string; readonly position: CompiledScriptPosition } {
  const defaultExpression = source.slice(expression.start, expression.end);
  const start = sourcePosition(source, expression.start);
  const position: CompiledScriptPosition = {
    url,
    compiledLine: ASYNC_FUNCTION_HEADER_LINES + WRAPPER_LINES + 1,
    lineCount: countLines(defaultExpression),
    sourceLine: start.line,
    sourceColumn: start.column,
  };
  // The expression already ends at the function body's closing brace; the parentheses also make
  // the parser reject anything that is not a single expression.
  const body = `"use strict";\nconst workflow = (\n${defaultExpression}\n);\nreturn await workflow(api);\n//# sourceURL=${url}`;
  return { body, position };
}

/**
 * The AsyncFunction constructor's SyntaxError names no line, so parse the same function text with
 * `vm.Script`, whose error does. Parse only: the script is never run, and execution stays on the
 * AsyncFunction in the extension's own VM.
 */
function parseSyntaxError(
  body: string,
  position: CompiledScriptPosition,
): { readonly location: ScriptErrorLocation; readonly message: string } | undefined {
  try {
    new Script(`(async function anonymous(api,Type\n) {\n${body}\n})`, { filename: position.url });
  } catch (error) {
    const location = locateScriptError(error, position);
    return location === undefined ? undefined : { location: { line: location.line }, message: scrubScriptSourceQuotes(unknownErrorMessage(error)) };
  }
  return undefined;
}

class LiteralParser {
  private index: number;

  constructor(private readonly source: string, offset: number) {
    this.index = offset;
  }

  get offset(): number {
    return this.index;
  }

  parseValue(): unknown {
    this.skipWhitespace();
    const char = this.source[this.index];
    if (char === "{") return this.parseObject();
    if (char === "[") return this.parseArray();
    if (char === '"' || char === "'") return this.parseString(char);
    if (char === "-" || isDigit(char)) return this.parseNumber();
    if (this.source.startsWith("true", this.index)) return this.consumeKeyword("true", true);
    if (this.source.startsWith("false", this.index)) return this.consumeKeyword("false", false);
    if (this.source.startsWith("null", this.index)) return this.consumeKeyword("null", null);
    if (char === "`") this.fail("template literals are not allowed in inline workflow meta");
    this.fail(`unexpected token in inline workflow meta: ${char ?? "end of input"}`);
  }

  private parseObject(): Record<string, unknown> {
    const object: Record<string, unknown> = {};
    this.expect("{");
    this.skipWhitespace();
    if (this.peek() === "}") {
      this.index++;
      return object;
    }

    while (true) {
      this.skipWhitespace();
      if (this.source.startsWith("...", this.index)) this.fail("spread properties are not allowed in inline workflow meta");
      if (this.peek() === "[") this.fail("computed properties are not allowed in inline workflow meta");
      const key = this.parsePropertyKey();
      this.skipWhitespace();
      if (this.peek() !== ":") this.fail("inline workflow meta properties must use explicit key: value syntax");
      this.index++;
      object[key] = this.parseValue();
      this.skipWhitespace();
      const next = this.peek();
      if (next === ",") {
        this.index++;
        this.skipWhitespace();
        if (this.peek() === "}") {
          this.index++;
          return object;
        }
        continue;
      }
      if (next === "}") {
        this.index++;
        return object;
      }
      this.fail("expected `,` or `}` in inline workflow meta object");
    }
  }

  private parseArray(): unknown[] {
    const array: unknown[] = [];
    this.expect("[");
    this.skipWhitespace();
    if (this.peek() === "]") {
      this.index++;
      return array;
    }

    while (true) {
      array.push(this.parseValue());
      this.skipWhitespace();
      const next = this.peek();
      if (next === ",") {
        this.index++;
        this.skipWhitespace();
        if (this.peek() === "]") {
          this.index++;
          return array;
        }
        continue;
      }
      if (next === "]") {
        this.index++;
        return array;
      }
      this.fail("expected `,` or `]` in inline workflow meta array");
    }
  }

  private parsePropertyKey(): string {
    const char = this.peek();
    if (char === '"' || char === "'") return this.parseString(char);
    if (!isIdentifierStart(char)) this.fail("inline workflow meta property keys must be strings or identifiers");
    const start = this.index;
    this.index++;
    while (isIdentifierPart(this.peek())) this.index++;
    return this.source.slice(start, this.index);
  }

  private parseString(quote: string): string {
    this.expect(quote);
    let value = "";
    while (this.index < this.source.length) {
      const char = this.source[this.index];
      if (char === quote) {
        this.index++;
        return value;
      }
      if (char === "\\") {
        value += this.parseEscapeSequence();
        continue;
      }
      if (char === "\n" || char === "\r") this.fail("inline workflow meta strings must not contain raw newlines");
      value += char;
      this.index++;
    }
    this.fail("unterminated string in inline workflow meta");
  }

  private parseEscapeSequence(): string {
    this.expect("\\");
    const escaped = this.source[this.index];
    if (escaped === undefined) this.fail("unterminated escape sequence in inline workflow meta");
    this.index++;
    switch (escaped) {
      case '"':
      case "'":
      case "\\":
      case "/":
        return escaped;
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "u": {
        const hex = this.source.slice(this.index, this.index + 4);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) this.fail("invalid unicode escape in inline workflow meta");
        this.index += 4;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      default:
        this.fail(`unsupported escape sequence \\${escaped} in inline workflow meta`);
    }
  }

  private parseNumber(): number {
    const match = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    match.lastIndex = this.index;
    const parsed = match.exec(this.source);
    if (!parsed) this.fail("invalid number in inline workflow meta");
    this.index = match.lastIndex;
    return Number(parsed[0]);
  }

  private consumeKeyword<T>(keyword: string, value: T): T {
    this.index += keyword.length;
    if (isIdentifierPart(this.peek())) this.fail(`unexpected identifier after ${keyword} in inline workflow meta`);
    return value;
  }

  private skipWhitespace(): void {
    this.index = skipWhitespace(this.source, this.index);
  }

  private peek(): string | undefined {
    return this.source[this.index];
  }

  private expect(char: string): void {
    if (this.source[this.index] !== char) this.fail(`expected ${char} in inline workflow meta`);
    this.index++;
  }

  private fail(message: string): never {
    const { line, column } = sourcePosition(this.source, this.index);
    throw new InlineWorkflowCompileError(`${message} at script line ${line}`, { line, column: column + 1 });
  }
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "await", "case", "delete", "do", "else", "in", "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield",
]);
const CONTROL_HEAD_KEYWORDS = new Set(["for", "if", "while"]);

/**
 * Blank the contents of strings, template text, comments and regex literals, keeping offsets
 * and delimiters, so keyword and bracket checks see only code. A `/` after `]`, `}` or any `)`
 * but an `if`/`for`/`while` head's is read as division, so a regex literal opening a statement
 * after a block's `}` stays unmasked. The parser still decides whether a script is valid.
 */
function maskNonCode(source: string): string {
  const masked = source.split("");
  const blank = (start: number, end: number): number => {
    masked.fill(" ", start, end);
    return end;
  };
  // One entry per open brace; true when it is a template `${` whose `}` resumes template text.
  const braces: boolean[] = [];
  const templateText = (start: number): number => {
    for (let index = start; index < source.length; index++) {
      if (source[index] === "\\") index++;
      else if (source[index] === "`") return blank(start, index) + 1;
      else if (source.startsWith("${", index)) {
        braces.push(true);
        return blank(start, index) + 2;
      }
    }
    return blank(start, source.length);
  };
  // One entry per open paren; true when it opens an `if`/`for`/`while` head, after which `/` starts a regex.
  const parens: boolean[] = [];
  const controlHeadEnds = new Set<number>();

  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (source.startsWith("//", index)) {
      const newline = source.indexOf("\n", index);
      index = blank(index, newline === -1 ? source.length : newline);
    } else if (source.startsWith("/*", index)) {
      const close = source.indexOf("*/", index + 2);
      index = blank(index, close === -1 ? source.length : close + 2);
    } else if (char === '"' || char === "'") {
      index = blank(index + 1, quotedTextEnd(source, index + 1, char)) + 1;
    } else if (char === "`") {
      index = templateText(index + 1);
    } else if (char === "{") {
      braces.push(false);
      index++;
    } else if (char === "}") {
      index = braces.pop() === true ? templateText(index + 1) : index + 1;
    } else if (char === "(") {
      parens.push(CONTROL_HEAD_KEYWORDS.has(wordBefore(masked, index)));
      index++;
    } else if (char === ")") {
      if (parens.pop() === true) controlHeadEnds.add(index);
      index++;
    } else if (char === "/" && regexCanStart(masked, index, controlHeadEnds)) {
      const close = regexLiteralEnd(source, index + 1);
      index = close === undefined ? index + 1 : blank(index + 1, close) + 1;
    } else {
      index++;
    }
  }
  return masked.join("");
}

/** Index of the closing quote, or of the line break that leaves a broken string confined to one line. */
function quotedTextEnd(source: string, start: number, quote: string): number {
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === "\\") index++;
    else if (char === quote || char === "\n") return index;
  }
  return source.length;
}

/** Whether a `/` here starts a regex literal, judged by the code token before it. */
function regexCanStart(masked: readonly string[], slash: number, controlHeadEnds: ReadonlySet<number>): boolean {
  let end = slash - 1;
  while (end >= 0 && /\s/.test(masked[end])) end--;
  if (end < 0) return true;
  if (masked[end] === ")") return controlHeadEnds.has(end);
  if (/[\w$]/.test(masked[end])) return REGEX_PREFIX_KEYWORDS.has(wordBefore(masked, slash));
  return !/[\]}"'`]/.test(masked[end]);
}

/** The identifier or keyword ending just before `index`, skipping whitespace; empty when there is none. */
function wordBefore(masked: readonly string[], index: number): string {
  let end = index;
  while (end > 0 && /\s/.test(masked[end - 1])) end--;
  let start = end;
  while (start > 0 && /[\w$]/.test(masked[start - 1])) start--;
  return masked.slice(start, end).join("");
}

/** Index of the closing `/` of a regex literal body starting at `start`, if it closes on this line. */
function regexLiteralEnd(source: string, start: number): number | undefined {
  let inClass = false;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === "\\") index++;
    else if (char === "\n") return undefined;
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return index;
  }
  return undefined;
}

function skipWhitespace(source: string, start: number): number {
  let index = start;
  while (index < source.length && /\s/.test(source[index] ?? "")) index++;
  return index;
}

function isDigit(value: string | undefined): boolean {
  return value !== undefined && value >= "0" && value <= "9";
}

function isIdentifierStart(value: string | undefined): boolean {
  return value !== undefined && /[A-Za-z_$]/.test(value);
}

function isIdentifierPart(value: string | undefined): boolean {
  return value !== undefined && /[A-Za-z0-9_$]/.test(value);
}
