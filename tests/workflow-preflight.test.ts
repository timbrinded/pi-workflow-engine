import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  InlineWorkflowCompileError,
  lintWorkflowScript,
  preflightInlineWorkflow,
} from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { toolHintMatches } from "../.pi/extensions/pi-workflow-engine/src/tool-capabilities.ts";
import { formatWorkflowPreflight, workflowPreflightResult } from "../.pi/extensions/pi-workflow-engine/src/workflow-preflight.ts";
import { createToolInfo } from "./agent-runner-fixtures.ts";

const SCRIPT = `export const meta = { name: "preflight-probe", description: "Probe the preflight.", phases: [{ title: "Find", profile: "small" }, { title: "Verify" }] };
export default async function run(api) {
  // agent("in a comment") is not a call
  const prompt = "call agent( in a string";
  const found = await Promise.all([api.agent(prompt), api.agent("b")]);
  await api.parallel(found.map((item) => () => { api.phase("Race"); return agent(String(item)); }));
  return found;
}`;

test("a preflight lists lint errors instead of throwing, with the warnings and the agent() call sites in code", () => {
  const preflight = preflightInlineWorkflow(SCRIPT);

  assert.equal(preflight.meta.name, "preflight-probe");
  assert.deepEqual(preflight.lint, lintWorkflowScript(SCRIPT));
  assert.equal(preflight.lint.errors[0]?.line, 5);
  assert.deepEqual(preflight.lint.warnings, [{ kind: "phase_in_fan_out", line: 6 }]);
  assert.equal(preflight.agentCallSites, 3, "calls in comments and strings do not count");
});

test("a preflight still throws every compile failure that is not a lint error", () => {
  assert.throws(
    () => preflightInlineWorkflow('export const meta = { name: "broken" };\nexport default async function run(api) {\n  const x = ;\n}'),
    (error: unknown) => error instanceof InlineWorkflowCompileError && /script line 3/.test(error.message),
  );
  assert.throws(() => preflightInlineWorkflow("export default async () => {}"), InlineWorkflowCompileError);
});

test("tool hints match local tools for search and host MCP tools too for external-search", () => {
  const matches = toolHintMatches([
    createToolInfo("grep", "Search file contents"),
    createToolInfo("mcp__code__search", "Search the code index"),
    createToolInfo("mcp__tavily__search", "Search the web"),
    createToolInfo("web_fetch", "Fetch a URL and extract the page"),
    createToolInfo("edit", "Edit a file"),
  ]);

  assert.deepEqual(matches.search, [{ name: "grep", mcp: false }]);
  assert.deepEqual(matches["external-search"], [{ name: "mcp__tavily__search", mcp: true }, { name: "web_fetch", mcp: false }]);
});

test("the preflight report reads as a validation, and a script a run would reject is a failed call", () => {
  const preflight = preflightInlineWorkflow(SCRIPT);
  const result = workflowPreflightResult({
    kind: "script",
    ...preflight,
    capacity: "Workflow capacity: probe.",
    toolHints: { search: [{ name: "grep", mcp: false }], "external-search": [{ name: "mcp__tavily__search", mcp: true }] },
  });
  const text = result.content[0]?.text ?? "";

  assert.equal(result.isError, true);
  assert.deepEqual(result.details, {
    validateOnly: true,
    name: "preflight-probe",
    phases: ["Find", "Verify"],
    agentCallSites: 3,
    lintErrors: 1,
    lintWarnings: 1,
    error: "inline_lint_error",
  });
  assert.deepEqual(text.split("\n").slice(0, 5), [
    "Validated workflow script preflight-probe without running it: no run record, agent or budget was used.",
    'Meta: name "preflight-probe" · phases Find (small), Verify · description "Probe the preflight."',
    "agent() call sites: 3 (a static count: a call inside a loop or map runs once per item)",
    "Lint: 1 error, so a run of this script is rejected; 1 warning",
    `- error at script line 5: ${preflight.lint.errors[0]?.message}`,
  ]);
  assert.match(text, /\n- warning at script line 6: phase_in_fan_out: phase\(\) inside a parallel\/pipeline\/map callback races/);
  assert.match(text, /\nWorkflow capacity: probe\.\nTool hints: search → grep; external-search → mcp__tavily__search \(its MCP tools reach agents only in synchronous workflow tool runs\)$/);
});

test("a registered TypeScript workflow reports its meta without a lint or call-site count", () => {
  const lines = formatWorkflowPreflight({
    kind: "registered",
    meta: { name: "code-review", description: "" },
    capacity: "Workflow capacity: probe.",
    toolHints: { search: [], "external-search": [] },
  });

  assert.deepEqual(lines, [
    "Validated registered workflow code-review without running it: no run record, agent or budget was used.",
    'Meta: name "code-review" · no phases declared',
    "agent() call sites: not counted for a registered workflow",
    "Lint: not run (a registered TypeScript workflow is not an inline script)",
    "Workflow capacity: probe.",
    "Tool hints: search → none; external-search → none",
  ]);
});
