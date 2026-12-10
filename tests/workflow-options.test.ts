import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_WORKFLOW_AGENT_RETRIES,
  DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS,
  DEFAULT_WORKFLOW_MAX_AGENTS,
  DEFAULT_WORKFLOW_USAGE_LIMIT_MAX_ATTEMPTS,
  DEFAULT_WORKFLOW_USAGE_LIMIT_MAX_DELAY_MS,
  defaultConcurrency,
  parseWorkflowInvocation,
  resolveWorkflowRunOptions,
} from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import type { WorkflowModule } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { buildTemporaryWorkflowAuthorPrompt, pickWorkflow } from "../.pi/extensions/pi-workflow-engine";

test("defaultConcurrency preserves existing formula", () => {
  assert.equal(defaultConcurrency(1), 2);
  assert.equal(defaultConcurrency(2), 2);
  assert.equal(defaultConcurrency(16), 8);
});

test("resolveWorkflowRunOptions clamps env and explicit tuning", () => {
  const env = {
    PI_WORKFLOW_PERF: "1",
    PI_WORKFLOW_CONCURRENCY: "999",
    PI_WORKFLOW_PARALLEL_SUBMISSION_LIMIT: "0",
  };
  assert.deepEqual(resolveWorkflowRunOptions({}, env), {
    perf: true,
    concurrency: 64,
    parallelSubmissionLimit: 1,
    maxAgents: DEFAULT_WORKFLOW_MAX_AGENTS,
    agentTimeoutMs: DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS,
    agentRetries: DEFAULT_WORKFLOW_AGENT_RETRIES,
    autoResumeOnUsageLimit: false,
    usageLimitMaxAttempts: DEFAULT_WORKFLOW_USAGE_LIMIT_MAX_ATTEMPTS,
    usageLimitMaxDelayMs: DEFAULT_WORKFLOW_USAGE_LIMIT_MAX_DELAY_MS,
    usageLimitAttempt: 0,
    resumeEditedWorkflow: false,
    budget: null,
  });

  assert.equal(resolveWorkflowRunOptions({ concurrency: -5 }, {}).concurrency, 1);
  assert.equal(resolveWorkflowRunOptions({ parallelSubmissionLimit: 20_000 }, {}).parallelSubmissionLimit, 10_000);
  assert.equal(resolveWorkflowRunOptions({ maxAgents: 20_000 }, {}).maxAgents, 10_000);
  assert.equal(resolveWorkflowRunOptions({ agentTimeoutMs: 100 }, {}).agentTimeoutMs, 1_000);
  assert.equal(resolveWorkflowRunOptions({ agentRetries: 20 }, {}).agentRetries, 10);
  assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_MAX_AGENTS: "12" }).maxAgents, 12);
  assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_AGENT_TIMEOUT_MS: "45000" }).agentTimeoutMs, 45_000);
  assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_AGENT_RETRIES: "2" }).agentRetries, 2);
  assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_USAGE_LIMIT_AUTO_RESUME: "1" }).autoResumeOnUsageLimit, true);
  assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_USAGE_LIMIT_MAX_ATTEMPTS: "4" }).usageLimitMaxAttempts, 4);
  assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_USAGE_LIMIT_MAX_DELAY_MS: "120000" }).usageLimitMaxDelayMs, 120_000);
  assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_MAX_AGENTS: "1.5" }).maxAgents, DEFAULT_WORKFLOW_MAX_AGENTS);
  assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_CONCURRENCY: "2.5" }).concurrency, defaultConcurrency());
  assert.equal(
    resolveWorkflowRunOptions({}, { PI_WORKFLOW_AGENT_TIMEOUT_MS: "1500.75" }).agentTimeoutMs,
    DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS,
  );
  assert.equal(
    resolveWorkflowRunOptions({}, { PI_WORKFLOW_AGENT_RETRIES: "1.5" }).agentRetries,
    DEFAULT_WORKFLOW_AGENT_RETRIES,
  );
});

test("parseWorkflowInvocation extracts tuning flags from slash command args", () => {
  const invocation = parseWorkflowInvocation("code-review --inspect --perf --concurrency=4 --parallel-limit 9 --max-agents 20 --agent-timeout-ms=45000 --agent-retries 2 --budget 50000 --resume old-run --resume-edited review src only");

  assert.equal(invocation.name, "code-review");
  assert.equal(invocation.args, "review src only");
  assert.deepEqual(invocation.options, {
    inspect: true,
    perf: true,
    concurrency: 4,
    parallelSubmissionLimit: 9,
    maxAgents: 20,
    agentTimeoutMs: 45_000,
    agentRetries: 2,
    budget: 50000,
    resumeFromRunId: "old-run",
    resumeEditedWorkflow: true,
  });

  const equalsForm = parseWorkflowInvocation("code-review --budget=50000 --resume=old-run review src only");
  assert.equal(equalsForm.args, "review src only");
  assert.deepEqual(equalsForm.options, { budget: 50000, resumeFromRunId: "old-run" });
});

test("parseWorkflowInvocation rejects non-integer agent limit options", () => {
  const invocation = parseWorkflowInvocation(
    "code-review --max-agents=1.5 --agent-timeout-ms nope --agent-retries=retry review src",
  );

  assert.equal(invocation.args, "nope review src");
  assert.deepEqual(invocation.options, {});
  assert.deepEqual(invocation.optionErrors, [
    "--max-agents requires an integer",
    "--agent-timeout-ms requires an integer",
    "--agent-retries requires an integer",
  ]);

  const emptyEquals = parseWorkflowInvocation("code-review --max-agents= --agent-timeout-ms= --agent-retries=");
  assert.deepEqual(emptyEquals.optionErrors, [
    "--max-agents requires an integer",
    "--agent-timeout-ms requires an integer",
    "--agent-retries requires an integer",
  ]);
});

test("parseWorkflowInvocation rejects invalid concurrency flags without consuming the next token", () => {
  const nextTokenForm = parseWorkflowInvocation("code-review --concurrency 4 review src");
  assert.equal(nextTokenForm.options.concurrency, 4);
  assert.equal(nextTokenForm.args, "review src");

  const missingValue = parseWorkflowInvocation("code-review --parallel-limit HEAD~1");
  assert.equal(missingValue.options.parallelSubmissionLimit, undefined);
  assert.equal(missingValue.args, "HEAD~1");
  assert.deepEqual(missingValue.optionErrors, ["--parallel-limit requires an integer"]);

  const followingFlag = parseWorkflowInvocation("code-review --concurrency --perf review src");
  assert.equal(followingFlag.options.perf, true);
  assert.equal(followingFlag.args, "review src");
  assert.deepEqual(followingFlag.optionErrors, ["--concurrency requires an integer"]);

  const invalidEquals = parseWorkflowInvocation("code-review --concurrency= --parallel-limit=2.5 review src");
  assert.deepEqual(invalidEquals.options, {});
  assert.deepEqual(invalidEquals.optionErrors, ["--concurrency requires an integer", "--parallel-limit requires an integer"]);
});

test("parseWorkflowInvocation rejects invalid budget flags without consuming positional args", () => {
  const cases = [
    { input: "code-review --budget", args: "" },
    { input: "code-review --budget=", args: "" },
    { input: "code-review --budget=abc review src", args: "review src" },
    { input: "code-review --budget review src", args: "review src" },
    { input: "code-review --budget=0 review src", args: "review src" },
    { input: "code-review --budget=-1 review src", args: "review src" },
    { input: "code-review --budget=1.5 review src", args: "review src" },
  ];

  for (const item of cases) {
    const invocation = parseWorkflowInvocation(item.input);
    assert.equal(invocation.args, item.args, item.input);
    assert.equal(invocation.options.budget, undefined, item.input);
    assert.deepEqual(invocation.optionErrors, ["--budget requires a positive integer output-token count"], item.input);
  }
});

test("parseWorkflowInvocation rejects invalid resume flags without consuming positional args", () => {
  const cases = [
    { input: "code-review --resume", args: "" },
    { input: "code-review --resume=", args: "" },
    { input: "code-review --resume --inspect review src", args: "review src" },
  ];

  for (const item of cases) {
    const invocation = parseWorkflowInvocation(item.input);
    assert.equal(invocation.args, item.args, item.input);
    assert.equal(invocation.options.resumeFromRunId, undefined, item.input);
    assert.deepEqual(invocation.optionErrors, ["--resume requires a workflow run id"], item.input);
  }
});

test("edited-workflow reuse is explicit and requires a resume run", () => {
  assert.deepEqual(parseWorkflowInvocation("code-review --resume-edited review src").optionErrors, [
    "--resume-edited requires --resume <run-id>",
  ]);
  assert.equal(resolveWorkflowRunOptions({ resumeEditedWorkflow: true }, {}).resumeEditedWorkflow, false);
  assert.equal(resolveWorkflowRunOptions({ resumeFromRunId: "old-run", resumeEditedWorkflow: true }, {}).resumeEditedWorkflow, true);
});

test("resume trust is explicit and requires a resume run", () => {
  assert.deepEqual(parseWorkflowInvocation("code-review --resume old-run --resume-trust review src").options, {
    resumeFromRunId: "old-run",
    resumeTrust: "unchanged-workspace",
  });
  assert.deepEqual(parseWorkflowInvocation("code-review --resume-trust review src").optionErrors, [
    "--resume-trust requires --resume <run-id>",
  ]);
  assert.equal(resolveWorkflowRunOptions({ resumeTrust: "unchanged-workspace" }, {}).resumeTrust, undefined);
  assert.equal(resolveWorkflowRunOptions({ resumeFromRunId: "old-run", resumeTrust: "unchanged-workspace" }, {}).resumeTrust, "unchanged-workspace");
});

test("resolveWorkflowRunOptions resolves budget env values strictly and rejects non-finite explicit budgets", () => {
  assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_BUDGET: "50000" }).budget, 50000);

  for (const value of ["abc", "", "0", "1.5"]) {
    assert.equal(resolveWorkflowRunOptions({}, { PI_WORKFLOW_BUDGET: value }).budget, null, value);
  }

  assert.throws(() => resolveWorkflowRunOptions({ budget: Number.NaN }, {}), RangeError);
  assert.throws(() => resolveWorkflowRunOptions({ budget: Infinity }, {}), RangeError);
});

test("parses result viewer workflow options", () => {
  const forcedOpen = parseWorkflowInvocation("code-review --result-viewer review src only");
  assert.equal(forcedOpen.name, "code-review");
  assert.equal(forcedOpen.args, "review src only");
  assert.deepEqual(forcedOpen.options, { resultViewer: "open" });

  const aliasOpen = parseWorkflowInvocation("code-review --review-viewer review src only");
  assert.deepEqual(aliasOpen.options, { resultViewer: "open" });

  const forcedSkip = parseWorkflowInvocation("code-review --no-result-viewer --no-review-viewer review src only");
  assert.equal(forcedSkip.args, "review src only");
  assert.deepEqual(forcedSkip.options, { resultViewer: "skip" });

  const normalText = parseWorkflowInvocation("code-review result viewer should inspect docs only");
  assert.equal(normalText.args, "result viewer should inspect docs only");
  assert.deepEqual(normalText.options, {});
});

test("pickWorkflow does not prompt for inspector by default", async () => {
  let confirmCalls = 0;
  const workflows = new Map<string, WorkflowModule>([
    [
      "code-review",
      {
        meta: { name: "code-review", description: "Review code" },
        default: async () => "ok",
      },
    ],
  ]);
  const ctx = {
    hasUI: true,
    mode: "rpc",
    ui: {
      async select() {
        return "code-review — Review code";
      },
      async input() {
        return " review src ";
      },
      async editor() {
        return "";
      },
      async confirm() {
        confirmCalls++;
        throw new Error("inspector prompt should not be shown");
      },
    },
  } as unknown as ExtensionCommandContext;

  const invocation = await pickWorkflow(workflows, ctx);

  assert.equal(confirmCalls, 0);
  assert.deepEqual(invocation, { kind: "run", name: "code-review", args: "review src" });
});

test("pickWorkflow cancels when the code-review target prompt is dismissed", async () => {
  const workflows = new Map<string, WorkflowModule>([
    ["code-review", { meta: { name: "code-review", description: "Review code" }, default: async () => "ok" }],
  ]);
  const ctx = {
    hasUI: true,
    mode: "tui",
    ui: {
      async custom() {
        return "code-review";
      },
      async input() {
        return undefined;
      },
    },
  } as unknown as ExtensionCommandContext;

  assert.equal(await pickWorkflow(workflows, ctx), undefined);
});

test("pickWorkflow maps Pi's native selection label back to the workflow name outside the TUI", async () => {
  let offered: readonly string[] = [];
  const workflows = new Map<string, WorkflowModule>([
    [
      "refactor-scout",
      {
        meta: {
          name: "refactor-scout",
          description:
            "Advisory-only refactor scout with a deliberately long description that would wrap in narrow terminal selectors.",
        },
        default: async () => "ok",
      },
    ],
  ]);
  const ctx = {
    hasUI: true,
    mode: "rpc",
    ui: {
      async select(_title: string, options: readonly string[]) {
        offered = options;
        return options.find((option) => option.startsWith("refactor-scout"));
      },
      async input() {
        return "";
      },
      async editor() {
        return "";
      },
    },
  } as unknown as ExtensionCommandContext;

  const invocation = await pickWorkflow(workflows, ctx);

  assert.match(offered.join("\n"), /refactor-scout — Advisory-only refactor scout/);
  assert.deepEqual(invocation, { kind: "run", name: "refactor-scout", args: "" });
});

test("buildTemporaryWorkflowAuthorPrompt asks for an inline one-shot workflow", () => {
  const prompt = buildTemporaryWorkflowAuthorPrompt("inspect src and summarize risks");

  assert.match(prompt, /dynamax author and run a temporary one-shot inline workflow/);
  assert.match(prompt, /inspect src and summarize risks/);
  assert.match(prompt, /workflow tool with a script argument, not a saved workflow name/);
  // The authoring rules live in the workflow tool's guidelines, which the model already sees.
  assert.doesNotMatch(prompt, /injected Type object/);
});
