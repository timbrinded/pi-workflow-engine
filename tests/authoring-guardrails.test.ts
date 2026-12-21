import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { runWorkflowWithContext, type WorkflowContextOptions } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import {
  compileInlineWorkflow,
  InlineWorkflowCompileError,
  lintWorkflowScript,
} from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { ProgressTracker } from "../.pi/extensions/pi-workflow-engine/src/progress.ts";
import { RunDiagnostics } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import type { LoadedWorkflow, WorkflowMeta, WorkflowModule, WorkflowRef } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { BUILTIN_WORKFLOW_DEFINITIONS } from "../.pi/extensions/pi-workflow-engine/src/workflows.ts";
import { createRunContext, createTextSession } from "./agent-runner-fixtures.ts";

const TEXT_SESSION: CreateAgentSession = async () => createTextSession();

function script(body: string): string {
  return `export const meta = { name: "lint-probe" };\nexport default async function run(api) {\n${body}\n}`;
}

function compileError(source: string): InlineWorkflowCompileError {
  try {
    compileInlineWorkflow(source);
  } catch (error) {
    if (error instanceof InlineWorkflowCompileError) return error;
    throw error;
  }
  throw new Error("expected the script to be rejected");
}

function tracker(): ProgressTracker {
  return new ProgressTracker({ hasUI: false } as unknown as ExtensionContext, "authoring", "authoring-run");
}

function workflowModule(meta: WorkflowMeta, run: WorkflowModule["default"], extra: Partial<LoadedWorkflow> = {}): LoadedWorkflow {
  return { meta, default: run, source: { kind: "fingerprint", fingerprint: `authoring-test:${meta.name}` }, ...extra };
}

function contextOpts(resolveWorkflow?: (ref: WorkflowRef) => Promise<LoadedWorkflow>): WorkflowContextOptions {
  return { abortController: new AbortController(), submissionLimit: 16, resolveWorkflow, depth: 0, progressPrefix: "" };
}

test("the compiler rejects Promise.all, allSettled and race over agents or workflows, naming the line and the fix", () => {
  const all = compileError(script(`  const lenses = ["a", "b"];\n  return await Promise.all(lenses.map((lens) => api.agent(\`Review \${lens}\`, { profile: "small" })));`));
  assert.equal(
    all.message,
    "inline workflow lint error at script line 4: Promise.all over agent() or workflow() calls rejects on the first failure and discards every other result; use api.parallel(thunks), where a failure becomes a null slot, or api.pipeline(items, ...stages)",
  );
  assert.deepEqual(all.scriptLocation, { line: 4, column: 16 });

  const several = compileError(script([
    "  const settled = await Promise.allSettled([api.workflow(\"code-review\")]);",
    "  const first = await Promise .race([agent(\"x\"), agent(\"y\")]);",
    "  return { settled, first };",
  ].join("\n")));
  assert.deepEqual(several.message.split("\n"), [
    "inline workflow lint error at script line 3: Promise.allSettled over agent() or workflow() calls skips the run's submission limit and sibling cancellation; use api.parallel(thunks, { settled: true })",
    "inline workflow lint error at script line 4: Promise.race over agent() or workflow() calls leaves the losing agents running and spending budget; use api.parallel(thunks) and choose among the results",
  ]);
  assert.equal(several.scriptLocation?.line, 3);
});

test("the lint reads code only: Promise.all over other work, or agents named in strings and comments, compiles", () => {
  const mod = compileInlineWorkflow(script([
    "  // Promise.all(items.map(() => agent(\"x\"))) would lose results",
    "  const sizes = await Promise.all([1, 2].map(async (n) => n * 2));",
    "  const note = \"never Promise.all(agent(x)) here\";",
    "  const agents = await Promise.all([api.agents.remaining()]);",
    "  return { sizes, note, agents };",
  ].join("\n")));
  assert.deepEqual(mod.lintWarnings, []);
});

test("Promise.all over parallel() or pipeline() fan-outs compiles; an agent call beside them is still an error", () => {
  const mod = compileInlineWorkflow(script([
    "  const [found, staged] = await Promise.all([",
    "    api.parallel([\"a\", \"b\"].map((lens) => () => api.agent(lens, { profile: \"small\", tools: [] }))),",
    "    api.pipeline([1, 2], (item) => api.agent(String(item), { profile: \"small\", tools: [] })),",
    "  ]);",
    "  return { found, staged };",
  ].join("\n")));
  assert.deepEqual(mod.lintWarnings, []);

  const mixed = compileError(script("  return await Promise.all([api.parallel([() => api.agent(\"a\")]), api.agent(\"b\")]);"));
  assert.equal(mixed.scriptLocation?.line, 3);
  const inner = compileError(script("  return await api.parallel([() => Promise.all([api.agent(\"a\"), api.agent(\"b\")])]);"));
  assert.equal(inner.scriptLocation?.line, 3, "a combinator inside a fan-out thunk is still the script's own");
});

test("phase() inside a parallel, pipeline or map callback is a warning with its line; between stages it is fine", () => {
  const source = script([
    "  api.phase(\"Find\");",
    "  await api.parallel([() => { api.phase(\"Race\"); return api.agent(\"x\", { phase: \"Find\" }); }]);",
    "  await api.pipeline([1], async (item) => {",
    "    phase(\"Stage\");",
    "    return item;",
    "  });",
    "  [1].map(() => api.phase(\"Mapped\"));",
    "  api.phase(\"Synthesize\");",
    "  // inside a comment: parallel(() => phase(\"x\"))",
  ].join("\n"));

  assert.deepEqual(lintWorkflowScript(source).warnings, [
    { kind: "phase_in_fan_out", line: 4 },
    { kind: "phase_in_fan_out", line: 6 },
    { kind: "phase_in_fan_out", line: 9 },
  ]);
  assert.deepEqual(compileInlineWorkflow(source).lintWarnings, lintWorkflowScript(source).warnings);
});

test("the built-in workflows are lint-clean", () => {
  for (const { filename, path } of BUILTIN_WORKFLOW_DEFINITIONS) {
    assert.deepEqual(lintWorkflowScript(readFileSync(path, "utf8")), { errors: [], warnings: [] }, filename);
  }
});

test("an authoring example is logged once and kept up to three per kind, while every call is counted", () => {
  const diagnostics = new RunDiagnostics({ semaphore: new Semaphore(1) });
  const logs: string[] = [];
  const out = { log: (message: string) => logs.push(message) };
  for (const label of ["find:#", "find:#", "verify:#", "synth", "judge"]) diagnostics.recordAuthoringWarning("default_tools", label, out);
  diagnostics.recordAuthoringWarning("phase_in_fan_out", "script line 4", out, { distinct: true });
  diagnostics.recordAuthoringWarning("phase_in_fan_out", "script line 4", out, { distinct: true });

  const snapshot = diagnostics.snapshot();
  assert.deepEqual(snapshot.authoring, { default_tools: 5, phase_in_fan_out: 1 });
  assert.deepEqual(snapshot.authoringExamples, { default_tools: ["find:#", "verify:#", "synth"], phase_in_fan_out: ["script line 4"] });
  assert.deepEqual(logs.map((line) => line.split(": ")[0]), [
    "authoring warning default_tools (find:#)",
    "authoring warning default_tools (verify:#)",
    "authoring warning default_tools (synth)",
    "authoring warning phase_in_fan_out (script line 4)",
  ]);
  assert.match(logs[0] ?? "", /: no tools and no isolation, so it got pi's default tools \(edit and write included\) in the shared checkout; pass tools/);
});

test("agent() warns once per label pattern about default tools, host-model routing and undeclared phases", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress, semaphore: new Semaphore(4) });
  const meta: WorkflowMeta = { name: "routing", description: "", phases: [{ title: "Find", profile: "small" }, { title: "Verify" }] };
  const mod = workflowModule(meta, async (api) => {
    await api.parallel([1, 2, 3].map((index) => () => api.agent("find", { label: `find:${index}`, phase: "Find" })));
    await api.agent("verify", { label: "verify", phase: "Verfy", profile: "small", tools: [] });
    await api.agent("routed", { label: "routed", phase: "Find", toolHints: ["search"] });
    await api.agent("isolated", { label: "isolated", model: "test/x", isolation: "worktree" }).catch(() => undefined);
    return await api.agent("synth", { label: "synth", phase: "Verify", tools: [] });
  });

  await runWorkflowWithContext(rc, progress, mod, "", contextOpts());

  const snapshot = rc.diagnostics.snapshot();
  assert.deepEqual(snapshot.authoring, { default_tools: 3, no_model_route: 1, undeclared_phase: 1 });
  assert.deepEqual(snapshot.authoringExamples, {
    default_tools: ["find:#"],
    no_model_route: ["synth"],
    undeclared_phase: ['verify phase "Verfy"'],
  });
  assert.deepEqual(progress.snapshot().logs.filter((line) => line.startsWith("authoring ")).map((line) => line.split(": ")[0]), [
    "authoring warning default_tools (find:#)",
    'authoring warning undeclared_phase (verify phase "Verfy")',
    "authoring warning no_model_route (synth)",
  ]);
});

test("a script's lint warnings are reported once per run, a child's under its own name", async () => {
  const progress = tracker();
  const rc = createRunContext({ createSession: TEXT_SESSION, progress });
  const lintWarnings = [{ kind: "phase_in_fan_out", line: 7 }] as const;
  const child = workflowModule({ name: "child", description: "" }, async () => "child", { lintWarnings });
  const parent = workflowModule(
    { name: "parent", description: "" },
    async (api) => await api.parallel([() => api.workflow("child"), () => api.workflow("child")]),
    { lintWarnings },
  );

  await runWorkflowWithContext(rc, progress, parent, "", contextOpts(async () => child));

  const snapshot = rc.diagnostics.snapshot();
  assert.deepEqual(snapshot.authoring, { phase_in_fan_out: 2 });
  assert.deepEqual(snapshot.authoringExamples, { phase_in_fan_out: ["script line 7", "child script line 7"] });
  assert.equal(progress.snapshot().logs.filter((line) => line.startsWith("authoring warning phase_in_fan_out ")).length, 2);
});

test("the compiler rejects parallel() over a map whose callback starts agents directly, naming the line and the fix", () => {
  const eager = compileError(script([
    "  const files = [\"a.ts\", \"b.ts\"];",
    "  return await api.parallel(files.map((file) => api.agent(`Review ${file}`, { profile: \"small\", tools: [] })));",
  ].join("\n")));
  assert.equal(
    eager.message,
    "inline workflow lint error at script line 4: api.parallel() takes functions, but this .map() callback calls agent() or workflow() directly, which starts every call as the array is built, outside the run's submission limit; write items.map((item) => () => api.agent(...))",
  );
  assert.deepEqual(eager.scriptLocation, { line: 4, column: 34 });

  const variants = lintWorkflowScript(script([
    "  await api.parallel(xs.filter(Boolean).map(async (x) => agent(x)));",
    "  await parallel(names.map(name => api.workflow(name)), { settled: true });",
  ].join("\n")));
  assert.deepEqual(variants.errors.map((error) => error.line), [3, 4]);
});

test("parallel() over thunks, thunk factories, or a map nested in a thunk is not the eager-map error", () => {
  const source = script([
    "  const lens = (x) => () => api.agent(x, { profile: \"small\", tools: [] });",
    "  await api.parallel(xs.map((x) => () => api.agent(x, { profile: \"small\", tools: [] })));",
    "  await api.parallel(xs.map((x) => agentThunk(x)));",
    "  await api.parallel(xs.map(lens));",
    "  await api.parallel([() => api.pipeline(ys, (y) => api.agent(y, { profile: \"small\", tools: [] }))]);",
    "  // api.parallel(xs.map((x) => api.agent(x)))",
    "  const note = \"api.parallel(xs.map((x) => api.agent(x)))\";",
    "  return note;",
  ].join("\n"));
  assert.deepEqual(lintWorkflowScript(source).errors, []);
});
