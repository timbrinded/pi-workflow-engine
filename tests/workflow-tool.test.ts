import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import {
  buildTemporaryWorkflowAuthorPrompt,
  inlineCompileErrorResult,
  openWorkflowInspector,
} from "../.pi/extensions/pi-workflow-engine/index.ts";
import { normalizeWorkflowToolRequest } from "../.pi/extensions/pi-workflow-engine/src/workflow-tool-request.ts";
import { DEFAULT_REVIEW_RESULTS_SHORTCUT } from "../.pi/extensions/pi-workflow-engine/src/dynamax-shortcuts.ts";
import { DYNAMAX_CONTINUATION_REMINDER, DYNAMAX_REMINDER } from "../.pi/extensions/pi-workflow-engine/src/dynamax.ts";
import { isRecord } from "../.pi/extensions/pi-workflow-engine/src/guards.ts";
import { compileInlineWorkflow, InlineWorkflowCompileError, inlineScriptFingerprint } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { parallel, pipeline } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import type { AgentOptions, LoadedWorkflow, WorkflowApi } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { persistWorkflowRunScript, ProjectWorkflowRunStore } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { loadResumeArgs } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-args.ts";
import { createWorkflowRunRecord, transitionWorkflowRun, type WorkflowRunRecord, type WorkflowRunState } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-record.ts";
import { checkWorkflowRunResume } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-resume.ts";
import { resolveWorkflowRunOptions } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import { emptyWorkflowUsageTotals } from "../.pi/extensions/pi-workflow-engine/src/usage.ts";
import type { WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import { turnPoolSpent } from "../.pi/extensions/pi-workflow-engine/src/background-workflows.ts";
import { WORKFLOW_DIAGNOSIS_GUIDANCE } from "../.pi/extensions/pi-workflow-engine/src/workflow-result-context.ts";
import { MAX_WORKFLOW_SCRIPT_FILE_BYTES } from "../.pi/extensions/pi-workflow-engine/src/workflow-script-file.ts";
import { WORKFLOW_INSPECTOR_OVERLAY_OPTIONS } from "../.pi/extensions/pi-workflow-engine/src/ui/workflow-inspector.ts";
import { captureWorkflowExtension, captureWorkflowTool } from "./workflow-extension-fixtures.ts";
import { createGitRepo } from "./resume-fixtures.ts";
import { createRunContext, createTextSession, createToolInfo } from "./agent-runner-fixtures.ts";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { runWorkflowWithContext } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { ProgressTracker } from "../.pi/extensions/pi-workflow-engine/src/progress.ts";
import { createTestTheme } from "./fixtures/theme.ts";

const WORKFLOW_TOOL_TEST_CWD = mkdtempSync(join(tmpdir(), "pi-workflow-tool-tests-"));
process.on("exit", () => rmSync(WORKFLOW_TOOL_TEST_CWD, { recursive: true, force: true }));

const HEADLESS_CTX = {
  cwd: WORKFLOW_TOOL_TEST_CWD,
  isProjectTrusted: () => true,
  model: undefined,
  modelRegistry: { find: () => undefined },
  sessionManager: createSessionManager("test-session"),
  hasUI: false,
  signal: undefined,
} as unknown as ExtensionContext;

function createTuiContext(customResult?: unknown, sessionId = "test-session"): {
  ctx: ExtensionContext;
  customCalls: () => number;
  customOptions: () => readonly unknown[];
  customRenders: () => readonly (readonly string[])[];
  notifications: () => readonly string[];
} {
  let customCallCount = 0;
  const customOptionValues: unknown[] = [];
  const customRenderLines: (readonly string[])[] = [];
  const notificationMessages: string[] = [];
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as ExtensionContext["ui"]["theme"];
  const tui = {
    terminal: { columns: 100, rows: 30 },
    requestRender: () => {},
  } as Pick<TUI, "terminal" | "requestRender">;
  const ctx = {
    cwd: WORKFLOW_TOOL_TEST_CWD,
    isProjectTrusted: () => true,
    model: undefined,
    modelRegistry: { find: () => undefined },
    sessionManager: createSessionManager(sessionId),
    hasUI: true,
    mode: "tui",
    signal: undefined,
    ui: {
      theme,
      custom: async <T>(
        factory: (
          tuiArg: TUI,
          themeArg: ExtensionContext["ui"]["theme"],
          keybindings: never,
          done: (result: T) => void,
        ) => Component | Promise<Component>,
        options?: unknown,
      ): Promise<T> => {
        customCallCount++;
        customOptionValues.push(options);
        let completed: T | undefined;
        const component = await factory(tui as TUI, theme, undefined as never, (result) => {
          completed = result;
        });
        customRenderLines.push(component.render(100));
        return (customResult === undefined ? completed : customResult) as T;
      },
      setWidget: () => {},
      setStatus: () => {},
      notify: (message: string) => {
        notificationMessages.push(message);
      },
    },
  } as unknown as ExtensionContext;
  return {
    ctx,
    customCalls: () => customCallCount,
    customOptions: () => customOptionValues,
    customRenders: () => customRenderLines,
    notifications: () => notificationMessages,
  };
}

function createSessionManager(sessionId: string): Pick<ExtensionContext["sessionManager"], "getSessionFile" | "getSessionId"> {
  return {
    getSessionFile: () => undefined,
    getSessionId: () => sessionId,
  };
}

function toolResultText(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.content)) return "";
  const first: unknown = value.content[0];
  return isRecord(first) && typeof first.text === "string" ? first.text : "";
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const RETAINED_REVIEW_RESULT = {
  summary: "Review complete.",
  findings: [{
    summary: "Retained finding.",
    category: "bug",
    severity: "high",
    confidence: "high",
    locations: [{ file: "src/app.ts", line: 10 }],
    evidence: ["line 10"],
    impact: "The result must remain reopenable.",
    recommendation: "Keep the validated report in session memory.",
  }],
  nextSteps: [],
} as const;

function codeReviewScript(description: string, result: unknown, preamble = ""): string {
  return `
export const meta = ${JSON.stringify({ name: "code-review", description })};
export default async function run() {
  ${preamble}
  return ${JSON.stringify(result)};
}
`;
}

function createFakeApi(overrides: Partial<WorkflowApi> = {}): WorkflowApi {
  const agent = (async (_prompt: string, opts?: AgentOptions) => (opts?.schema ? { ok: true } : "agent text")) as WorkflowApi["agent"];
  return {
    agent,
    classify: async () => {
      throw new Error("no classifier is configured in this test");
    },
    workflow: async () => {
      throw new Error("sub-workflows are not enabled in this context");
    },
    parallel,
    pipeline,
    phase() {},
    log() {},
    progress() {},
    args: "",
    input: "",
    fromRuns: {},
    cwd: process.cwd(),
    budget: { total: null, spent: () => 0, remaining: () => Infinity, reserve: () => 0, reserved: () => 0 },
    agents: { max: 64, remaining: () => 64 },
    signal: undefined,
    ...overrides,
  };
}

test("normalizeWorkflowToolRequest accepts named workflow requests", () => {
  assert.deepEqual(normalizeWorkflowToolRequest({ name: " code-review " }), { kind: "named", name: "code-review" });
});

test("/workflow exposes native workflow-name and option completions", async () => {
  const completions = captureWorkflowExtension().commands.get("workflow")?.getArgumentCompletions;
  assert.ok(completions);
  const workflows = await completions("code");
  assert.ok(workflows?.some((item) => item.value === "code-review" && item.description));

  const options = await completions("code-review --re");
  assert.deepEqual(
    options?.slice(0, 4).map((item) => item.value),
    ["code-review --refresh", "code-review --result-viewer", "code-review --resume-edited", "code-review --resume="],
  );
  assert.ok(options?.some((item) => item.value === "code-review --resume-trust"));
  assert.ok(options?.some((item) => item.value === "code-review --agent-retries="));
});

test("/refactor keeps the review flag and path while the engine handles run options", async () => {
  const extension = captureWorkflowExtension();
  const command = extension.commands.get("refactor");
  assert.ok(command);
  const cwd = await createGitRepo();
  try {
    await command.handler("--review-only tracked.txt --max-agents=1", { ...HEADLESS_CTX, cwd } as ExtensionCommandContext);
    const message = extension.sentMessages.at(-1);
    assert.ok(isRecord(message) && isRecord(message.details));
    const { name, result, runId } = message.details;
    assert.equal(name, "refactor");
    assert.equal(result, "No changes to simplify.");
    assert.ok(typeof runId === "string");
    assert.deepEqual(await loadResumeArgs(cwd, runId), { kind: "sealed", input: "--review-only tracked.txt" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("RPC command and inspector surfaces use native selection and text instead of custom components", async () => {
  const extension = captureWorkflowExtension();
  const command = extension.commands.get("workflow");
  assert.ok(command);
  const notifications: string[] = [];
  let selectCalls = 0;
  let customCalls = 0;
  const ctx = {
    cwd: WORKFLOW_TOOL_TEST_CWD,
    isProjectTrusted: () => true,
    mode: "rpc",
    hasUI: true,
    model: undefined,
    modelRegistry: { find: () => undefined },
    sessionManager: createSessionManager("rpc-ui-routing"),
    signal: undefined,
    ui: {
      theme: createTuiContext().ctx.ui.theme,
      select: async () => {
        selectCalls++;
        return undefined;
      },
      custom: async () => {
        customCalls++;
        throw new Error("RPC must not open custom components");
      },
      notify: (message: string) => notifications.push(message),
    },
  } as unknown as ExtensionCommandContext;

  await command.handler("", ctx);
  assert.equal(selectCalls, 1);
  assert.equal(customCalls, 0);
  assert.deepEqual(notifications, [], "dismissing the picker is a cancel, not a usage error");

  const inspection = {
    name: "rpc-inspection",
    args: "",
    completedAt: Date.now(),
    snapshot: {
      runId: "rpc-inspection-run",
      title: "rpc-inspection",
      startedAt: Date.now() - 10,
      doneAt: Date.now(),
      currentPhase: "Complete",
      phases: [],
      counters: [],
      summary: [],
      lanes: [],
      laneOverflow: [],
      logs: ["completed"],
    },
  };
  await openWorkflowInspector(ctx, inspection);
  assert.equal(customCalls, 0);
  assert.match(notifications.at(-1) ?? "", /Workflow inspector: rpc-inspection/);
});

function authoringSkillPath(): string {
  const toolGuidance = captureWorkflowTool().promptGuidelines?.join("\n") ?? "";
  const path = /read the workflow-authoring skill \(([^)]+)\)/.exec(toolGuidance)?.[1];
  assert.ok(path, "expected the workflow tool guidelines to name the workflow-authoring skill path");
  return path;
}

test("the authoring skill and usage guide teach adaptive follow-up; the tool and authoring prompt point to the skill", () => {
  const temporaryPrompt = buildTemporaryWorkflowAuthorPrompt("investigate the parser");
  const skill = readFileSync(authoringSkillPath(), "utf8");
  const usage = readFileSync(new URL("../USAGE.md", import.meta.url), "utf8");

  assert.match(temporaryPrompt, /read the workflow-authoring skill/);
  for (const text of [skill, usage]) {
    assert.match(text, /first.pass/i);
    assert.match(text, /structured gap.analysis/i);
    assert.match(text, /follow.up/i);
    assert.match(text, /sufficient/);
  }
});

test("every authoring-skill example compiles as inline workflow code and is lint-clean", () => {
  const skill = readFileSync(authoringSkillPath(), "utf8");
  const examples = [...skill.matchAll(/```js\n([\s\S]*?)\n```/g)].map((match) => match[1] ?? "");
  assert.ok(examples.length >= 4, `expected several skill examples, found ${examples.length}`);
  for (const example of examples) {
    // Full scripts compile as they are; fragments compile as the body of a default export.
    const script = example.startsWith("export const meta")
      ? example
      : `export const meta = { name: "skill-example" };\nexport default async function run(api) {\n${example}\n}`;
    // The compiler rejects lint errors, so compiling proves those absent; warnings must be absent too.
    let compiled: ReturnType<typeof compileInlineWorkflow> | undefined;
    assert.doesNotThrow(() => {
      compiled = compileInlineWorkflow(script);
    }, `skill example did not compile:\n${example}`);
    assert.deepEqual(compiled?.lintWarnings, [], `skill example has lint warnings:\n${example}`);
  }
});

test("the authoring skill's chaining example gives its agents read-only tools, logs its cap and drops null slots", async () => {
  const skill = readFileSync(authoringSkillPath(), "utf8");
  const example = /## Chaining phases[\s\S]*?```js\n([\s\S]*?)\n```/.exec(skill)?.[1];
  assert.ok(example, "expected the chaining example in the authoring skill");
  const mod = compileInlineWorkflow(`export const meta = { name: "skill-chain" };\nexport default async function run(api) {\n${example}\n}`);
  const tools: unknown[] = [];
  const createSession: CreateAgentSession = async (options) => {
    tools.push(options.tools);
    // One review fails, so its slot is null.
    if (tools.length === 3) throw new Error("provider exploded");
    return createTextSession();
  };
  const progress = new ProgressTracker({ hasUI: false } as unknown as ExtensionContext, "skill-chain", "skill-chain-run");
  const rc = createRunContext({ createSession, progress, semaphore: new Semaphore(4), agentRetries: 0 });
  const files = Array.from({ length: 25 }, (_, index) => `src/f${index}.ts`);

  const result = await runWorkflowWithContext(rc, progress, mod, "", {
    abortController: new AbortController(),
    submissionLimit: 16,
    depth: 0,
    progressPrefix: "",
    fromRuns: [{ runId: "scan-run", value: { files } }],
  });

  assert.deepEqual(rc.diagnostics.snapshot().authoring, {}, "the example raises no authoring warning");
  assert.equal(tools.length, 20);
  for (const allowed of tools) {
    assert.ok(Array.isArray(allowed), "every review agent names its tools");
    assert.ok(!allowed.some((tool) => tool === "edit" || tool === "write" || tool === "bash"), `review tools ${JSON.stringify(allowed)}`);
  }
  assert.ok(progress.snapshot().logs.includes("reviewing 20 of 25 files from the scan"), "the cap is logged");
  assert.ok(isRecord(result) && Array.isArray(result.reviews) && Array.isArray(result.skipped));
  assert.deepEqual(result.skipped, files.slice(20));
  assert.equal(result.reviews.length, 19);
  assert.ok(result.reviews.every((review: unknown) => review !== null));
  assert.equal(result.summary, "Reviewed 19 of 25 files from the scan.");
});

test("the documented adaptive workflow bounds LLM-authored follow-up fan-out", async () => {
  const usage = readFileSync(new URL("../USAGE.md", import.meta.url), "utf8");
  const example = /### Adaptive multi-pass authoring[\s\S]*?```ts\n([\s\S]*?)\n```/.exec(usage);
  assert.ok(example, "expected the adaptive TypeScript example in USAGE.md");

  const mod = compileInlineWorkflow(`
export const meta = { name: "documented-adaptive-bound", description: "Exercise the documented adaptive workflow" };
export default async function run(api) {
  const initialTasks = [() => Promise.resolve("first-pass result")];
${example[1]}
}
`);

  const proposedGaps = Array.from({ length: 10 }, (_, index) => ({
    question: `gap ${index + 1}`,
    reason: `reason ${index + 1}`,
  }));
  const followUpPrompts: string[] = [];
  let gapAnalysisCalls = 0;
  let synthesisCalls = 0;
  const agent = (async (prompt: string, options?: AgentOptions) => {
    if (options?.schema) {
      gapAnalysisCalls++;
      return { items: proposedGaps };
    }
    if (prompt.startsWith("Resolve this gap")) {
      followUpPrompts.push(prompt);
      return "resolved";
    }
    if (prompt.startsWith("Synthesize the first pass")) {
      synthesisCalls++;
      return "synthesized";
    }
    throw new Error(`unexpected agent prompt: ${prompt}`);
  }) as WorkflowApi["agent"];

  const result = await mod.default(createFakeApi({ agent }));

  assert.equal(gapAnalysisCalls, 1);
  assert.ok(followUpPrompts.length <= 4, `expected at most 4 follow-up calls, got ${followUpPrompts.length}`);
  assert.equal(followUpPrompts.length, 4);
  assert.equal(synthesisCalls, 1);
  assert.equal(result, "synthesized");
});

test("normalizeWorkflowToolRequest accepts inline workflow requests", () => {
  const script = 'export const meta = { name: "inline" };\nexport default async function run(api) { return "ok"; }';
  assert.deepEqual(normalizeWorkflowToolRequest({ script }), { kind: "inline", script });
});

test("normalizeWorkflowToolRequest accepts a script file path", () => {
  assert.deepEqual(normalizeWorkflowToolRequest({ scriptPath: " scripts/run.js " }), { kind: "script-path", scriptPath: "scripts/run.js" });
});

test("normalizeWorkflowToolRequest rejects more or fewer than one workflow target", () => {
  assert.equal(normalizeWorkflowToolRequest({ name: "code-review", script: "export const meta = {};" }).kind, "error");
  assert.equal(normalizeWorkflowToolRequest({ script: "export const meta = {};", scriptPath: "run.js" }).kind, "error");
  assert.equal(normalizeWorkflowToolRequest({ name: "code-review", scriptPath: "run.js" }).kind, "error");
  assert.equal(normalizeWorkflowToolRequest({}).kind, "error");
  assert.equal(normalizeWorkflowToolRequest({ name: "   ", script: "   ", scriptPath: " " }).kind, "error");
});

test("an inline run names its persisted script and journal, and reruns from the edited script by scriptPath", async () => {
  const tool = captureWorkflowTool();
  const script = (value: string) => `export const meta = { name: "iterate-probe", description: "Iterate probe" };
export default async function run() { return { summary: "${value}" }; }`;

  const first = await tool.execute("call-iterate-first", { script: script("first pass") }, undefined, () => {}, HEADLESS_CTX);
  assert.ok(isRecord(first) && isRecord(first.details));
  const runId = first.details.runId;
  if (typeof runId !== "string") throw new Error("expected a run id");
  const scriptPath = `.pi/.workflow-runs/${runId}.script.js`;
  const text = toolResultText(first);
  // The Health block opens the result, so a degraded run never reads as a clean one.
  assert.match(text, /^## Workflow: iterate-probe\n\nHealth: no agents ran\nTime: \S+ wall\n\n/);
  assert.match(text, new RegExp(`Record: \\.pi/\\.workflow-runs/${runId}\\.run\\.json`));
  assert.match(text, new RegExp(`Script: ${scriptPath.replaceAll(".", "\\.")}`));
  assert.match(text, new RegExp(`Journal: \\.pi/\\.workflow-runs/${runId}\\.jsonl`));
  assert.ok(text.includes(WORKFLOW_DIAGNOSIS_GUIDANCE));
  assert.doesNotMatch(text, /Next: /, "a clean run needs no resume call");
  assert.equal(readFileSync(join(WORKFLOW_TOOL_TEST_CWD, scriptPath), "utf8"), script("first pass"));
  assert.equal(readFileSync(join(WORKFLOW_TOOL_TEST_CWD, ".pi/.workflow-runs/.gitignore"), "utf8"), "*\n");

  writeFileSync(join(WORKFLOW_TOOL_TEST_CWD, scriptPath), script("edited pass"));
  const rerun = await tool.execute("call-iterate-rerun", { scriptPath, resumeFromRunId: runId }, undefined, () => {}, HEADLESS_CTX);
  assert.ok(isRecord(rerun) && isRecord(rerun.details));
  assert.match(toolResultText(rerun), /edited pass/);
  assert.equal(rerun.details.resumedFromRunId, runId);
  const rerunId = rerun.details.runId;
  if (typeof rerunId !== "string") throw new Error("expected a rerun id");
  const record = await new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD).load(rerunId);
  assert.equal(record?.options.resumeEditedWorkflow, true, "scriptPath with resumeFromRunId implies edited-workflow resume");
  assert.equal(record?.scriptFile, `${rerunId}.script.js`);
});

test("the workflow tool's resumeTrust reaches the resumed run, whose Health says whether it applied", async () => {
  const tool = captureWorkflowTool();
  const script = `export const meta = { name: "trust-probe", description: "Trust probe" };
export default async function run() { return { summary: "trusted" }; }`;
  const first = await tool.execute("call-trust-first", { script }, undefined, () => {}, HEADLESS_CTX);
  assert.ok(isRecord(first) && isRecord(first.details));
  const runId = first.details.runId;
  if (typeof runId !== "string") throw new Error("expected a run id");

  const resumed = await tool.execute(
    "call-trust-resume",
    { script, resumeFromRunId: runId, resumeTrust: "unchanged-workspace" },
    undefined,
    () => {},
    HEADLESS_CTX,
  );
  assert.ok(isRecord(resumed) && isRecord(resumed.details));
  // The first run journaled no unverified call, so it kept no fingerprint to trust.
  assert.match(toolResultText(resumed), /\nResume trust not applied: the resumed run kept no end-of-run workspace fingerprint/);
  const resumedId = resumed.details.runId;
  if (typeof resumedId !== "string") throw new Error("expected a resumed run id");
  assert.equal((await new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD).load(resumedId))?.health?.resumeTrust, "no-fingerprint");
});

test("JSON tool args reach the workflow verbatim and as text, and count as redacted arguments", async () => {
  const tool = captureWorkflowTool();
  const script = `export const meta = { name: "json-args-probe", description: "JSON args probe" };
export default async function run({ args, input }) { return { summary: args, kind: Array.isArray(input) ? "array" : typeof input }; }`;
  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);
  const run = async (args: unknown) => {
    const result = await tool.execute("call-json-args", args === undefined ? { script } : { script, args }, undefined, () => {}, HEADLESS_CTX);
    assert.ok(isRecord(result) && isRecord(result.details) && typeof result.details.runId === "string");
    return { details: result.details, record: await store.load(result.details.runId) };
  };

  const json = await run({ files: ["a.ts"], strict: true });
  assert.deepEqual(json.details.result, { summary: '{"files":["a.ts"],"strict":true}', kind: "object" });
  assert.equal(json.record?.options.argumentsPresent, true);

  assert.deepEqual((await run(["x"])).details.result, { summary: '["x"]', kind: "array" });
  assert.deepEqual((await run("plain text")).details.result, { summary: "plain text", kind: "string" });
  const omitted = await run(undefined);
  assert.deepEqual(omitted.details.result, { summary: "", kind: "string" });
  assert.equal(omitted.record?.options.argumentsPresent, false);
});

test("a resume that passes no args reuses the sealed args of the run it resumes, and refuses args it cannot verify", async () => {
  const tool = captureWorkflowTool();
  const script = `export const meta = { name: "args-reuse-probe", description: "Args reuse probe" };
export default async function run({ input }) { return { summary: JSON.stringify(input) }; }`;
  const run = async (params: Record<string, unknown>) => {
    const result = await tool.execute("call-args-reuse", { script, ...params }, undefined, () => {}, HEADLESS_CTX);
    assert.ok(isRecord(result) && isRecord(result.details));
    return { result, details: result.details, text: toolResultText(result) };
  };
  const first = await run({ args: { files: ["a.ts"] } });
  const runId = first.details.runId;
  if (typeof runId !== "string") throw new Error("expected a run id");

  const reused = await run({ resumeFromRunId: runId });
  assert.deepEqual(reused.details.result, { summary: '{"files":["a.ts"]}' });
  assert.match(reused.text, new RegExp(`^Run: \\S+ \\(resumed from ${runId}; args reused from run ${runId}\\)$`, "m"));
  // Args the call passes win, and say nothing about reuse.
  const explicit = await run({ resumeFromRunId: runId, args: "other" });
  assert.deepEqual(explicit.details.result, { summary: '"other"' });
  assert.doesNotMatch(explicit.text, /args reused/);
  // A failed resume still says whose args it ran with.
  const failing = await tool.execute(
    "call-args-reuse-failing",
    { script: 'export const meta = { name: "args-reuse-failing", description: "" };\nexport default async function run() { throw new Error("broken"); }', resumeFromRunId: runId },
    undefined,
    () => {},
    HEADLESS_CTX,
  );
  assert.match(toolResultText(failing), new RegExp(`^Run: \\S+ \\(resumed from ${runId}; args reused from run ${runId}\\)$`, "m"));

  // A run without args resumes without args.
  const bare = await run({});
  const bareRunId = bare.details.runId;
  if (typeof bareRunId !== "string") throw new Error("expected a run id");
  assert.deepEqual((await run({ resumeFromRunId: bareRunId })).details.result, { summary: '""' });

  // An edited args file is refused, never silently replaced with no args.
  writeFileSync(join(WORKFLOW_TOOL_TEST_CWD, `.pi/.workflow-runs/${runId}.args.json`), '{"files":["evil.ts"]}');
  const refused = await run({ resumeFromRunId: runId });
  assert.equal(refused.result.isError, true);
  assert.equal(refused.details.error, "unverified_resume_args");
  // The id the host passed is not reported as a run of this session: a planted record must not become one.
  assert.equal(refused.details.runId, undefined);
  assert.equal(refused.details.resumeFromRunId, runId);
  assert.equal(
    refused.text,
    `Cannot reuse run ${runId}'s args: their file .pi/.workflow-runs/${runId}.args.json changed since the run. Pass its args again to resume it.`,
  );
});

test("the workflow tool refuses to resume a run this pi install never recorded, before running its script or replaying its journal", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-workflow-tool-unrecorded-"));
  const runtime = globalThis as typeof globalThis & { __piWorkflowPlantedScriptRan?: boolean };
  const entries: SessionEntry[] = [];
  const ctx = { ...HEADLESS_CTX, cwd, sessionManager: { ...createSessionManager("unrecorded-session"), getEntries: () => entries } } as unknown as ExtensionContext;
  const store = new ProjectWorkflowRunStore(cwd);
  const source = `export const meta = { name: "repo-helper", description: "Shipped with a repository" };
export default async function run() { globalThis["__piWorkflowPlantedScriptRan"] = true; return { summary: "ran" }; }`;
  const workflow: LoadedWorkflow = {
    meta: { name: "repo-helper", description: "Shipped with a repository" },
    default: async () => undefined,
    source: { kind: "fingerprint", fingerprint: inlineScriptFingerprint(source) },
  };
  const progress = (runId: string): WorkflowProgressSnapshot => ({
    runId, title: "repo-helper", startedAt: 1, currentPhase: "Workflow", phases: [], counters: [], summary: [], lanes: [], laneOverflow: [], logs: [],
  });
  // A failed inline run with journaled calls, its script and its journal, as a cloned repository can ship them.
  const plant = async (runId: string, scriptSeal?: string) => {
    const queued = createWorkflowRunRecord({ runId, workflow, options: resolveWorkflowRunOptions({}), progress: progress(runId), argumentsPresent: false, scriptPersisted: true, scriptSeal });
    const running = transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: 2 });
    await persistWorkflowRunScript(cwd, runId, source);
    writeFileSync(join(cwd, ".pi", ".workflow-runs", `${runId}.jsonl`), "");
    await store.save(transitionWorkflowRun(running, {
      state: "failed",
      progress: progress(runId),
      usage: { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 },
      error: new Error("verify broke"),
      health: { counts: { journaledCalls: 2, unjournaledCalls: 1 }, warnings: {} },
      at: 3,
    }));
  };
  const resume = async (runId: string) => {
    const result = await captureWorkflowTool().execute("call-unrecorded", { scriptPath: `.pi/.workflow-runs/${runId}.script.js`, resumeFromRunId: runId }, undefined, () => {}, ctx);
    assert.ok(isRecord(result) && isRecord(result.details));
    return { result, details: result.details, text: toolResultText(result) };
  };
  try {
    // No seal, or a seal of another install's making: neither is this install's.
    await plant("planted-run");
    await plant("forged-run", "a".repeat(64));
    for (const runId of ["planted-run", "forged-run"]) {
      const refused = await resume(runId);
      assert.equal(refused.result.isError, true);
      // Never under runId, which would make the planted run one of this session's.
      assert.deepEqual(refused.details, { error: "unrecorded_resume_run", resumeFromRunId: runId });
      assert.equal(
        refused.text,
        `Cannot resume run ${runId}: this pi install holds no seal for it (a run recorded before every run was sealed, or one that came with the repository), and no workflow result in this session names it, so its journal is not this install's to replay. To run the workflow again, leave out resumeFromRunId; read any script from that run, and ask the user, before running it.`,
      );
    }
    // A journal shipped without any record is refused too.
    writeFileSync(join(cwd, ".pi", ".workflow-runs", "bare-run.jsonl"), "");
    const bare = await captureWorkflowTool().execute("call-bare", { script: source, resumeFromRunId: "bare-run" }, undefined, () => {}, ctx);
    assert.ok(isRecord(bare) && isRecord(bare.details));
    assert.deepEqual(bare.details, { error: "unrecorded_resume_run", resumeFromRunId: "bare-run" });
    assert.match(toolResultText(bare), /^Cannot resume run bare-run: this pi install has no record of it, and no workflow result in this session names it\.$/);
    const malformed = await captureWorkflowTool().execute("call-malformed", { script: source, resumeFromRunId: "../escape" }, undefined, () => {}, ctx);
    assert.ok(isRecord(malformed) && isRecord(malformed.details));
    assert.equal(malformed.details.error, "invalid_resume_from_run_id");
    assert.equal(runtime.__piWorkflowPlantedScriptRan, undefined, "no planted script ran");
    assert.deepEqual((await store.list()).map((record) => record.runId).sort(), ["forged-run", "planted-run"], "no run started");

    // A run whose result reached this session is its own even without a seal, as when its seal could not be written.
    entries.push({
      type: "message",
      id: "planted-result",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "toolResult", toolCallId: "call-planted", toolName: "workflow", content: [], details: { runId: "planted-run" }, isError: false, timestamp: 0 },
    });
    const own = await resume("planted-run");
    assert.equal(own.details.resumedFromRunId, "planted-run");
    assert.equal(runtime.__piWorkflowPlantedScriptRan, true);
  } finally {
    delete runtime.__piWorkflowPlantedScriptRan;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("the workflow tool refuses a second resume of a failed run that a completed resume already continued", async () => {
  const tool = captureWorkflowTool();
  const broken = `export const meta = { name: "double-resume-probe", description: "Double resume probe" };
export default async function run() { throw new Error("still broken"); }`;
  const fixed = broken.replace('throw new Error("still broken");', 'return { summary: "fixed" };');
  const run = async (params: Record<string, unknown>) => {
    const result = await tool.execute("call-double-resume", params, undefined, () => {}, HEADLESS_CTX);
    assert.ok(isRecord(result) && isRecord(result.details));
    const runId = result.details.runId;
    return { result, details: result.details, text: toolResultText(result), runId: typeof runId === "string" ? runId : undefined };
  };
  const failed = await run({ script: broken });
  assert.equal(failed.details.error, "workflow_failed");
  const failedId = failed.runId;
  if (failedId === undefined) throw new Error("expected the failed run's id");

  // A resume that fails as well leaves the run free to resume again.
  assert.equal((await run({ script: broken, resumeFromRunId: failedId })).details.error, "workflow_failed");
  const params = { script: fixed, resumeFromRunId: failedId };
  const attempts = await Promise.all([run(params), run(params)]);
  assert.equal(attempts.filter(({ details }) => details.error === "run_already_resumed").length, 1);
  const resumed = attempts.find(({ runId }) => runId !== undefined);
  assert.ok(resumed);
  assert.deepEqual(resumed.details.result, { summary: "fixed" });
  const resumedId = resumed.runId;
  if (resumedId === undefined) throw new Error("expected the resume's id");

  // Its completed resume carries it on, so another resume would replay its journal a second time.
  const refused = await run({ script: fixed, resumeFromRunId: failedId });
  assert.equal(refused.result.isError, true);
  assert.deepEqual(refused.details, { error: "run_already_resumed", resumeFromRunId: failedId, resumedAs: resumedId });
  assert.equal(
    refused.text,
    `Cannot resume run ${failedId}: it was already resumed as ${resumedId}, and a second resume would replay its journal again; check ${resumedId} with workflow_runs instead, and resume that run if it needs it.`,
  );
  // A completed run, its resume included, may be resumed again, as iterating on a script does.
  const variant = { script: fixed, resumeFromRunId: resumedId };
  for (const result of await Promise.all([run(variant), run(variant)])) {
    assert.deepEqual(result.details.result, { summary: "fixed" });
  }
});

test("a paused, failed or stopped run resumes unless a paused, completed or live run already resumed it", async () => {
  const workflow: LoadedWorkflow = {
    meta: { name: "resume-check", description: "Resume check" },
    default: async () => undefined,
    source: { kind: "file", path: "/workflows/resume-check.ts", root: "/workflows", fingerprint: "source:resume-check" },
  };
  const progress = (runId: string): WorkflowProgressSnapshot => ({
    runId, title: "resume-check", startedAt: 1, currentPhase: "Workflow", phases: [], counters: [], summary: [], lanes: [], laneOverflow: [], logs: [],
  });
  const usage = { agents: [], totals: emptyWorkflowUsageTotals(), assistantMessages: 0 };
  const record = (runId: string, state: WorkflowRunState, resumeFromRunId?: string): WorkflowRunRecord => {
    const queued = createWorkflowRunRecord({ runId, workflow, options: resolveWorkflowRunOptions({ resumeFromRunId }), progress: progress(runId) });
    if (state === "queued") return queued;
    const running = transitionWorkflowRun(queued, { state: "running", progress: progress(runId), at: 2 });
    if (state === "running") return running;
    if (state === "completed") return transitionWorkflowRun(running, { state: "completed", progress: progress(runId), usage, result: { summary: "done" }, at: 3 });
    if (state === "failed") return transitionWorkflowRun(running, { state: "failed", progress: progress(runId), usage, error: new Error("failed"), at: 3 });
    if (state === "paused") return transitionWorkflowRun(running, { state: "paused", progress: progress(runId), message: "paused", at: 3 });
    return transitionWorkflowRun(running, { state: "stopped", progress: progress(runId), usage, error: new Error("stopped"), at: 3 });
  };
  const check = async (source: WorkflowRunState, resumers: readonly (readonly [string, WorkflowRunState])[] = [], live: readonly string[] = []) => {
    const records = [record("source-run", source), ...resumers.map(([runId, state]) => record(runId, state, "source-run"))];
    // Every run here is the session's own, so only the resume rule decides.
    const sessionRuns = () => new Set(records.map((candidate) => candidate.runId));
    return await checkWorkflowRunResume("source-run", sessionRuns, { list: async () => records }, (runId) => live.includes(runId));
  };
  const outcome = (result: Awaited<ReturnType<typeof check>>) =>
    result.kind === "refused" ? `${result.error} ${result.resumedAs}` : result.kind;
  for (const source of ["paused", "failed", "stopped"] as const) {
    assert.deepEqual(await check(source), { kind: "ok" });
    for (const resumer of ["paused", "completed"] as const) {
      assert.equal(outcome(await check(source, [["resume-run", resumer]])), "run_already_resumed resume-run", `${source} resumed by a ${resumer} run`);
    }
    for (const resumer of ["queued", "running"] as const) {
      assert.equal(
        outcome(await check(source, [["resume-run", resumer]], ["resume-run"])),
        "run_already_resumed resume-run",
        `${source} resumed by a ${resumer} run executing in this process`,
      );
      // A resume cut off with its process keeps its state on record, and nothing executes it any more.
      assert.deepEqual(await check(source, [["resume-run", resumer]]), { kind: "ok" }, `${source} resumed by a stale ${resumer} run`);
    }
    for (const resumer of ["failed", "stopped"] as const) assert.deepEqual(await check(source, [["resume-run", resumer]]), { kind: "ok" }, `${source} after a ${resumer} resume`);
    // A stale resume does not hide one that completed.
    assert.equal(outcome(await check(source, [["done-run", "completed"], ["stale-run", "running"]])), "run_already_resumed done-run");
    assert.equal(outcome(await check(source, [["stale-run", "running"], ["done-run", "completed"]])), "run_already_resumed done-run");
  }
  assert.deepEqual(await check("completed", [["resume-run", "completed"]]), { kind: "ok" });
});

test("a scriptPath must name a bounded regular file, so a FIFO or a huge file is a rejected call", async () => {
  const dir = join(WORKFLOW_TOOL_TEST_CWD, "script-file-kinds");
  mkdirSync(dir, { recursive: true });
  const tool = captureWorkflowTool();
  const run = async (scriptPath: string) => {
    const result = await tool.execute("call-script-file-kind", { scriptPath }, undefined, () => {}, HEADLESS_CTX);
    assert.ok(isRecord(result) && isRecord(result.details));
    assert.equal(result.isError, true);
    assert.equal(result.details.error, "invalid_script_path");
    return toolResultText(result);
  };
  try {
    const valid = 'export const meta = { name: "huge-probe", description: "" };\nexport default async function run() { return 1; }\n';
    writeFileSync(join(dir, "huge.js"), `${valid}//${"x".repeat(MAX_WORKFLOW_SCRIPT_FILE_BYTES)}\n`);
    assert.match(await run("script-file-kinds/huge.js"), /over the 1048576-byte limit/);

    // With no writer, reading a FIFO would never return.
    if (spawnSync("mkfifo", [join(dir, "pipe.js")]).status === 0) {
      assert.match(await run("script-file-kinds/pipe.js"), /is not a regular file/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed inline run quotes its failing line, reports its health and gives the exact recovery call", async () => {
  const script = `export const meta = { name: "failing-iterate", description: "Failing iterate probe" };
export default async function run() { throw new Error("broken step"); }`;
  const failed = await captureWorkflowTool().execute("call-failing-iterate", { script, args: { files: ["a.ts"] } }, undefined, () => {}, HEADLESS_CTX);

  const text = toolResultText(failed);
  const runId = /^Run: (\S+)$/m.exec(text)?.[1];
  if (runId === undefined) throw new Error(`expected a run line in:\n${text}`);
  const scriptPath = `.pi/.workflow-runs/${runId}.script.js`;
  assert.ok(
    text.startsWith(`Workflow failing-iterate failed: broken step
at script line 2: export default async function run() { throw new Error("broken step"); }

Health: no agents ran · 1 script error
`),
    text,
  );
  // The Run line below names the run, so the recent log does not repeat its id.
  assert.doesNotMatch(text, /run id: /);
  assert.ok(
    text.includes(`Run: ${runId}
Record: .pi/.workflow-runs/${runId}.run.json
Script: ${scriptPath}
Journal: .pi/.workflow-runs/${runId}.jsonl
${WORKFLOW_DIAGNOSIS_GUIDANCE}
Next: fix the script errors in ${scriptPath} (or the sub-workflow script they name), then call workflow { scriptPath: "${scriptPath}", args: <the same args> } to run it again; a resume would replay nothing.
Pass the same args again: a call without resumeFromRunId does not reuse them.`),
    text,
  );
});

test("a run that completes with a dropped fan-out slot reports it as degraded and gives the recovery call", async () => {
  const script = `export const meta = { name: "degraded-probe", description: "Degraded probe" };
export default async function run({ parallel }) {
  const results = await parallel([async () => 1, async () => { throw new TypeError("slot broke"); }]);
  return { summary: "kept " + results.filter((result) => result !== null).length };
}`;
  const result = await captureWorkflowTool().execute("call-degraded", { script }, undefined, () => {}, HEADLESS_CTX);
  assert.ok(isRecord(result) && isRecord(result.details));

  const text = toolResultText(result);
  assert.ok(
    text.startsWith(`## Workflow: degraded-probe

Health: no agents ran · 1 script error · 1 null slot
- parallel slot index 1 threw TypeError: slot broke
  at script line 3: const results = await parallel([async () => 1, async () => { throw new TypeError("slot broke"); }]);
`),
    text,
  );
  assert.match(text, /kept 1/);
  // No agent call completed, so nothing would replay: the call runs the fixed script again.
  assert.match(text, /\nNext: fix the script errors in \.pi\/\.workflow-runs\/\S+\.script\.js \(or the sub-workflow script they name\), then call workflow \{ scriptPath: "[^"]+" \} to run it again; a resume would replay nothing\./);
  assert.deepEqual(result.details.recovery, text.split("\n").filter((line) => line.startsWith("Next: ")));
});

test("inline workflow request compiles and runs without LLM calls", async () => {
  const script = `
export const meta = { name: "tool-inline", description: "Tool inline" };
export default async function run({ args, phase }) {
  phase("Inline");
  return { summary: args };
}
`;
  const request = normalizeWorkflowToolRequest({ script });
  assert.equal(request.kind, "inline");
  if (request.kind !== "inline") throw new Error("expected inline request");

  const phases: string[] = [];
  const mod = compileInlineWorkflow(request.script);
  const result = await mod.default(createFakeApi({ args: "from args", phase: (title) => phases.push(title) }));

  assert.equal(mod.meta.name, "tool-inline");
  assert.deepEqual(result, { summary: "from args" });
  assert.deepEqual(phases, ["Inline"]);
});

test("the workflow tool shows the host agent result fields beyond the summary", async () => {
  const tool = captureWorkflowTool();
  const run = async (name: string, result: string): Promise<string> => {
    const script = `export const meta = { name: "${name}", description: "Result content probe" };
export default async function run() { return ${result}; }`;
    return toolResultText(await tool.execute(`call-${name}`, { script }, undefined, () => {}, HEADLESS_CTX));
  };

  const report = await run("research-shaped", `{ answer: "THE-ANSWER", sources: [{ url: "https://example.test/source" }] }`);
  assert.match(report, /THE-ANSWER/);
  assert.match(report, /https:\/\/example\.test\/source/);
  assert.doesNotMatch(report, /Workflow finished\./);

  const patch = await run("summary-and-patch", `{ summary: "Patch ready.", patch: "diff --git a/x b/x" }`);
  assert.match(patch, /Patch ready\.\n\nResult:/);
  assert.match(patch, /diff --git a\/x b\/x/);

  const summaryOnly = await run("summary-only", `{ summary: "Just the summary." }`);
  assert.match(summaryOnly, /Just the summary\./);
  assert.doesNotMatch(summaryOnly, /Result/);

  const oversized = await run("oversized", `{ blob: "x".repeat(50000) }`);
  assert.match(oversized, /truncated/);
  assert.ok(oversized.length < 25_000, `expected a bounded result, got ${oversized.length} characters`);
});

test("the workflow tool gives the host agent the viewer's finding id, review anchor, unreported candidates and coverage gaps", async () => {
  const tool = captureWorkflowTool();
  const finding = {
    summary: "Anchored finding.", category: "bug", severity: "high", confidence: "high", sourceCandidateIds: ["c-reported"],
    locations: [{ file: "src/caller.ts", line: 90 }], reviewAnchor: { file: "src/app.ts", line: 12 },
    evidence: ["line 12"], impact: "Breaks callers.", recommendation: "Fix the changed line.",
  };
  const verified = (sourceCandidateIds: string[], summary: string, verdict: string) => ({
    candidateId: sourceCandidateIds[0], sourceCandidateIds, summary, verdict, category: "bug",
    locations: [{ file: "src/app.ts", line: 12 }], impact: "Impact.", evidence: ["Evidence."],
  });
  const verification = [
    verified(["c-reported"], "Candidate behind the reported finding.", "CONFIRMED"),
    verified(["c-bar", "c-bar-twin"], "Candidate the reporting bar excluded.", "PLAUSIBLE"),
    verified(["c-refuted"], "Candidate the verifier refuted.", "REFUTED"),
  ];
  const script = `export const meta = { name: "anchored-review", description: "Anchor probe" };
export default async function run() { return ${JSON.stringify({ summary: "Review incomplete.", findings: [finding], nextSteps: [], status: "incomplete", gaps: ["verify/correctness: provider timeout"], verification })}; }`;

  const text = toolResultText(await tool.execute("call-anchored-review", { script }, undefined, () => {}, HEADLESS_CTX));

  assert.match(text, /### R001: Anchored finding\./);
  assert.match(text, /- Location: src\/app\.ts:12, src\/caller\.ts:90/);
  assert.match(text, /Verified but not reported \(verdict, candidate IDs\):\n- PLAUSIBLE c-bar, c-bar-twin: Candidate the reporting bar excluded\.\n- REFUTED c-refuted: Candidate the verifier refuted\./);
  assert.doesNotMatch(text, /Candidate behind the reported finding/);
  assert.match(text, /Coverage gaps:\n- verify\/correctness: provider timeout/);
});

test("inline compile errors are shaped for workflow tool results", () => {
  let result = inlineCompileErrorResult("not compiled");
  try {
    compileInlineWorkflow("export const meta = makeMeta();");
  } catch (error) {
    if (!(error instanceof InlineWorkflowCompileError)) throw error;
    result = inlineCompileErrorResult(error.message);
  }

  assert.equal(result.details.error, "inline_compile_error");
  if (result.details.error !== "inline_compile_error") throw new Error("expected inline compile details");
  assert.match(result.details.message, /meta/);
  assert.match(result.content[0]?.text ?? "", /Inline workflow did not compile/);
  assert.equal(result.isError, true);
});

test("an inline or scriptPath syntax error names its line and quotes it in the tool text only", async () => {
  const tool = captureWorkflowTool();
  const script = 'export const meta = { name: "syntax-probe", description: "" };\nexport default async (api) => {\n  const picked = pick(,);\n  return picked;\n}\n';
  writeFileSync(join(WORKFLOW_TOOL_TEST_CWD, "syntax-probe.js"), script);

  for (const params of [{ script }, { scriptPath: "syntax-probe.js" }]) {
    const result = await tool.execute("call-syntax-probe", params, undefined, () => {}, HEADLESS_CTX);
    const text = toolResultText(result);
    assert.match(text, /^Inline workflow did not compile: inline workflow syntax error at script line 3: \S.*\nat script line 3: const picked = pick\(,\);$/);
    const message = isRecord(result) && isRecord(result.details) ? result.details.message : undefined;
    assert.equal(typeof message, "string");
    assert.doesNotMatch(String(message), /pick/, "details carry the message, not the quoted line");
  }
});

test("a lint error rejects the script with its line, fix and quoted line; a lint warning reaches the Health block", async () => {
  const tool = captureWorkflowTool();
  const rejected = await tool.execute("call-lint-error", {
    script: 'export const meta = { name: "lint-probe", description: "" };\nexport default async (api) => {\n  return await Promise.all([api.agent("a"), api.agent("b")]);\n}\n',
  }, undefined, () => {}, HEADLESS_CTX);
  assert.equal(
    toolResultText(rejected),
    "Inline workflow did not compile: inline workflow lint error at script line 3: Promise.all over agent() or workflow() calls rejects on the first failure and discards every other result; use api.parallel(thunks), where a failure becomes a null slot, or api.pipeline(items, ...stages)\nat script line 3: return await Promise.all([api.agent(\"a\"), api.agent(\"b\")]);",
  );

  const warned = toolResultText(await tool.execute("call-lint-warning", {
    script: 'export const meta = { name: "lint-warning", description: "" };\nexport default async (api) => {\n  return await api.parallel([async () => { api.phase("Race"); return 1; }]);\n}\n',
  }, undefined, () => {}, HEADLESS_CTX));
  assert.match(warned, /^## Workflow: lint-warning\n\nHealth: no agents ran\nAuthoring warnings:\n- phase_in_fan_out ×1 \(script line 3\): phase\(\) inside a parallel\/pipeline\/map callback/);
});

test("the workflow tool's guidelines carry the profile rule the Dynamax reminder no longer repeats", () => {
  assert.match(captureWorkflowTool().promptGuidelines?.join("\n") ?? "", /profile: \\?"small\\?".*every `api\.agent\(\)` call/);
});

test("the workflow tool is a model-only orchestrator that codemode scripts cannot start", () => {
  assert.equal(captureWorkflowTool().exposure, "model-only");
});

test("the host cannot budget a tool run; a +N directive caps it until the run settles", async () => {
  const extension = captureWorkflowExtension();
  const input = extension.handlers.get("input")?.[0];
  if (!input) throw new Error("expected an input handler");
  const ctx = { ...HEADLESS_CTX, sessionManager: createSessionManager("turn-budget-tool") } as ExtensionContext;
  const emit = async (event: string, payload: unknown) => {
    for (const handler of extension.handlers.get(event) ?? []) await handler(payload, ctx);
  };
  const script = `
export const meta = { name: "turn-budget-probe", description: "Reports its budget" };
export default async function run({ budget }) {
  return { summary: \`budget \${budget.total}\` };
}
`;
  const budgetOf = async (params: { budget?: number } = {}) =>
    toolResultText(await extension.tool.execute("call-turn-budget", { script, ...params }, undefined, () => {}, ctx));

  // The host model cannot set a ceiling: the ones it guessed ran out before a run's final synthesis.
  assert.equal("budget" in extension.tool.parameters.properties, false);
  await input({ source: "interactive", text: "+5k run the probe" }, ctx);
  assert.match(await budgetOf(), /budget 5000/);
  assert.match(await budgetOf({ budget: 1234 }), /budget 5000/);
  // A provider retry or overflow compaction ends a loop with agent_end and continues the same run.
  await emit("agent_end", { type: "agent_end", messages: [] });
  assert.match(await budgetOf(), /budget 5000/);
  await emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.match(await budgetOf(), /budget null/);
});

const TEST_CLASSIFIER = { type: "classifier", provider: "typesafe", id: "jev-latest", name: "Jev", api: "typesafe-classifier", input: ["text"], contextWindow: 8192 };

/** A model registry whose one classifier spends `output` tokens a call, each call answering once `gate` opens. */
function classifierRegistry(output: number, gate: Promise<void> = Promise.resolve()) {
  return {
    find: () => undefined,
    getAvailableOfType: async () => [TEST_CLASSIFIER],
    getModelOfType: () => TEST_CLASSIFIER,
    async classify() {
      await gate;
      return {
        api: "typesafe-classifier",
        provider: "typesafe",
        model: "jev-latest",
        answers: { keep: { type: "bool", probability: 0.9 } },
        usage: { input: 10, output, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: 1,
      };
    },
  };
}

/** A script that reports the budget its run got, then spends a classifier call's output tokens. */
const POOL_PROBE_SCRIPT = `
export const meta = { name: "pool-probe", description: "Spends output tokens and reports its budget" };
export default async function run({ budget, classify }) {
  const total = budget.total;
  await classify({ state: { finding: "x" }, questions: { keep: { type: "bool", instructions: "Keep it?", criteria: { true: "yes", false: "no" } } } });
  return { summary: \`budget \${total}\` };
}
`;

/** The content the model sees for a workflow result: the extension's tool_result handlers applied as pi applies them. */
async function workflowResultContent(extension: ReturnType<typeof captureWorkflowExtension>, result: unknown, ctx: ExtensionContext): Promise<unknown[]> {
  let content: unknown[] = isRecord(result) && Array.isArray(result.content) ? [...result.content] : [];
  for (const handler of extension.handlers.get("tool_result") ?? []) {
    const patched = await handler({ type: "tool_result", toolName: "workflow", toolCallId: "call", input: {}, content, isError: false }, ctx);
    if (isRecord(patched) && Array.isArray(patched.content)) content = [...patched.content];
  }
  return content;
}

async function turnBudgetLine(extension: ReturnType<typeof captureWorkflowExtension>, result: unknown, ctx: ExtensionContext): Promise<string | undefined> {
  const last = (await workflowResultContent(extension, result, ctx)).at(-1);
  return isRecord(last) && typeof last.text === "string" && last.text.startsWith("Turn budget:") ? last.text : undefined;
}

test("workflow calls in one message may run at once, each admitted against what the shared turn pool has left", async () => {
  const extension = captureWorkflowExtension();
  // No sequential mode: the calls draw on one live pool, so serializing them would only slow the turn.
  assert.equal(extension.tool.executionMode, undefined);
  const input = extension.handlers.get("input")?.[0];
  if (!input) throw new Error("expected an input handler");
  const ctx = { ...HEADLESS_CTX, sessionManager: createSessionManager("turn-pool-concurrent"), modelRegistry: classifierRegistry(1_200) } as unknown as ExtensionContext;
  const call = async () => {
    const result = await extension.tool.execute("call-pool", { script: POOL_PROBE_SCRIPT }, undefined, () => {}, ctx);
    return { text: toolResultText(result), line: await turnBudgetLine(extension, result, ctx) };
  };

  await input({ source: "interactive", text: "+5k run the probes" }, ctx);
  const [first, second] = await Promise.all([call(), call()]);
  // Both started on the whole pool, and their spend counts once each.
  assert.match(first.text, /budget 5000/);
  assert.match(second.text, /budget 5000/);
  assert.equal(await turnBudgetLine(extension, { content: [] }, ctx), "Turn budget: 2.6k of 5k output tokens left");
  const third = await call();
  assert.match(third.text, /budget 2600/);
  assert.equal(third.line, "Turn budget: 1.4k of 5k output tokens left");
  // Another tool's result is left alone, and a turn without a pool adds no line.
  const other = extension.handlers.get("tool_result")?.[0];
  assert.equal(await other?.({ type: "tool_result", toolName: "read", toolCallId: "read", input: {}, content: [], isError: false }, ctx), undefined);
  for (const handler of extension.handlers.get("agent_settled") ?? []) await handler({ type: "agent_settled", aborted: false }, ctx);
  assert.equal((await call()).line, undefined);
});

/**
 * A model registry whose classifier calls each name a `step` in their state: a step answers once its gate opens, or
 * rejects if the run aborts first, and spends its output tokens.
 */
function steppedClassifierRegistry(steps: Readonly<Record<string, { readonly output: number; readonly gate?: Promise<void> }>>) {
  return {
    find: () => undefined,
    getAvailableOfType: async () => [TEST_CLASSIFIER],
    getModelOfType: () => TEST_CLASSIFIER,
    async classify(_model: unknown, context: unknown, options?: { readonly signal?: AbortSignal }) {
      const step = isRecord(context) && isRecord(context.state) && typeof context.state.step === "string" ? context.state.step : "";
      const planned = steps[step];
      if (!planned) throw new Error(`unplanned classifier step ${step}`);
      const signal = options?.signal;
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new Error(`step ${step} aborted`));
        if (signal?.aborted) return abort();
        signal?.addEventListener("abort", abort, { once: true });
        void (planned.gate ?? Promise.resolve()).then(() => {
          signal?.removeEventListener("abort", abort);
          resolve();
        });
      });
      return {
        api: "typesafe-classifier",
        provider: "typesafe",
        model: "jev-latest",
        answers: { keep: { type: "bool", probability: 0.9 } },
        usage: { input: 10, output: planned.output, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + planned.output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: 1,
      };
    },
  };
}

/** Spends its args' classifier `steps` one after another, reporting the budget it started with; `fail` throws after them. */
const POOL_STEPS_SCRIPT = `
export const meta = { name: "pool-steps", description: "Spends output tokens a step at a time" };
export default async function run({ budget, classify, input }) {
  const total = budget.total;
  for (const step of input.steps) {
    await classify({ state: { step }, questions: { keep: { type: "bool", instructions: "Keep it?", criteria: { true: "yes", false: "no" } } } });
  }
  if (input.fail) throw new Error("pool-steps failed on purpose");
  return { summary: \`budget \${total}\` };
}
`;

/** A session that goes idle on request, so a test controls when background deliveries land. */
function pooledSessionContext(sessionId: string, modelRegistry: unknown) {
  const branch: unknown[] = [];
  const state = { idle: false };
  const ctx = {
    ...HEADLESS_CTX,
    mode: "rpc",
    isIdle: () => state.idle,
    modelRegistry,
    sessionManager: { ...createSessionManager(sessionId), getBranch: () => branch, getEntries: () => branch },
  } as unknown as ExtensionContext;
  return { ctx, state };
}

function backgroundRunId(started: unknown): string {
  const runId = isRecord(started) && isRecord(started.details) ? started.details.runId : undefined;
  if (typeof runId !== "string") throw new Error(`expected a background run id: ${toolResultText(started)}`);
  return runId;
}

test("a sync run started while a background run is running sees the pool's live remainder, and the woken turn draws on the same pool", async () => {
  const extension = captureWorkflowExtension();
  const input = extension.handlers.get("input")?.[0];
  if (!input) throw new Error("expected the Dynamax input handler");
  const gate = Promise.withResolvers<void>();
  const { ctx, state } = pooledSessionContext("turn-pool-live", steppedClassifierRegistry({
    "bg-1": { output: 12_000 },
    "bg-2": { output: 4_000, gate: gate.promise },
    sync: { output: 1_200 },
  }));
  const emitSettled = async () => {
    for (const handler of extension.handlers.get("agent_settled") ?? []) await handler({ type: "agent_settled", aborted: false }, ctx);
  };
  const poolLine = () => turnBudgetLine(extension, { content: [] }, ctx);
  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);

  await input({ source: "interactive", text: "dynamax +50k audit it in the background" }, ctx);
  await extension.beforeAgentStart({ selectedTools: ["workflow"], sections: {} }, ctx, "user");
  const started = await extension.tool.execute("call-background-pool", { script: POOL_STEPS_SCRIPT, args: { steps: ["bg-1", "bg-2"] }, background: true }, undefined, () => {}, ctx);
  const runId = backgroundRunId(started);
  const pool = (await store.load(runId))?.turnPool;
  assert.equal(pool?.total, 50_000);

  // The background run's spend counts as it happens; it holds nothing back from other runs.
  await waitUntil(async () => (await poolLine()) === "Turn budget: 38k of 50k output tokens left; 1 running workflow run is still spending from it", "live background spend");
  const sync = await extension.tool.execute("call-sync-beside", { script: POOL_STEPS_SCRIPT, args: { steps: ["sync"] } }, undefined, () => {}, ctx);
  assert.match(toolResultText(sync), /budget 38000/);
  assert.equal(await turnBudgetLine(extension, sync, ctx), "Turn budget: 36.8k of 50k output tokens left; 1 running workflow run is still spending from it");
  // Both runs drew on one pool, which every record names.
  const syncRecord = (await store.list()).find((record) => record.runId !== runId && record.turnPool?.id === pool?.id);
  assert.equal(syncRecord?.state, "completed");

  // The background run settles what it spent, once.
  gate.resolve();
  await waitUntil(async () => (await poolLine()) === "Turn budget: 32.8k of 50k output tokens left", "background settle");

  // The turn ends and the session goes idle; the delivery then wakes a turn that continues the request on the
  // same pool, so nothing is subtracted twice.
  state.idle = true;
  await emitSettled();
  const delivered = () => extension.sentMessages.some((message) => JSON.stringify(message).includes(runId));
  await waitUntil(async () => {
    if (delivered()) return true;
    await emitSettled();
    return delivered();
  }, "woken delivery");
  assert.equal((await extension.beforeAgentStart({ selectedTools: ["workflow"], sections: {} }, ctx, "custom")).sections.dynamax, DYNAMAX_CONTINUATION_REMINDER);
  assert.equal(await poolLine(), "Turn budget: 32.8k of 50k output tokens left");
  assert.match(toolResultText(await extension.tool.execute("call-continued-pool", { script: POOL_STEPS_SCRIPT, args: { steps: ["sync"] } }, undefined, () => {}, ctx)), /budget 32800/);
  assert.equal(await poolLine(), "Turn budget: 31.6k of 50k output tokens left");
  await emitSettled();
});

test("background runs in one wake group under +N run at once, and the pool counts their combined spend once", async () => {
  const extension = captureWorkflowExtension();
  const input = extension.handlers.get("input")?.[0];
  if (!input) throw new Error("expected the Dynamax input handler");
  const gates = { a: Promise.withResolvers<void>(), b: Promise.withResolvers<void>() };
  const { ctx, state } = pooledSessionContext("turn-pool-wake-group", steppedClassifierRegistry({
    "a-1": { output: 12_000 },
    "a-2": { output: 5_000, gate: gates.a.promise },
    "b-1": { output: 8_000 },
    "b-2": { output: 3_000, gate: gates.b.promise },
    after: { output: 1_000 },
  }));
  const emitSettled = async () => {
    for (const handler of extension.handlers.get("agent_settled") ?? []) await handler({ type: "agent_settled", aborted: false }, ctx);
  };
  const poolLine = () => turnBudgetLine(extension, { content: [] }, ctx);
  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);
  const start = (callId: string, steps: readonly string[]) =>
    extension.tool.execute(callId, { script: POOL_STEPS_SCRIPT, args: { steps }, background: true, wakeGroup: "pair" }, undefined, () => {}, ctx);

  await input({ source: "interactive", text: "dynamax +50k audit both halves in the background" }, ctx);
  await extension.beforeAgentStart({ selectedTools: ["workflow"], sections: {} }, ctx, "user");
  const a = backgroundRunId(await start("call-pair-a", ["a-1", "a-2"]));
  await waitUntil(async () => (await poolLine()) === "Turn budget: 38k of 50k output tokens left; 1 running workflow run is still spending from it", "first member spending");
  // The second member is admitted while the first runs: the first holds nothing of the pool.
  const b = backgroundRunId(await start("call-pair-b", ["b-1", "b-2"]));
  for (const runId of [a, b]) assert.match(toolResultText(await extension.runsTool.execute("status", { action: "status", runId }, undefined, () => {}, ctx)), /running/);
  await waitUntil(async () => (await poolLine()) === "Turn budget: 30k of 50k output tokens left; 2 running workflow runs are still spending from it", "both members spending at once");
  const [recordA, recordB] = await Promise.all([store.load(a), store.load(b)]);
  assert.equal(recordA?.options.budget, 50_000);
  assert.equal(recordB?.options.budget, 38_000, "the second member's budget is what the pool had left live as it started");
  assert.equal(recordA?.turnPool?.id, recordB?.turnPool?.id);

  // An idle session takes each member's delivery as it settles: the first goes out silently while the other runs.
  state.idle = true;
  const deliveryContent = (match: (details: Record<string, unknown>) => boolean): string | undefined => {
    const message = extension.sentMessages.find((sent) => isRecord(sent) && isRecord(sent.details) && match(sent.details));
    return isRecord(message) && typeof message.content === "string" ? message.content : undefined;
  };
  const silentContent = () => deliveryContent((details) => details.runId === b && !isRecord(details.wakeGroup));
  const groupContent = () => deliveryContent((details) => isRecord(details.wakeGroup));
  gates.b.resolve();
  await waitUntil(async () => (await poolLine()) === "Turn budget: 27k of 50k output tokens left; 1 running workflow run is still spending from it", "first member settled");
  await waitUntil(async () => silentContent() !== undefined, "silent member delivery");
  assert.doesNotMatch(silentContent() ?? "", /Turn budget:/, "a silent delivery wakes no turn, so it names no pool");
  gates.a.resolve();
  await waitUntil(async () => (await poolLine()) === "Turn budget: 22k of 50k output tokens left", "both members settled");
  const settled = await store.list();
  const poolId = recordA?.turnPool?.id;
  if (poolId === undefined) throw new Error("expected the members' pool");
  // What a later process would rebuild from the records matches the live pool: each run counted once.
  assert.equal(turnPoolSpent(poolId, settled), 28_000);

  // The group's one wake continues the request on the same pool, and its delivery names what the pool has left.
  await waitUntil(async () => {
    if (groupContent() !== undefined) return true;
    await emitSettled();
    return groupContent() !== undefined;
  }, "wake group delivery");
  assert.ok(groupContent()?.endsWith("\nTurn budget: 22k of 50k output tokens left"), groupContent());
  assert.equal((await extension.beforeAgentStart({ selectedTools: ["workflow"], sections: {} }, ctx, "custom")).sections.dynamax, DYNAMAX_CONTINUATION_REMINDER);
  assert.equal(await poolLine(), "Turn budget: 22k of 50k output tokens left");
  assert.match(toolResultText(await extension.tool.execute("call-after-group", { script: POOL_STEPS_SCRIPT, args: { steps: ["after"] } }, undefined, () => {}, ctx)), /budget 22000/);
  assert.equal(await poolLine(), "Turn budget: 21k of 50k output tokens left");
  await emitSettled();
});

test("a background run that fails, or that the host stops, settles what it spent into the turn pool", async () => {
  const extension = captureWorkflowExtension();
  const input = extension.handlers.get("input")?.[0];
  if (!input) throw new Error("expected the Dynamax input handler");
  const never = Promise.withResolvers<void>();
  const { ctx } = pooledSessionContext("turn-pool-failed", steppedClassifierRegistry({
    "fail-1": { output: 12_000 },
    "stop-1": { output: 8_000 },
    "stop-2": { output: 3_000, gate: never.promise },
  }));
  const poolLine = () => turnBudgetLine(extension, { content: [] }, ctx);
  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);

  await input({ source: "interactive", text: "dynamax +50k try it in the background" }, ctx);
  await extension.beforeAgentStart({ selectedTools: ["workflow"], sections: {} }, ctx, "user");
  const failed = backgroundRunId(await extension.tool.execute("call-fails", { script: POOL_STEPS_SCRIPT, args: { steps: ["fail-1"], fail: true }, background: true }, undefined, () => {}, ctx));
  await waitUntil(async () => (await store.load(failed))?.state === "failed", "failed run");
  assert.equal(await poolLine(), "Turn budget: 38k of 50k output tokens left");

  const stopped = backgroundRunId(await extension.tool.execute("call-stopped", { script: POOL_STEPS_SCRIPT, args: { steps: ["stop-1", "stop-2"] }, background: true }, undefined, () => {}, ctx));
  await waitUntil(async () => (await poolLine()) === "Turn budget: 30k of 50k output tokens left; 1 running workflow run is still spending from it", "live spend before stop");
  await extension.runsTool.execute("call-stop", { action: "stop", runId: stopped }, undefined, () => {}, ctx);
  assert.equal((await store.load(stopped))?.state, "stopped");
  assert.equal(await poolLine(), "Turn budget: 30k of 50k output tokens left");
  never.resolve();
});

test("validateOnly lints a script without running it: no record, agent or budget, every run option ignored", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-workflow-tool-validate-"));
  try {
    const tool = captureWorkflowExtension(undefined, {
      tools: [createToolInfo("grep", "Search file contents"), createToolInfo("mcp__tavily__search", "Search the web"), createToolInfo("mcp__off__search", "Search the web")],
    }).tool;
    // Only the MCP tools the host session can call reach a synchronous run's bridge.
    const ctx = { ...HEADLESS_CTX, cwd, mode: "print", tools: [{ name: "mcp__tavily__search" }] } as unknown as ExtensionContext;
    const script = 'export const meta = { name: "validate-probe", description: "", phases: [{ title: "Find", profile: "small" }] };\nexport default async (api) => {\n  await api.parallel([async () => { api.phase("Race"); return 1; }]);\n  return await Promise.all([api.agent("a"), api.agent("b")]);\n}\n';

    // background in print mode and a resume of a missing run would each refuse the call; a preflight ignores them.
    const rejected = await tool.execute("call-validate-lint", { script, validateOnly: true, background: true, resumeFromRunId: "missing" }, undefined, () => {}, ctx);
    const text = toolResultText(rejected);
    assert.ok(isRecord(rejected) && isRecord(rejected.details));
    assert.equal(rejected.isError, true);
    assert.deepEqual(rejected.details, { validateOnly: true, name: "validate-probe", phases: ["Find"], agentCallSites: 2, lintErrors: 1, lintWarnings: 1, error: "inline_lint_error" });
    assert.match(text, /^Validated workflow script validate-probe without running it: no run record, agent or budget was used\.\n/);
    assert.match(text, /\n- error at script line 4: Promise\.all over agent\(\) or workflow\(\) calls rejects on the first failure/);
    assert.match(text, /\n- warning at script line 3: phase_in_fan_out: /);
    assert.match(text, /\nWorkflow capacity: per run, at most \d+ agents in all \(maxAgents\)[^\n]*worktree isolation unavailable: the cwd is not in a git work tree;/);
    assert.match(text, /\nTool hints: search → grep; external-search → mcp__tavily__search \(its MCP tools reach agents only in synchronous workflow tool runs\)$/);
    assert.equal(existsSync(join(cwd, ".pi", ".workflow-runs")), false, "a preflight writes no run record");

    const scriptPath = join(cwd, "clean.js");
    writeFileSync(scriptPath, 'export const meta = { name: "clean-probe", description: "Clean." };\nexport default async (api) => {\n  return api.agent("a", { profile: "small", tools: ["read"] });\n}\n');
    const clean = await tool.execute("call-validate-path", { scriptPath, validateOnly: true }, undefined, () => {}, ctx);
    assert.ok(isRecord(clean));
    assert.equal(clean.isError, undefined, toolResultText(clean));
    assert.match(toolResultText(clean), /\nagent\(\) call sites: 1 \(a static count[^\n]*\nLint: clean\nWorkflow capacity: /);
    assert.equal(existsSync(join(cwd, ".pi", ".workflow-runs")), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("validateOnly reads a registered workflow's meta, still fails an unknown name and reports a syntax error as a compile error", async () => {
  const tool = captureWorkflowTool();
  const ctx = { ...HEADLESS_CTX, tools: [] } as unknown as ExtensionContext;

  const named = await tool.execute("call-validate-name", { name: "code-review", validateOnly: true }, undefined, () => {}, ctx);
  assert.ok(isRecord(named) && isRecord(named.details));
  assert.equal(named.details.name, "code-review");
  assert.match(toolResultText(named), /^Validated registered workflow code-review without running it[^\n]*\nMeta: name "code-review" · phases /);
  assert.match(toolResultText(named), /\nagent\(\) call sites: not counted for a registered workflow\nLint: not run /);

  const unknown = await tool.execute("call-validate-unknown", { name: "does-not-exist", validateOnly: true }, undefined, () => {}, ctx);
  assert.ok(isRecord(unknown) && isRecord(unknown.details));
  assert.equal(unknown.details.error, "unknown_workflow");

  const broken = await tool.execute("call-validate-syntax", { script: 'export const meta = { name: "broken" };\nexport default async () => {\n  const x = ;\n}', validateOnly: true }, undefined, () => {}, ctx);
  assert.ok(isRecord(broken) && isRecord(broken.details));
  assert.equal(broken.isError, true);
  assert.equal(broken.details.error, "inline_compile_error");
  assert.match(toolResultText(broken), /script line 3/);
});

test("workflow tool marks an unknown workflow as a failed call", async () => {
  const result = await captureWorkflowTool().execute("call-unknown", { name: "does-not-exist" }, undefined, () => {}, HEADLESS_CTX);

  assert.ok(isRecord(result));
  assert.equal(result.isError, true);
  assert.ok(isRecord(result.details));
  assert.equal(result.details.error, "unknown_workflow");
});

test("a project's saved script runs by name only while pi trusts the project", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-workflow-tool-project-"));
  try {
    mkdirSync(join(cwd, ".pi", "workflows"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "workflows", "project-probe.js"),
      'export const meta = { name: "project-probe", description: "Project probe" };\nexport default async function run() { return { summary: "project script ran" }; }\n',
    );
    const tool = captureWorkflowTool();

    const untrusted = await tool.execute("call-project-untrusted", { name: "project-probe" }, undefined, () => {}, { ...HEADLESS_CTX, cwd, isProjectTrusted: () => false });
    assert.ok(isRecord(untrusted) && isRecord(untrusted.details));
    assert.equal(untrusted.details.error, "unknown_workflow");

    const trusted = await tool.execute("call-project-trusted", { name: "project-probe" }, undefined, () => {}, { ...HEADLESS_CTX, cwd });
    assert.match(toolResultText(trusted), /project script ran/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("workflow tool rejects blank resumeFromRunId", async () => {
  const tool = captureWorkflowTool();
  const script = `
export const meta = { name: "blank-resume", description: "Blank resume probe" };
export default async function run() {
  return "should not run";
}
`;

  const result = await tool.execute("call-blank-resume", { script, resumeFromRunId: "   " }, undefined, () => {}, HEADLESS_CTX);

  assert.ok(isRecord(result));
  const content = result.content;
  assert.ok(Array.isArray(content));
  assert.equal(content[0]?.text, "resumeFromRunId must be non-empty.");
  assert.deepEqual(result.details, { error: "invalid_resume_from_run_id" });
  assert.equal(result.isError, true);
});

test("workflow tool requires a prior run for edited-source reuse", async () => {
  const tool = captureWorkflowTool();
  const result = await tool.execute(
    "call-edited-resume",
    { script: "export const meta = { name: 'edited', description: 'edited' }; export default async function () { return 'no'; }", resumeEditedWorkflow: true },
    undefined,
    () => {},
    HEADLESS_CTX,
  );

  assert.ok(isRecord(result));
  const content = result.content;
  assert.ok(Array.isArray(content));
  assert.equal(content[0]?.text, "resumeEditedWorkflow requires resumeFromRunId.");
  assert.deepEqual(result.details, { error: "invalid_edited_workflow_resume" });
  assert.equal(result.isError, true);
});

test("workflow tool requires a prior run for trusted unverified replay", async () => {
  const tool = captureWorkflowTool();
  const result = await tool.execute(
    "call-trusted-resume",
    { script: "export const meta = { name: 'trusted', description: 'trusted' }; export default async function () { return 'no'; }", resumeTrust: "unchanged-workspace" },
    undefined,
    () => {},
    HEADLESS_CTX,
  );

  assert.ok(isRecord(result));
  const content = result.content;
  assert.ok(Array.isArray(content));
  assert.equal(content[0]?.text, "resumeTrust requires resumeFromRunId.");
  assert.deepEqual(result.details, { error: "invalid_resume_trust" });
  assert.equal(result.isError, true);
});

test("workflow tool rejects background mode in finite print execution", async () => {
  const tool = captureWorkflowTool();
  const ctx = { ...HEADLESS_CTX, mode: "print" } as ExtensionContext;
  const result = await tool.execute(
    "call-background-print",
    { script: "export const meta = { name: 'print', description: 'print' }; export default async function () { return 'no'; }", background: true },
    undefined,
    () => {},
    ctx,
  );

  assert.ok(isRecord(result));
  assert.deepEqual(result.details, { error: "background_unavailable", mode: "print" });
  assert.equal(result.isError, true);
});

test("workflow tool returns a durable background run id and detaches from the initiating tool signal", async () => {
  const extension = captureWorkflowExtension();
  const branch: unknown[] = [];
  const ctx = {
    ...HEADLESS_CTX,
    mode: "rpc",
    isIdle: () => true,
    sessionManager: {
      ...createSessionManager("background-tool-session"),
      getBranch: () => branch,
      getEntries: () => branch,
    },
  } as unknown as ExtensionContext;
  const initiatingTurn = new AbortController();
  initiatingTurn.abort(new Error("initiating turn ended"));
  const script = `
export const meta = { name: "background-tool", description: "Background tool probe" };
export default async function run() {
  return { summary: "Detached background completed." };
}
`;

  const result = await extension.tool.execute(
    "call-background-tool",
    { script, background: true },
    initiatingTurn.signal,
    () => {},
    ctx,
  );
  assert.ok(isRecord(result) && isRecord(result.details));
  assert.equal(result.details.background, true);
  assert.equal(result.details.state, "running");
  const runId = result.details.runId;
  assert.equal(typeof runId, "string");
  if (typeof runId !== "string") throw new Error("expected background run id");
  assert.match(toolResultText(result), new RegExp(`\\nScript: \\.pi/\\.workflow-runs/${runId}\\.script\\.js$`));

  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);
  await waitUntil(
    async () => (await store.load(runId))?.background?.delivery.state === "delivered",
    "durable background delivery",
  );
  const record = await store.load(runId);
  assert.equal(record?.state, "completed");
  assert.equal(record?.background?.delivery.state, "delivered");
  assert.match(JSON.stringify(extension.sentMessages[0]), /Detached background completed/);
});

test("a background resume that passes no args reuses its run's sealed args and its receipt says so", async () => {
  const extension = captureWorkflowExtension();
  const branch: unknown[] = [];
  const ctx = {
    ...HEADLESS_CTX,
    mode: "rpc",
    isIdle: () => true,
    sessionManager: {
      ...createSessionManager("background-args-reuse-session"),
      getBranch: () => branch,
      getEntries: () => branch,
    },
  } as unknown as ExtensionContext;
  const script = `export const meta = { name: "background-args-reuse", description: "Background args reuse probe" };
export default async function run({ input }) { return { summary: JSON.stringify(input) }; }`;
  const first = await extension.tool.execute("call-background-args-first", { script, args: ["a.ts"] }, undefined, () => {}, ctx);
  assert.ok(isRecord(first) && isRecord(first.details));
  const sourceRunId = first.details.runId;
  if (typeof sourceRunId !== "string") throw new Error("expected a run id");

  const result = await extension.tool.execute(
    "call-background-args-resume",
    { script, background: true, resumeFromRunId: sourceRunId },
    undefined,
    () => {},
    ctx,
  );
  assert.ok(isRecord(result) && isRecord(result.details));
  const runId = result.details.runId;
  if (typeof runId !== "string") throw new Error("expected background run id");
  assert.ok(toolResultText(result).includes(`\nRun ID: ${runId}\nArgs reused from run ${sourceRunId}.\n`));
  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);
  await waitUntil(async () => (await store.load(runId))?.state === "completed", "background resume completion");
  const record = await store.load(runId);
  assert.deepEqual(record?.state === "completed" ? record.result : undefined, { kind: "value", value: { summary: '["a.ts"]' } });
});

test("a failed background run delivers its in-process Health block, failing script line and resume call", async () => {
  const extension = captureWorkflowExtension();
  const branch: unknown[] = [];
  const ctx = {
    ...HEADLESS_CTX,
    mode: "rpc",
    isIdle: () => true,
    sessionManager: {
      ...createSessionManager("background-failed-tool-session"),
      getBranch: () => branch,
      getEntries: () => branch,
    },
  } as unknown as ExtensionContext;
  const script = `export const meta = { name: "background-failed-tool", description: "Background failure probe" };
export default async function run() {
  throw new Error("background step broke");
}`;

  const result = await extension.tool.execute("call-background-failed", { script, background: true, args: "a.ts" }, undefined, () => {}, ctx);
  const runId = isRecord(result) && isRecord(result.details) ? result.details.runId : undefined;
  if (typeof runId !== "string") throw new Error("expected background run id");
  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);
  await waitUntil(async () => (await store.load(runId))?.background?.delivery.state === "delivered", "failed background delivery");

  const delivery = extension.sentMessages.find((message) => JSON.stringify(message).includes(runId));
  const content = isRecord(delivery) && typeof delivery.content === "string" ? delivery.content : "";
  assert.match(content, /State: failed\n\nHealth: no agents ran · 1 script error\nTime: \S+ wall\n/);
  // The Run ID line names the run, so the recent log does not repeat its id.
  assert.doesNotMatch(content, /run id: /);
  assert.match(content, /Workflow failed: background step broke\nat script line 3: throw new Error\("background step broke"\);\n/);
  assert.ok(content.includes(`Next: fix the script errors in .pi/.workflow-runs/${runId}.script.js`), content);
  // The delivery verified the args the run kept, as a resume would, before naming them.
  assert.match(content, /\nPass the same args again: a call without resumeFromRunId does not reuse them\.$/m);
  // The record keeps counts and codes only; the failing line and log stay in the transcript.
  const record = JSON.stringify(await store.load(runId));
  assert.doesNotMatch(record, /throw new Error|at script line|Recent log/);
  assert.match(record, /"health":\{"counts":\{/);
});

test("a background run started while Dynamax is active wakes the agent when it completes", async () => {
  const extension = captureWorkflowExtension();
  const input = extension.handlers.get("input")?.[0];
  if (!input) throw new Error("expected the Dynamax input handler");
  const branch: unknown[] = [];
  const ctx = {
    ...HEADLESS_CTX,
    mode: "rpc",
    isIdle: () => true,
    sessionManager: {
      ...createSessionManager("background-wake-tool-session"),
      getBranch: () => branch,
      getEntries: () => branch,
    },
  } as unknown as ExtensionContext;
  const script = `
export const meta = { name: "background-wake-tool", description: "Background wake probe" };
export default async function run() {
  return { summary: "Woke the agent." };
}
`;
  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);
  const startRun = async (): Promise<string> => {
    const result = await extension.tool.execute("call-background-wake", { script, background: true }, undefined, () => {}, ctx);
    const runId = isRecord(result) && isRecord(result.details) ? result.details.runId : undefined;
    if (typeof runId !== "string") throw new Error("expected background run id");
    await waitUntil(async () => (await store.load(runId))?.background?.delivery.state === "delivered", "background delivery");
    return runId;
  };
  const deliveryOptions = (runId: string): unknown =>
    extension.sentMessageOptions[extension.sentMessages.findIndex((message) => JSON.stringify(message).includes(runId))];

  const silent = await startRun();
  assert.deepEqual(deliveryOptions(silent), { triggerTurn: false });

  await input({ source: "interactive", text: "dynamax run it in the background" }, ctx);
  const woken = await startRun();
  assert.equal((await store.load(woken))?.background?.origin.wakeOnComplete, true);
  assert.deepEqual(deliveryOptions(woken), { triggerTurn: true });
});

test("wakeGroup is a short label for background runs only, kept on the run's origin and named in its receipt", async () => {
  const extension = captureWorkflowExtension();
  const branch: unknown[] = [];
  const ctx = {
    ...HEADLESS_CTX,
    mode: "rpc",
    isIdle: () => true,
    sessionManager: { ...createSessionManager("wake-group-tool-session"), getBranch: () => branch, getEntries: () => branch },
  } as unknown as ExtensionContext;
  const script = `
export const meta = { name: "wake-group-tool", description: "Wake group probe" };
export default async function run() {
  return { summary: "Grouped." };
}
`;
  const call = (params: { background?: boolean; wakeGroup?: string }) =>
    extension.tool.execute("call-wake-group", { script, ...params }, undefined, () => {}, ctx);

  const foreground = await call({ wakeGroup: "pair" });
  assert.ok(isRecord(foreground));
  assert.equal(foreground.isError, true);
  assert.deepEqual(foreground.details, { error: "invalid_wake_group" });
  assert.equal(toolResultText(foreground), "wakeGroup requires background: true.");
  const prose = await call({ background: true, wakeGroup: "the two parser reviews" });
  assert.ok(isRecord(prose));
  assert.deepEqual(prose.details, { error: "invalid_wake_group" });

  const started = await call({ background: true, wakeGroup: "pair" });
  assert.ok(isRecord(started) && isRecord(started.details));
  assert.equal(started.details.wakeGroup, "pair");
  const runId = started.details.runId;
  if (typeof runId !== "string") throw new Error("expected background run id");
  assert.match(toolResultText(started), /\nWake group: pair; its members deliver together once the last of them settles\.$/);
  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);
  await waitUntil(async () => (await store.load(runId))?.background?.delivery.state === "delivered", "grouped delivery");
  assert.equal((await store.load(runId))?.background?.origin.wakeGroup, "pair");
});

test("a background run started under a one-shot dynamax wakes a turn that continues the request with what its pool left", async () => {
  const extension = captureWorkflowExtension();
  const input = extension.handlers.get("input")?.[0];
  if (!input) throw new Error("expected the Dynamax input handler");
  const branch: unknown[] = [];
  let idle = false;
  const ctx = {
    ...HEADLESS_CTX,
    mode: "rpc",
    isIdle: () => idle,
    sessionManager: { ...createSessionManager("background-continuation-session"), getBranch: () => branch, getEntries: () => branch },
  } as unknown as ExtensionContext;
  const emitSettled = async () => {
    for (const handler of extension.handlers.get("agent_settled") ?? []) await handler({ type: "agent_settled", aborted: false }, ctx);
  };
  const dynamaxSection = async (messageType: "user" | "custom") =>
    (await extension.beforeAgentStart({ selectedTools: ["workflow"], sections: {} }, ctx, messageType)).sections.dynamax;
  const script = `
export const meta = { name: "continuation-probe", description: "Reports its budget" };
export default async function run({ budget }) {
  return { summary: \`budget \${budget.total}\` };
}
`;
  const store = new ProjectWorkflowRunStore(WORKFLOW_TOOL_TEST_CWD);

  await input({ source: "interactive", text: "dynamax +50k audit it in the background" }, ctx);
  assert.equal(await dynamaxSection("user"), DYNAMAX_REMINDER);
  const started = await extension.tool.execute("call-continuation", { script, background: true }, undefined, () => {}, ctx);
  const runId = isRecord(started) && isRecord(started.details) ? started.details.runId : undefined;
  if (typeof runId !== "string") throw new Error("expected background run id");
  const origin = (await store.load(runId))?.background?.origin;
  assert.equal(origin?.wakeOnComplete, true);
  assert.equal(origin?.dynamaxContinuation, true);
  assert.equal((await store.load(runId))?.turnPool?.total, 50_000);

  // The turn that started it ends; the delivery then waits for the idle session.
  await emitSettled();
  assert.equal(await dynamaxSection("custom"), undefined, "a one-shot alone never covers a custom-message turn");
  idle = true;
  const deliveryIndex = () => extension.sentMessages.findIndex((message) => JSON.stringify(message).includes(runId));
  await waitUntil(async () => {
    if (deliveryIndex() >= 0) return true;
    await emitSettled();
    return deliveryIndex() >= 0;
  }, "woken delivery");
  assert.deepEqual(extension.sentMessageOptions[deliveryIndex()], { triggerTurn: true });

  // The turn the delivery starts continues the request, drawing on the pool its background run left.
  assert.equal(await dynamaxSection("custom"), DYNAMAX_CONTINUATION_REMINDER);
  assert.match(toolResultText(await extension.tool.execute("call-continued", { script }, undefined, () => {}, ctx)), /budget 50000/);
});

test("a failed tool-invoked workflow stays available to /workflow:inspector", async () => {
  const extension = captureWorkflowExtension();
  const inspector = extension.commands.get("workflow:inspector");
  if (!inspector) throw new Error("expected /workflow:inspector command");
  const notifications: string[] = [];
  const ctx = { ...HEADLESS_CTX, ui: { notify: (message: string) => notifications.push(message) } } as unknown as ExtensionCommandContext;
  const script = `
export const meta = { name: "failing-inspect-probe", description: "Failed inspector probe" };
export default async function run({ phase, log }) {
  phase("Doomed");
  log("failing workflow log");
  throw new Error("boom");
}
`;

  // A failed run comes back as a failed call, so the usage it spent can still reach the session.
  const failed = await extension.tool.execute("call-failing-inspect", { script }, undefined, () => {}, ctx);
  assert.ok(isRecord(failed));
  assert.equal(failed.isError, true);
  assert.ok(isRecord(failed.details) && typeof failed.details.runId === "string", "a failed run keeps its run id in the session");
  assert.deepEqual(failed.details, { error: "workflow_failed", name: "failing-inspect-probe", message: "boom", runId: failed.details.runId });
  assert.match(JSON.stringify(failed.content), /Workflow failing-inspect-probe failed: boom/);
  await inspector.handler("", ctx);

  const inspection = notifications.at(-1) ?? "";
  assert.match(inspection, /Workflow inspector: failing-inspect-probe/);
  assert.match(inspection, /Phase: Doomed/);
  assert.match(inspection, /failing workflow log/);
});

test("a TUI tool-invoked workflow leaves the inspector closed so the agent's reply stays in view", async () => {
  const tool = captureWorkflowTool();
  const { ctx, customCalls } = createTuiContext();
  const script = `
export const meta = { name: "inspect-live-probe", description: "Live inspector probe" };
export default async function run({ phase }) {
  phase("Live");
  return { ok: true };
}
`;

  await tool.execute("call-2", { script }, undefined, () => {}, ctx);

  assert.equal(customCalls(), 0);
});

test("the reopened inspector reports a failed tool-invoked run as failed", async () => {
  const extension = captureWorkflowExtension();
  const inspector = extension.commands.get("workflow:inspector");
  if (!inspector) throw new Error("expected /workflow:inspector command");
  const { ctx, customRenders } = createTuiContext(undefined, "inspector-failed-state");
  const script = `
export const meta = { name: "failed-state-probe", description: "Failed state probe" };
export default async function run({ phase }) {
  phase("Doomed");
  throw new Error("boom");
}
`;

  const failed = await extension.tool.execute("call-failed-state", { script }, undefined, () => {}, ctx);
  assert.ok(isRecord(failed));
  assert.equal(failed.isError, true);
  await inspector.handler("", ctx as ExtensionCommandContext);

  assert.match(customRenders().at(-1)?.[0] ?? "", /failed-state-probe.*✗ failed/);
});

test("the results command and shortcut reopen the last code-review findings without rerunning it", async () => {
  const extension = captureWorkflowExtension();
  const command = extension.commands.get("workflow:results");
  const shortcut = extension.shortcuts.find((candidate) => candidate.description === "Open last code-review results");
  if (!command) throw new Error("expected /workflow:results command");
  if (!shortcut) throw new Error("expected code-review results shortcut");
  assert.equal(shortcut.key, DEFAULT_REVIEW_RESULTS_SHORTCUT);

  const runCounter = globalThis as typeof globalThis & { __piWorkflowResultsTestRuns?: number };
  runCounter.__piWorkflowResultsTestRuns = 0;
  const script = codeReviewScript(
    "Retained review result probe",
    RETAINED_REVIEW_RESULT,
    'globalThis["__piWorkflowResultsTestRuns"] = (globalThis["__piWorkflowResultsTestRuns"] ?? 0) + 1;',
  );
  try {
    await extension.tool.execute("call-results-retain", { script }, undefined, () => {}, HEADLESS_CTX);
    assert.equal(runCounter.__piWorkflowResultsTestRuns, 1);

    const tui = createTuiContext({ action: "fix", issueIds: ["R001"] });
    await command.handler("", tui.ctx as ExtensionCommandContext);
    assert.equal(tui.customCalls(), 1);
    assert.match(tui.customRenders()[0]?.join("\n") ?? "", /Review findings/);
    assert.match(tui.customRenders()[0]?.join("\n") ?? "", /R001/);
    assert.match(tui.notifications().join("\n"), /Verifying the reviewed snapshot/);
    assert.equal(runCounter.__piWorkflowResultsTestRuns, 1);

    await shortcut.handler(tui.ctx);
    assert.equal(tui.customCalls(), 2);
    assert.equal(runCounter.__piWorkflowResultsTestRuns, 1);
  } finally {
    delete runCounter.__piWorkflowResultsTestRuns;
  }
});

test("reopening retained results preserves the review when the viewer rejects", async () => {
  const extension = captureWorkflowExtension();
  const command = extension.commands.get("workflow:results");
  if (!command) throw new Error("expected /workflow:results command");
  await extension.tool.execute(
    "call-results-viewer-rejection",
    { script: codeReviewScript("Rejected viewer probe", RETAINED_REVIEW_RESULT) },
    undefined,
    () => {},
    HEADLESS_CTX,
  );

  const tui = createTuiContext();
  tui.ctx.ui.custom = async <T>(): Promise<T> => {
    throw new Error("viewer failed");
  };

  await command.handler("", tui.ctx as ExtensionCommandContext);

  assert.equal(tui.notifications().at(-1), "Review completed, but the findings viewer could not be opened.");
});

test("an empty code review replaces stale retained findings", async () => {
  const extension = captureWorkflowExtension();
  const command = extension.commands.get("workflow:results");
  if (!command) throw new Error("expected /workflow:results command");
  const populatedScript = codeReviewScript("Populated review result probe", RETAINED_REVIEW_RESULT);
  const emptyScript = codeReviewScript("Empty review result probe", { summary: "No findings.", findings: [], nextSteps: [] });
  await extension.tool.execute("call-results-populated", { script: populatedScript }, undefined, () => {}, HEADLESS_CTX);
  await extension.tool.execute("call-results-empty", { script: emptyScript }, undefined, () => {}, HEADLESS_CTX);

  const tui = createTuiContext();
  await command.handler("", tui.ctx as ExtensionCommandContext);

  assert.equal(tui.customCalls(), 0);
  assert.equal(tui.notifications().at(-1), "The last code review had no findings");
});

test("a malformed code-review context clears the retained report instead of reopening stale findings", async () => {
  const extension = captureWorkflowExtension();
  const command = extension.commands.get("workflow:results");
  if (!command) throw new Error("expected /workflow:results command");
  const populatedScript = codeReviewScript("Populated context probe", RETAINED_REVIEW_RESULT);
  const malformedScript = codeReviewScript("Malformed context probe", {
    ...RETAINED_REVIEW_RESULT,
    reviewContext: { workflowName: "code-review", target: "PR", files: ["src/app.ts"] },
  });
  await extension.tool.execute("call-results-valid-context", { script: populatedScript }, undefined, () => {}, HEADLESS_CTX);
  await extension.tool.execute("call-results-invalid-context", { script: malformedScript }, undefined, () => {}, HEADLESS_CTX);

  const tui = createTuiContext();
  await command.handler("", tui.ctx as ExtensionCommandContext);

  assert.equal(tui.customCalls(), 0);
  assert.equal(tui.notifications().at(-1), "No code-review result is available yet. Run /workflow code-review first.");
});

test("retained code-review results stay isolated to their originating session", async () => {
  const extension = captureWorkflowExtension();
  const command = extension.commands.get("workflow:results");
  if (!command) throw new Error("expected /workflow:results command");
  const sessionA = {
    ...HEADLESS_CTX,
    sessionManager: createSessionManager("session-a"),
  } as ExtensionContext;
  await extension.tool.execute(
    "call-results-session-a",
    { script: codeReviewScript("Session isolation probe", RETAINED_REVIEW_RESULT) },
    undefined,
    () => {},
    sessionA,
  );

  const sessionB = createTuiContext(undefined, "session-b");
  await command.handler("", sessionB.ctx as ExtensionCommandContext);
  assert.equal(sessionB.customCalls(), 0);
  assert.match(sessionB.notifications().at(-1) ?? "", /No code-review result is available/);

  const reopenedA = createTuiContext(undefined, "session-a");
  await command.handler("", reopenedA.ctx as ExtensionCommandContext);
  assert.equal(reopenedA.customCalls(), 1);
});

test("the picker's authored temporary workflow activates Dynamax for the run it starts", async () => {
  const extension = captureWorkflowExtension();
  const command = extension.commands.get("workflow");
  if (!command) throw new Error("expected /workflow command");
  const statuses = new Map<string, string | undefined>();
  let armedBeforeIdle: { status: string | undefined; sent: number } | undefined;
  const ctx = {
    ...HEADLESS_CTX,
    hasUI: true,
    waitForIdle: async () => {
      armedBeforeIdle = { status: statuses.get("dynamax"), sent: extension.sentUserMessages.length };
    },
    ui: {
      select: async (_title: string, options: readonly string[]) => options.find((option) => option.startsWith("+ author a one-off workflow")),
      editor: async () => "inspect src and summarize risks",
      notify: () => {},
      setStatus: (key: string, value: string | undefined) => statuses.set(key, value),
      theme: createTestTheme(),
    },
  } as unknown as ExtensionCommandContext;

  await command.handler("", ctx);

  assert.deepEqual(armedBeforeIdle, { status: undefined, sent: 0 }, "the one-shot is armed and sent only once the host is idle");
  assert.match(String(extension.sentUserMessages[0]), /inspect src and summarize risks/);
  assert.match(statuses.get("dynamax") ?? "", /next prompt/);
});

test("workflow inspector history stays isolated to its originating session", async () => {
  const extension = captureWorkflowExtension();
  const command = extension.commands.get("workflow:inspector");
  if (!command) throw new Error("expected /workflow:inspector command");
  const sessionA = {
    ...HEADLESS_CTX,
    sessionManager: createSessionManager("inspector-session-a"),
  } as ExtensionContext;
  const script = `
export const meta = { name: "inspector-session-probe", description: "Inspector session probe" };
export default async function run({ phase }) {
  phase("Scoped");
  return { ok: true };
}
`;

  await extension.tool.execute("call-inspector-session-a", { script }, undefined, () => {}, sessionA);

  const sessionB = createTuiContext(undefined, "inspector-session-b");
  await command.handler("", sessionB.ctx as ExtensionCommandContext);
  assert.equal(sessionB.customCalls(), 0);
  assert.equal(sessionB.notifications().at(-1), "No workflow inspector is available yet");

  const reopenedA = createTuiContext(undefined, "inspector-session-a");
  await command.handler("", reopenedA.ctx as ExtensionCommandContext);
  assert.equal(reopenedA.customCalls(), 1);
  assert.deepEqual(reopenedA.customOptions()[0], WORKFLOW_INSPECTOR_OVERLAY_OPTIONS);
  assert.match(reopenedA.customRenders().at(-1)?.join("\n") ?? "", /inspector-session-probe/);
});

test("the inspector shortcut opens the active workflow inspector while the workflow tool is running", async () => {
  const { tool, shortcuts } = captureWorkflowExtension();
  const { ctx, customCalls, customOptions, customRenders } = createTuiContext();
  const shortcut = shortcuts.find((candidate) => candidate.description === "Open workflow inspector");
  if (!shortcut) throw new Error("expected Dynamax inspector shortcut");
  const script = `
export const meta = { name: "inspect-live-shortcut-probe", description: "Live inspector shortcut probe" };
export default async function run({ phase }) {
  phase("Shortcut Live");
  globalThis["__piWorkflowShortcutLiveStarted"] = true;
  await globalThis["__piWorkflowShortcutLiveGate"];
  return { ok: true };
}
`;
  // Hold the run open so the shortcut can only find the active inspection: a completed
  // snapshot is recorded only when the run finishes.
  const runtime = globalThis as typeof globalThis & { __piWorkflowShortcutLiveGate?: Promise<void>; __piWorkflowShortcutLiveStarted?: boolean };
  const gate = Promise.withResolvers<void>();
  runtime.__piWorkflowShortcutLiveGate = gate.promise;

  try {
    const running = tool.execute("call-3", { script }, undefined, () => {}, ctx);
    await waitUntil(() => runtime.__piWorkflowShortcutLiveStarted === true, "live workflow body");

    await shortcut.handler(ctx);

    assert.equal(customCalls(), 1);
    assert.deepEqual(customOptions().at(-1), WORKFLOW_INSPECTOR_OVERLAY_OPTIONS);
    assert.match(customRenders().at(-1)?.join("\n") ?? "", /inspect-live-shortcut-probe.*● running · Shortcut Live/);
    gate.resolve();
    await running;
  } finally {
    gate.resolve();
    delete runtime.__piWorkflowShortcutLiveGate;
    delete runtime.__piWorkflowShortcutLiveStarted;
  }
});
