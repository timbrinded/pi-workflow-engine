import { identifyCandidates } from "../.pi/extensions/pi-workflow-engine/src/advisory-evidence.ts";
import assert from "node:assert/strict";
import { test } from "bun:test";
import codeReview from "../.pi/extensions/pi-workflow-engine/workflows/code-review.ts";
import diagnose from "../.pi/extensions/pi-workflow-engine/workflows/diagnose.ts";
import perfReview from "../.pi/extensions/pi-workflow-engine/workflows/perf-review.ts";
import refactorScout from "../.pi/extensions/pi-workflow-engine/workflows/refactor-scout.ts";
import { parallel, pipeline } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import type { AdvisoryCandidate, AdvisoryFinding, AdvisoryReport } from "../.pi/extensions/pi-workflow-engine/src/advisory-schema.ts";
import type { AgentOptions, WorkflowApi, WorkflowProgressEvent, WorkflowRunStats } from "../.pi/extensions/pi-workflow-engine/src/types.ts";

interface AgentCall {
  prompt: string;
  label: string | undefined;
  phase: string | undefined;
  tools: string[] | undefined;
  toolHints: readonly string[] | undefined;
  resume: AgentOptions["resume"];
  profile: AgentOptions["profile"];
}

interface ScriptedApi extends WorkflowApi {
  readonly calls: AgentCall[];
  readonly phases: string[];
  readonly logs: string[];
  readonly events: WorkflowProgressEvent[];
}

type ReportResult = AdvisoryReport & {
  stats: WorkflowRunStats;
};

function createScriptedApi(responses: unknown[], args = ""): ScriptedApi {
  const queue = [...responses];
  const calls: AgentCall[] = [];
  const phases: string[] = [];
  const logs: string[] = [];
  const events: WorkflowProgressEvent[] = [];
  const agent = (async (prompt: string, opts?: AgentOptions) => {
    calls.push({
      prompt,
      label: opts?.label,
      phase: opts?.phase,
      tools: opts?.tools,
      toolHints: opts?.toolHints,
      resume: opts?.resume,
      profile: opts?.profile,
    });
    if (queue.length === 0) throw new Error(`No scripted response for agent ${opts?.label ?? "(unlabelled)"}`);
    return queue.shift();
  }) as WorkflowApi["agent"];

  return {
    calls,
    phases,
    logs,
    events,
    agent,
    classify: async () => {
      throw new Error("no classifier is configured in this test");
    },
    workflow: async () => {
      throw new Error("sub-workflows are not enabled in these tests");
    },
    parallel,
    pipeline,
    phase: (title) => phases.push(title),
    log: (message) => logs.push(message),
    progress: (event) => events.push(event),
    args,
    input: args,
    fromRuns: {},
    cwd: process.cwd(),
    budget: { total: null, spent: () => 0, remaining: () => Infinity, reserve: () => 0, reserved: () => 0 },
    agents: { max: 64, remaining: () => 64 },
    signal: undefined,
  };
}

function candidate(summary: string, category: string, file = "src/example.ts", line = 12): AdvisoryCandidate {
  return {
    summary,
    category,
    locations: [{ file, line }],
    impact: `${summary} impact`,
    recommendation: `${summary} recommendation`,
  };
}

function finding(summary: string, category: string, confidence: AdvisoryFinding["confidence"] = "high"): AdvisoryFinding {
  return {
    summary,
    category,
    severity: "medium",
    confidence,
    locations: [{ file: "src/example.ts", line: 12 }],
    evidence: [`${summary} evidence`],
    impact: `${summary} impact`,
    recommendation: `${summary} recommendation`,
  };
}

function report(summary: string, findings: AdvisoryFinding[] = []): AdvisoryReport {
  return {
    summary,
    findings,
    nextSteps: findings.length > 0 ? ["Review the finding."] : ["No action."],
  };
}

function asReportResult(value: unknown): ReportResult {
  assert.ok(value && typeof value === "object", "expected object result");
  return value as ReportResult;
}

function emptyCandidates(): { candidates: AdvisoryCandidate[] } {
  return { candidates: [] };
}

const EXPECTED_ADVISORY_TOOLS = ["read", "bash", "grep", "find", "ls"];
const EXPECTED_ADVISORY_TOOL_HINTS = ["search"];

const NO_FILES_SCOPE = { diffCommand: "git diff --no-color HEAD", files: [], summary: "No changed files." };

test("built-in advisory workflows request dynamic search-like tools", async () => {
  const codeReviewApi = createScriptedApi([NO_FILES_SCOPE]);
  await codeReview(codeReviewApi);
  assert.deepEqual(codeReviewApi.calls[0]?.tools, EXPECTED_ADVISORY_TOOLS);
  assert.deepEqual(codeReviewApi.calls[0]?.toolHints, EXPECTED_ADVISORY_TOOL_HINTS);
  assert.equal(codeReviewApi.calls[0]?.profile, "medium");

  const diagnoseApi = createScriptedApi([{ symptom: "failing command", commands: [], files: [], observations: [] }], "failing command");
  await diagnose(diagnoseApi);
  assert.deepEqual(diagnoseApi.calls[0]?.tools, EXPECTED_ADVISORY_TOOLS);
  assert.deepEqual(diagnoseApi.calls[0]?.toolHints, EXPECTED_ADVISORY_TOOL_HINTS);
  assert.equal(diagnoseApi.calls[0]?.profile, "medium");

  const refactorApi = createScriptedApi([{ target: ".", files: [], summary: "Nothing to scout." }]);
  await refactorScout(refactorApi);
  assert.deepEqual(refactorApi.calls[0]?.tools, EXPECTED_ADVISORY_TOOLS);
  assert.deepEqual(refactorApi.calls[0]?.toolHints, EXPECTED_ADVISORY_TOOL_HINTS);
  assert.equal(refactorApi.calls[0]?.profile, "medium");

  const perfApi = createScriptedApi([{ target: "startup", files: [], commands: [], summary: "No path identified." }]);
  await perfReview(perfApi);
  assert.deepEqual(perfApi.calls[0]?.tools, EXPECTED_ADVISORY_TOOLS);
  assert.deepEqual(perfApi.calls[0]?.toolHints, EXPECTED_ADVISORY_TOOL_HINTS);
  assert.equal(perfApi.calls[0]?.profile, "medium");
});

test("code-review scope teaches parser-safe path and revision diff syntax", async () => {
  const api = createScriptedApi([NO_FILES_SCOPE], "review src/a.ts and src/b.ts");

  await codeReview(api);

  const prompt = api.calls[0]?.prompt ?? "";
  assert.match(prompt, /git diff -- <path> \[<path>\.\.\.\]/);
  assert.match(prompt, /A\.\.B.*A\.\.\.B/);
  assert.match(prompt, /Never emit ambiguous two-operand forms/);
});

test("code-review returns the empty report when scope has no files", async () => {
  const api = createScriptedApi([NO_FILES_SCOPE]);

  const result = asReportResult(await codeReview(api));

  assert.equal(result.summary, "No changes found to review.");
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.stats, { files: 0, candidates: 0, verified: 0, kept: 0, dropped: 0, refuted: 0 });
});

for (const { when, diff, summary, nextSteps } of [
  {
    when: "is empty",
    diff: "",
    summary: "No changes found to review: `git diff --no-ext-diff main...HEAD` has no added or modified files.",
    nextSteps: ["Provide a PR, ref range, or changed files to review."],
  },
  {
    when: "only deletes, renames, changes modes or touches binary files",
    diff: "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n" +
      "diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const gone = true;\n" +
      "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n" +
      "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n",
    summary: "Nothing to review line by line: `git diff --no-ext-diff main...HEAD` only deletes or renames files, changes file modes, or touches binary files; there are no added lines to anchor findings on.",
    nextSteps: ["Inspect the deleted, renamed, mode-changed or binary files directly; code-review anchors findings on added lines only."],
  },
]) {
  test(`code-review trusts the captured diff over the scope's file list and skips finders when it ${when}`, async () => {
    const api = createScriptedApi([{ diffCommand: "git diff main...HEAD", files: ["src/merged.ts"], summary: "Already merged." }]);

    const result = asReportResult(await codeReview(api, {
      captureReviewMaterial: async () => ({ ok: true, diff, snapshot: { status: "unavailable", reason: "fixture" } }),
    }));

    assert.equal(result.summary, summary);
    assert.deepEqual(result.nextSteps, nextSteps);
    assert.deepEqual(result.findings, []);
    assert.deepEqual(api.calls.map((call) => call.label), ["scope"]);
  });
}

/** code-review over one changed line where the logic-bugs finder surfaces one candidate that is confirmed. */
async function reviewOneConfirmedCandidate(args = "", scope: Record<string, unknown> = {}) {
  const surviving = candidate("confirmed bug", "bug");
  const api = createScriptedApi([
    {
      diffCommand: "git diff",
      files: ["src/example.ts"],
      summary: "One risky change.",
      conventions: "Prefer direct tests.",
      ...scope,
    },
    { candidates: [surviving] },
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    { verdict: "CONFIRMED", evidence: ["src/example.ts:12 proves the bug"] },
    report("One confirmed bug.", [{ ...finding("confirmed bug", "bug"), sourceCandidateIds: identifyCandidates([surviving], "logic-bugs")[0]!.sourceCandidateIds }]),
  ], args);

  const result = asReportResult(await codeReview(api, {
    captureReviewMaterial: async () => ({
      ok: true,
      diff: "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -11,1 +11,2 @@\n unchanged\n+confirmed bug\n",
      snapshot: { status: "unavailable", reason: "fixture" },
    }),
  }));
  return { api, result };
}

test("code-review verifies one candidate and passes evidence into synthesis", async () => {
  const { api, result } = await reviewOneConfirmedCandidate();
  const synthesize = api.calls.find((call) => call.label === "synthesize");

  assert.equal(result.summary, "One confirmed bug.");
  assert.equal(result.stats.candidates, 1);
  assert.equal(result.stats.verified, 1);
  assert.equal(result.stats.kept, 1);
  assert.match(synthesize?.prompt ?? "", /src\.example\.ts:12 proves the bug|src\/example\.ts:12 proves the bug/);
  assert.match(synthesize?.prompt ?? "", /confirmed bug impact/);
  assert.deepEqual(synthesize?.tools, []);
  assert.equal(synthesize?.resume, "read-only");
  assert.equal(synthesize?.profile, "medium");
  assert.ok(api.calls.filter((call) => call.label?.startsWith("find:")).every((call) => call.profile === "medium"));
  assert.ok(api.calls.filter((call) => call.label?.startsWith("verify:")).every((call) => call.profile === "small"));
});

for (const { when, args, reportingBar } of [
  { when: "have none", args: "look at the parser", reportingBar: "(none)" },
  { when: "state one", args: "look at the parser; only report bugs with a failing input", reportingBar: "Only report bugs with a failing input." },
]) {
  test(`code-review gives finders only the focus and synthesis the reporting bar when the instructions ${when}`, async () => {
    const { api } = await reviewOneConfirmedCandidate(args, { focus: "the parser", reportingBar });
    const prompts = (prefix: string) => api.calls.filter((call) => call.label?.startsWith(prefix)).map((call) => call.prompt);
    const [synthesis = ""] = prompts("synthesize");

    assert.deepEqual([prompts("find:").length, prompts("verify:").length], [5, 1]);
    assert.ok(prompts("find:").every((prompt) => prompt.includes("the parser") && !prompt.includes(args)));
    assert.ok(prompts("verify:").every((prompt) => prompt.includes(args)));
    // A focus alone must not tell synthesis to drop verified findings outside it.
    assert.equal(synthesis.includes("## Reporting bar"), reportingBar !== "(none)");
    assert.equal(synthesis.includes(args), reportingBar !== "(none)");
  });
}

test("refactor-scout returns the empty report when no files are scoped", async () => {
  const api = createScriptedApi([
    {
      target: ".",
      files: [],
      summary: "Nothing to scout.",
    },
  ]);

  const result = asReportResult(await refactorScout(api));

  assert.equal(result.summary, "No files were identified for refactor scouting.");
  assert.deepEqual(result.findings, []);
  assert.equal(result.stats.files, 0);
});

test("refactor-scout runs all finder agents before verifier agents", async () => {
  const opportunity = candidate("extract duplicate helper", "duplication");
  const api = createScriptedApi([
    {
      target: "src",
      files: ["src/example.ts"],
      summary: "Example module.",
      conventions: "Keep changes small.",
    },
    { candidates: [opportunity] },
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    { verdict: "PLAUSIBLE", evidence: ["Two duplicated branches."] },
    report("One refactor opportunity.", [{ ...finding("extract duplicate helper", "duplication", "medium"), sourceCandidateIds: identifyCandidates([opportunity], "duplication")[0]!.sourceCandidateIds }]),
  ]);

  const result = asReportResult(await refactorScout(api));
  const labels = api.calls.map((call) => call.label ?? "");
  const firstVerifyIndex = labels.findIndex((label) => label.startsWith("verify:"));
  const findIndexes = labels.map((label, index) => ({ label, index })).filter(({ label }) => label.startsWith("find:"));

  assert.equal(result.stats.candidates, 1);
  assert.equal(findIndexes.length, 6);
  assert.ok(firstVerifyIndex > -1, `expected verifier call in ${JSON.stringify(labels)}`);
  assert.ok(findIndexes.every(({ index }) => index < firstVerifyIndex), `expected all finders before verify: ${JSON.stringify(labels)}`);
});

test("diagnose keeps refuted hypotheses out of final findings", async () => {
  const refuted = candidate("stale fixture decoy", "test-fixture");
  const confirmed = candidate("wrong branch condition", "root-cause");
  const api = createScriptedApi([
    {
      symptom: "test fails",
      commands: ["bun test"],
      files: ["src/example.ts"],
      observations: ["The failure enters the wrong branch."],
    },
    { candidates: [refuted, confirmed] },
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    { verdict: "REFUTED", evidence: ["Fixture is current."] },
    { verdict: "CONFIRMED", evidence: ["Condition is inverted."] },
    report("One root cause.", [{ ...finding("wrong branch condition", "root-cause"), sourceCandidateIds: identifyCandidates([refuted, confirmed], "recent-change")[1]!.sourceCandidateIds }]),
  ]);

  const result = asReportResult(await diagnose(api));

  assert.equal(result.stats.candidates, 2);
  assert.equal(result.stats.verified, 2);
  assert.equal(result.stats.kept, 1);
  assert.equal(result.stats.refuted, 1);
  assert.deepEqual(
    result.findings.map((item) => item.summary),
    ["wrong branch condition"],
  );
});

test("diagnose counts hypotheses refuted by the challenge stage", async () => {
  const api = createScriptedApi([
    { symptom: "test fails", commands: [], files: ["src/example.ts"], observations: [] },
    { candidates: [candidate("stale cache", "root-cause")] },
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    { verdict: "PLAUSIBLE", evidence: ["The cache is read before refresh."] },
    { outcome: "counterexample", evidence: ["Refresh runs first."], experiment: "" },
    { outcome: "refuted", evidence: ["Refresh runs first."], reason: "The cache is refreshed before use." },
  ], "--challenge test fails");

  const result = asReportResult(await diagnose(api));

  assert.equal(result.stats.verified, 1);
  assert.equal(result.stats.kept, 0);
  assert.equal(result.stats.refuted, 1);
});

test("perf-review returns the empty report when no performance files are scoped", async () => {
  const api = createScriptedApi([
    {
      target: "startup",
      files: [],
      commands: [],
      summary: "No path identified.",
    },
  ]);

  const result = asReportResult(await perfReview(api));

  assert.equal(result.summary, "No performance-relevant files were identified.");
  assert.deepEqual(result.findings, []);
  assert.equal(result.stats.files, 0);
});

test("perf-review keeps weak measurement findings advisory", async () => {
  const measurementGap = candidate("missing startup benchmark", "measurement");
  const measurementFinding = {
    ...finding("missing startup benchmark", "measurement", "medium"),
    severity: "low" as const,
    recommendation: "Measure startup before optimizing the path.",
  };
  const api = createScriptedApi([
    {
      target: "startup",
      files: ["src/example.ts"],
      commands: ["bun run bench:startup"],
      summary: "Startup path.",
      knownMeasurements: "No current measurement.",
    },
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    emptyCandidates(),
    { candidates: [measurementGap] },
    { verdict: "PLAUSIBLE", evidence: ["No benchmark output is checked in."] },
    report("Measurement gap only.", [{ ...measurementFinding, sourceCandidateIds: identifyCandidates([measurementGap], "measurement")[0]!.sourceCandidateIds }]),
  ]);

  const result = asReportResult(await perfReview(api));
  const synthesize = api.calls.find((call) => call.label === "synthesize");

  assert.equal(result.stats.kept, 1);
  assert.equal(result.findings[0]?.category, "measurement");
  assert.equal(result.findings[0]?.confidence, "medium");
  assert.match(result.findings[0]?.recommendation ?? "", /Measure startup before optimizing/);
  assert.match(synthesize?.prompt ?? "", /PLAUSIBLE, measurement/);
  assert.match(synthesize?.prompt ?? "", /Prefer measurement recommendations before optimization recommendations/);
});

test("perf-review and refactor-scout keep the --challenge flag out of the user instructions", async () => {
  const scope = { target: "src/engine.ts", files: ["src/engine.ts"], commands: [], summary: "Engine module." };
  for (const workflow of [perfReview, refactorScout]) {
    const api = createScriptedApi([scope], "--challenge=0 src/engine.ts");
    await workflow(api);
    const finder = api.calls.find((call) => call.label?.startsWith("find:"))?.prompt ?? "";
    assert.match(finder, /## User instructions \(verbatim\)\nsrc\/engine\.ts\n/);
    assert.doesNotMatch(finder, /--challenge/);
  }
});
