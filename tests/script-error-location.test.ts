import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { resolveWorkflowRef } from "../.pi/extensions/pi-workflow-engine/index.ts";
import { runWorkflowWithContext, type WorkflowContextOptions } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import {
  compileInlineWorkflow,
  inlineScriptFingerprint,
  InlineWorkflowCompileError,
} from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { ProgressTracker } from "../.pi/extensions/pi-workflow-engine/src/progress.ts";
import {
  formatScriptLineExcerpt,
  quoteWorkflowErrorLine,
  scriptErrorLocation,
  scriptSourceUrl,
  scrubScriptSourceQuotes,
} from "../.pi/extensions/pi-workflow-engine/src/script-error-location.ts";
import type { LoadedWorkflow, WorkflowRef } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { ProjectWorkflowRunStore } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { createRunContext } from "./agent-runner-fixtures.ts";
import { captureWorkflowExtension } from "./workflow-extension-fixtures.ts";

function tracker(): ProgressTracker {
  return new ProgressTracker({ hasUI: false } as unknown as ExtensionContext, "script-lines", "script-lines-run");
}

function contextOpts(resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>): WorkflowContextOptions {
  return { abortController: new AbortController(), submissionLimit: 16, resolveWorkflow, depth: 0, progressPrefix: "" };
}

/** Run a compiled script through the engine, as the workflow tool does, with no model sessions. */
async function runScript(
  mod: LoadedWorkflow,
  resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>,
): Promise<{ readonly outcome: { readonly value: unknown } | { readonly error: unknown }; readonly progress: ProgressTracker; readonly rc: ReturnType<typeof createRunContext> }> {
  const progress = tracker();
  const rc = createRunContext({
    createSession: async () => {
      throw new Error("no model sessions in script-line tests");
    },
    progress,
  });
  try {
    return { outcome: { value: await runWorkflowWithContext(rc, progress, mod, "", contextOpts(resolveWorkflow)) }, progress, rc };
  } catch (error) {
    return { outcome: { error }, progress, rc };
  }
}

function rejection(outcome: { readonly value: unknown } | { readonly error: unknown }): unknown {
  if (!("error" in outcome)) throw new Error("expected the script to fail");
  return outcome.error;
}

/** 1-based line of the only source line containing `marker`, so each test reads its expected line off the script. */
function lineOf(source: string, marker: string): number {
  const lines = source.split("\n");
  const index = lines.findIndex((line) => line.includes(marker));
  assert.ok(index >= 0 && lines.findIndex((line, other) => other > index && line.includes(marker)) < 0, `one line holds ${marker}`);
  return index + 1;
}

test("a top-level throw carries its original script line as structured data, never in its message", async () => {
  const source = [
    "export const meta = {",
    '  name: "located-top",',
    '  description: "Top-level throw",',
    "};",
    "",
    "export default async function run(api) {",
    "  const items = [api.args];",
    "  throw new TypeError(`no handler for ${items.length} items`);",
    "}",
  ].join("\n");
  const mod = compileInlineWorkflow(source);

  const error = rejection((await runScript(mod)).outcome);

  const line = lineOf(source, "no handler");
  assert.ok(error instanceof TypeError);
  assert.equal(error.message, "no handler for 1 items");
  const located = scriptErrorLocation(error);
  assert.equal(located?.line, line);
  assert.equal(located?.scriptFingerprint, inlineScriptFingerprint(source));
  assert.equal(typeof located?.column, "number");
  assert.equal(mod.locateScriptError?.(error)?.line, line);
  assert.equal(formatScriptLineExcerpt(source, { line }), "at script line 8: throw new TypeError(`no handler for ${items.length} items`);");
  assert.equal(quoteWorkflowErrorLine(mod, error), "at script line 8: throw new TypeError(`no handler for ${items.length} items`);");
});

test("a throw on the default export's first line maps its column past the cut `export default`", async () => {
  // Both throws start at column 33 of their source line: one shares its line with `export default`, which
  // the compiler moves to a line of its own; the other sits alone on the next line.
  const sameLine = 'export const meta = { name: "one-liner" };\nexport default async (api) => { throw new TypeError("first"); }';
  const ownLine = `export const meta = { name: "one-liner" };\nexport default async (api) => {\n${" ".repeat(32)}throw new TypeError("first"); }`;

  const sameLineError = rejection((await runScript(compileInlineWorkflow(sameLine))).outcome);
  const ownLineError = rejection((await runScript(compileInlineWorkflow(ownLine))).outcome);

  const first = scriptErrorLocation(sameLineError);
  const second = scriptErrorLocation(ownLineError);
  assert.equal(first?.line, 2);
  assert.equal(second?.line, 3);
  // Engines point at different tokens of a throw (bun the call's `(`, node `new`), but always inside it.
  assert.equal(first?.column, second?.column);
  const column = first?.column ?? 0;
  assert.ok(column >= 33 && column <= 33 + 'throw new TypeError("first");'.length, `column ${column} is inside the throw`);
});

test("a throw inside a parallel thunk logs the slot with its script line", async () => {
  const source = [
    'export const meta = { name: "fan-out-parallel", description: "" };',
    "export default async function run(api) {",
    "  return await api.parallel([",
    '    async () => "ok",',
    "    async () => {",
    "      const found = null;",
    "      return found.items;",
    "    },",
    "  ]);",
    "}",
  ].join("\n");

  const { outcome, progress, rc } = await runScript(compileInlineWorkflow(source));

  const line = lineOf(source, "found.items");
  assert.deepEqual(outcome, { value: ["ok", null] });
  const logged = progress.snapshot().logs.filter((entry) => entry.startsWith("parallel slot index 1 threw TypeError: "));
  assert.equal(logged.length, 1);
  assert.ok(logged[0]?.endsWith(` at script line ${line}`), logged[0]);
  assert.equal(rc.diagnostics.snapshot().scriptErrors[0]?.line, line);
});

test("a throw in a pipeline stage logs the item and stage with its script line", async () => {
  const source = [
    'export const meta = { name: "fan-out-pipeline", description: "" };',
    "export default async function run(api) {",
    "  return await api.pipeline(",
    "    [1, 2],",
    "    async (item) => item * 2,",
    "    async (doubled) => {",
    '      if (doubled > 2) throw new RangeError("too big");',
    "      return doubled;",
    "    },",
    "  );",
    "}",
  ].join("\n");

  const { outcome, progress } = await runScript(compileInlineWorkflow(source));

  assert.deepEqual(outcome, { value: [2, null] });
  assert.ok(
    progress.snapshot().logs.includes(`pipeline item index 1 stage 2 threw RangeError: too big at script line ${lineOf(source, "too big")}`),
    progress.snapshot().logs.join("\n"),
  );
});

test("a compile-time syntax error names its script line, with the line as structured data", () => {
  const source = [
    'export const meta = { name: "broken", description: "" };',
    "",
    "export default async (api) => {",
    "  const ok = 1;",
    "  const x = pick(,);",
    "  return x;",
    "}",
  ].join("\n");
  const strictOnly = 'export const meta = { name: "strict" };\nexport default async (api) => {\n  with (api) {}\n}';

  const failure = compileFailure(source);
  const strictFailure = compileFailure(strictOnly);

  assert.match(failure.message, /^inline workflow syntax error at script line 5: \S/);
  assert.deepEqual(failure.scriptLocation, { line: 5 });
  assert.doesNotMatch(failure.message, /pick/, "the message names the line, never its text");
  assert.deepEqual(strictFailure.scriptLocation, { line: 3 }, "the script compiles in strict mode");
});

test("a bracket closed by the wrong kind or an extra closing brace names its script line", () => {
  const meta = 'export const meta = { name: "brackets", description: "" };';
  const wrongKind = [meta, "export default async function run(api) {", '  await api.agent("x", { label: "a" ;', "  return 1;", "}"].join("\n");
  const extraBrace = [meta, "export default async function run(api) {", "  if (api.args) {", "    api.log(api.args);", "  }}", "  return 1;", "}"].join("\n");
  const trailing = [meta, "export default async (api) => { return 1; };", 'console.log("after");'].join("\n");

  const wrongKindFailure = compileFailure(wrongKind);
  assert.match(wrongKindFailure.message, /^inline workflow syntax error at script line 3: \S/);
  assert.deepEqual(wrongKindFailure.scriptLocation, { line: 3 });
  assert.doesNotMatch(wrongKindFailure.message, /label/, "the message names the line, never its text");

  // The extra brace closes the function on line 5, so the rest of its body is code after the export.
  const extraFailure = compileFailure(extraBrace);
  assert.equal(
    extraFailure.message,
    "inline workflow must not contain code after the default export, found at script line 6 (the default export's function body closes at script line 5)",
  );
  assert.deepEqual(extraFailure.scriptLocation, { line: 6 });
  assert.deepEqual(compileFailure(trailing).scriptLocation, { line: 3 }, "the one allowed `;` after the export is not the trailing code");

  // A bracket never closed at all leaves the parser nothing to name before the script ends.
  const neverClosed = [meta, "export default async function run(api) {", "  if (api.args) {", "    api.log(api.args);", "  return 1;", "}"].join("\n");
  const neverClosedFailure = compileFailure(neverClosed);
  assert.equal(neverClosedFailure.message, "inline workflow default export has an unclosed bracket");
  assert.equal(neverClosedFailure.scriptLocation, undefined);
});

test("an engine message loses the script literals it quotes, and keeps its identifiers, punctuation and other text", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    // JavaScriptCore's SyntaxError names the offending literal.
    [
      'Unexpected string literal "and list every party involved". Expected \')\' to end an argument list.',
      "Unexpected string literal. Expected ')' to end an argument list.",
    ],
    ["Unexpected string literal 'and list it'. Expected '}' to end an object literal.", "Unexpected string literal. Expected '}' to end an object literal."],
    ["Unterminated regular expression literal '/the merger plan'", "Unterminated regular expression literal"],
    // Its TypeError quotes the call, whose callee the sentence before already names.
    ['api.agnet is not a function. (In \'api.agnet("Summarise the merger", \'b\')\', \'api.agnet\' is undefined)', "api.agnet is not a function."],
    ["null is not an object (evaluating 'verdict.split')", "null is not an object (evaluating 'verdict.split')"],
    ["undefined is not an object (evaluating 'o.f('the merger', `plan`)[\"key\"].x')", "undefined is not an object (evaluating 'o.f(<literal>, <literal>)[<literal>].x')"],
    // Nothing else is touched: tokens, identifiers and a message the script threw itself.
    ["Unexpected token ')'. Expected '}' to end an object literal.", "Unexpected token ')'. Expected '}' to end an object literal."],
    ["Unexpected identifier 'bar'. Expected ';' after variable declaration.", "Unexpected identifier 'bar'. Expected ';' after variable declaration."],
    ['verdict "maybe" is not one of "yes" or "no"', 'verdict "maybe" is not one of "yes" or "no"'],
  ];
  for (const [message, scrubbed] of cases) assert.equal(scrubScriptSourceQuotes(message), scrubbed, message);
});

test("a script's syntax or type error never quotes its prompt text in the run record, a child script's included", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "workflow-script-quotes-"));
  const prompt = "Summarise the confidential merger plan";
  const child = [
    'export const meta = { name: "child", description: "" };',
    "export default async function run(api) {",
    `  return await api.agent("${prompt}"`,
    '    "and list every party involved", { tools: [] });',
    "}",
  ].join("\n");
  const parent = [
    'export const meta = { name: "parent", description: "" };',
    'export default async function run(api) { return await api.workflow({ scriptPath: "child.js" }); }',
  ].join("\n");
  const typo = [
    'export const meta = { name: "typo", description: "" };',
    "export default async function run(api) {",
    `  return await api.agnet("${prompt}", { tools: [] });`,
    "}",
  ].join("\n");
  const entries: SessionEntry[] = [];
  const ctx = {
    cwd,
    isProjectTrusted: () => true,
    model: undefined,
    modelRegistry: { find: () => undefined },
    sessionManager: { getSessionFile: () => undefined, getSessionId: () => "script-quotes", getEntries: () => entries, getBranch: () => entries },
    hasUI: false,
    signal: undefined,
  } as unknown as ExtensionContext;
  try {
    await writeFile(join(cwd, "child.js"), child);
    const { tool } = captureWorkflowExtension();
    await tool.execute("call-child-syntax", { script: parent }, undefined, () => {}, ctx);
    await tool.execute("call-type-error", { script: typo }, undefined, () => {}, ctx);

    const records = await new ProjectWorkflowRunStore(cwd).list();
    const message = (name: string): string => {
      const record = records.find((candidate) => candidate.workflow.name === name);
      return record !== undefined && "message" in record && typeof record.message === "string" ? record.message : "";
    };
    assert.match(message("parent"), new RegExp(`script line ${lineOf(child, "every party")}\\b`));
    assert.match(message("typo"), /api\.agnet is not a function/);
    for (const name of ["parent", "typo"]) {
      assert.doesNotMatch(message(name), /merger|every party/, `${name}: ${message(name)}`);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a malformed meta literal names its script line instead of a character offset", () => {
  const failure = compileFailure('export const meta = {\n  name: "bad",\n  owner: someone,\n};\nexport default async () => {}');

  assert.equal(failure.message, "unexpected token in inline workflow meta: s at script line 3");
  assert.deepEqual(failure.scriptLocation, { line: 3, column: 10 });
});

test("a nested scriptPath child maps its own errors against its own source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workflow-script-lines-"));
  const child = [
    'export const meta = { name: "child-script", description: "" };',
    "export default async function run(api) {",
    '  await api.parallel([async () => { throw new TypeError("child fan-out"); }]);',
    '  throw new TypeError("child top-level");',
    "}",
  ].join("\n");
  const parent = [
    "export const meta = {",
    '  name: "parent-script",',
    '  description: "",',
    "};",
    "",
    "export default async function run(api) {",
    '  api.log("starting");',
    '  return await api.workflow({ scriptPath: "child.js" });',
    "}",
  ].join("\n");
  try {
    await writeFile(join(dir, "child.js"), child);
    const parentMod = compileInlineWorkflow(parent);

    const { outcome, progress, rc } = await runScript(parentMod, (ref) => resolveWorkflowRef({ cwd: dir, isProjectTrusted: () => false }, ref));

    const error = rejection(outcome);
    const logs = progress.snapshot().logs;
    // A child's lines are named as the child's, so they are not read as lines of the run's own script.
    const fanOutLine = lineOf(child, "child fan-out");
    assert.ok(logs.includes(`child-script: parallel slot index 0 threw TypeError: child fan-out at child-script script line ${fanOutLine}`), logs.join("\n"));
    assert.ok(logs.includes(`workflow child.js failed: TypeError: child top-level at child-script script line ${lineOf(child, "child top-level")}`), logs.join("\n"));
    const diagnostics = rc.diagnostics.snapshot();
    assert.deepEqual(diagnostics.scriptErrors, [{
      kind: "parallel",
      indexes: [0],
      count: 1,
      workflow: "child-script",
      line: fanOutLine,
      name: "TypeError",
      message: "child fan-out",
      excerpt: `at child-script script line ${fanOutLine}: await api.parallel([async () => { throw new TypeError("child fan-out"); }]);`,
    }]);
    // The child's failure is reported as a failed sub-workflow, so the run it escapes does not count it again.
    assert.deepEqual([diagnostics.counts.scriptErrors, diagnostics.counts.subWorkflowFailures], [1, 1]);
    assert.equal(diagnostics.failureLine, lineOf(parent, "scriptPath"));
    // The child attached its own line first; the parent's locator reads only the parent's frames.
    assert.deepEqual(
      { line: scriptErrorLocation(error)?.line, scriptFingerprint: scriptErrorLocation(error)?.scriptFingerprint },
      { line: lineOf(child, "child top-level"), scriptFingerprint: inlineScriptFingerprint(child) },
    );
    assert.equal(parentMod.locateScriptError?.(error)?.line, lineOf(parent, "scriptPath"));
    // The run's own excerpt quotes the parent's line, the one its own script can fix.
    assert.equal(
      quoteWorkflowErrorLine(parentMod, error),
      `at script line ${lineOf(parent, "scriptPath")}: return await api.workflow({ scriptPath: "child.js" });`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an error that escapes the script counts as a script error once, a child's thrown primitive included", async () => {
  const source = [
    'export const meta = { name: "escapes", description: "" };',
    "export default async function run(api) {",
    "  const found = undefined;",
    "  return found.items;",
    "}",
  ].join("\n");
  const escaped = await runScript(compileInlineWorkflow(source));
  rejection(escaped.outcome);
  assert.equal(escaped.rc.diagnostics.snapshot().counts.scriptErrors, 1);
  assert.equal(escaped.rc.diagnostics.snapshot().failureLine, lineOf(source, "found.items"));

  // A thrown string cannot be marked as reported, so the sub-workflow step wraps it before it reaches the run.
  const child: LoadedWorkflow = {
    meta: { name: "primitive-child", description: "" },
    default: async () => {
      throw "plain string";
    },
    source: { kind: "fingerprint", fingerprint: "primitive-child" },
  };
  const parent = compileInlineWorkflow([
    'export const meta = { name: "primitive-parent", description: "" };',
    "export default async function run(api) {",
    '  return await api.workflow("primitive-child");',
    "}",
  ].join("\n"));
  const { outcome, rc } = await runScript(parent, async () => child);
  const error = rejection(outcome);
  assert.ok(error instanceof Error && error.message === "plain string", String(error));
  assert.equal(error.cause, "plain string");
  assert.deepEqual([rc.diagnostics.snapshot().counts.subWorkflowFailures, rc.diagnostics.snapshot().counts.scriptErrors], [1, 0]);
});

test("each script's sourceURL is distinct per content and safe for any meta name", () => {
  const fingerprint = inlineScriptFingerprint("a");
  assert.equal(scriptSourceUrl("my flow\n(v2)", fingerprint), `pi-workflow/my-flow-v2-${fingerprint.slice(0, 12)}.js`);
  assert.equal(scriptSourceUrl("", fingerprint), `pi-workflow/workflow-${fingerprint.slice(0, 12)}.js`);
  assert.notEqual(scriptSourceUrl("same", fingerprint), scriptSourceUrl("same", inlineScriptFingerprint("b")));
});

test("a script line excerpt is trimmed and bounded, and absent for a line the script lacks", () => {
  const source = `first\n    second line  \n${"x".repeat(500)}`;
  assert.equal(formatScriptLineExcerpt(source, { line: 2, column: 5 }), "at script line 2: second line");
  assert.equal(formatScriptLineExcerpt(source, { line: 3 })?.length, "at script line 3: ".length + 200);
  assert.equal(formatScriptLineExcerpt(source, { line: 4 }), undefined);
  assert.equal(formatScriptLineExcerpt(source, { line: 0 }), undefined);
});

test("a thrown primitive or frozen error still fails the run, only without a location", async () => {
  const primitive = rejection((await runScript(compileInlineWorkflow('export const meta = { name: "p" };\nexport default async () => { throw "plain"; }'))).outcome);
  const frozen = rejection((await runScript(compileInlineWorkflow('export const meta = { name: "f" };\nexport default async () => { throw Object.freeze(new Error("frozen")); }'))).outcome);

  assert.equal(primitive, "plain");
  assert.equal(scriptErrorLocation(primitive), undefined);
  assert.ok(frozen instanceof Error && frozen.message === "frozen");
  assert.equal(scriptErrorLocation(frozen), undefined);
});

function compileFailure(source: string): InlineWorkflowCompileError {
  try {
    compileInlineWorkflow(source);
  } catch (error) {
    if (error instanceof InlineWorkflowCompileError) return error;
    throw error;
  }
  throw new Error("expected a compile error");
}
