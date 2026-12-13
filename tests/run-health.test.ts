import assert from "node:assert/strict";
import { test } from "bun:test";
import type { AgentRowSnapshot, WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import {
  formatRecoveryHint,
  formatRunHealth,
  isRunHealthDegraded,
  type RunHealthDiagnostics,
} from "../.pi/extensions/pi-workflow-engine/src/run-health.ts";

function row(label: string, overrides: Partial<AgentRowSnapshot> = {}): AgentRowSnapshot {
  return { id: 0, label, status: "done", toolUses: 0, ...overrides };
}

function snapshot(phases: Record<string, readonly AgentRowSnapshot[]>, logs: readonly string[] = []): WorkflowProgressSnapshot {
  return {
    runId: "run-health",
    title: "health",
    startedAt: 1,
    currentPhase: "Workflow",
    phases: Object.entries(phases).map(([title, agents]) => ({ title, agents })),
    counters: [],
    summary: [],
    lanes: [],
    laneOverflow: [],
    logs,
  };
}

const TIMING = {
  wallMs: 252_000,
  agentMs: 2_280_000,
  peakConcurrency: 8,
  concurrencyCap: 8,
  queueWaitP95Ms: 130_000,
  slowestAgents: [{ label: "synth", durationMs: 182_000 }],
};

test("a clean run reads as one Health line, with its timing when the run reported it", () => {
  const clean = snapshot({ Find: [row("a"), row("b")] });

  assert.deepEqual(formatRunHealth(clean, undefined, { audience: "transcript" }), ["Health: 2/2 agents ok"]);
  assert.deepEqual(formatRunHealth(clean, { counts: {}, warnings: {}, timing: TIMING }, { audience: "transcript" }), [
    "Health: 2/2 agents ok",
    "Time: 4m 12s wall · 38m agent-time · peak 8/8 concurrent · queue wait p95 2m 10s · slowest: synth 3m 2s",
  ]);
  assert.equal(isRunHealthDegraded(clean, undefined), false);
  assert.deepEqual(formatRunHealth(snapshot({}), undefined, { audience: "transcript" }), ["Health: no agents ran"]);
});

test("the Time line says a cap below the default throttled the run once agents spent over a quarter of their time waiting", () => {
  const clean = snapshot({ Find: [row("a")] });
  const time = (timing: Partial<typeof TIMING> & { readonly queueWaitMs?: number }) =>
    formatRunHealth(clean, { counts: {}, warnings: {}, timing: { ...TIMING, ...timing } }, { audience: "record" })[1] ?? "";

  // 1 is below every machine's default, which is at least 2.
  assert.match(time({ concurrencyCap: 1, peakConcurrency: 1, agentMs: 600_000, queueWaitMs: 400_000 }), / · concurrency 1 throttled this run \(40% of agent time waiting for a slot\)$/);
  assert.doesNotMatch(time({ concurrencyCap: 1, peakConcurrency: 1, agentMs: 600_000, queueWaitMs: 100_000 }), /throttled/, "a short wait is not throttling");
  assert.doesNotMatch(time({ concurrencyCap: 64, peakConcurrency: 64, agentMs: 600_000, queueWaitMs: 900_000 }), /throttled/, "a cap above the default throttled nothing the host lowered");
  assert.doesNotMatch(time({ concurrencyCap: 1, peakConcurrency: 1 }), /throttled/, "a record without the summed wait cannot tell");

  // The user's own PI_WORKFLOW_CONCURRENCY is the default a call's override is measured against, not a throttle.
  const saved = process.env.PI_WORKFLOW_CONCURRENCY;
  process.env.PI_WORKFLOW_CONCURRENCY = "2";
  try {
    assert.doesNotMatch(time({ concurrencyCap: 2, peakConcurrency: 2, agentMs: 600_000, queueWaitMs: 400_000 }), /throttled/);
    assert.match(time({ concurrencyCap: 1, peakConcurrency: 1, agentMs: 600_000, queueWaitMs: 400_000 }), /concurrency 1 throttled this run/);
  } finally {
    if (saved === undefined) delete process.env.PI_WORKFLOW_CONCURRENCY;
    else process.env.PI_WORKFLOW_CONCURRENCY = saved;
  }
});

test("a degraded run names every non-zero outcome, its failures, warnings and recent log lines", () => {
  const degraded = snapshot(
    {
      Verify: [
        row("verify:db", { status: "failed", errorCode: "WORKFLOW_AGENT_TIMEOUT", error: "agent timed out after 600s\nstack" }),
        row("verify:api", { status: "failed", errorCode: "WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE", error: "no final_answer" }),
        row("verify:ui"),
        row("verify:cli", { status: "skipped" }),
        row("verify:late", { status: "failed", errorCode: "WORKFLOW_BUDGET_EXCEEDED", error: "budget spent" }),
      ],
      Synthesize: [row("synth", { status: "failed" })],
    },
    Array.from({ length: 10 }, (_, index) => `log ${index}`),
  );
  const diagnostics: RunHealthDiagnostics = {
    counts: { scriptErrors: 3, nullSlots: 5, refusedBudget: 4 },
    warnings: { schema_reprompt: 2, journal_write_failed: 1 },
    scriptErrors: [
      { kind: "parallel", indexes: [2], count: 1, name: "TypeError", message: "x is undefined", line: 12, excerpt: "at script line 12: return x.y;" },
      { kind: "pipeline", indexes: [0, 1, 4], count: 5, stage: 1, message: "plain failure", line: 30 },
      { kind: "parallel", indexes: [0], count: 1, workflow: "child", name: "TypeError", message: "inner", line: 5, excerpt: "at child script line 5: return t.nope;" },
    ],
  };

  assert.deepEqual(formatRunHealth(degraded, diagnostics, { audience: "transcript" }), [
    "Health: 1/6 agents ok · 3 failed (WORKFLOW_AGENT_TIMEOUT ×1, WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE ×1, error ×1) · 1 skipped · 4 refused (budget) · 3 script errors · 5 null slots",
    "- verify:db [Verify] WORKFLOW_AGENT_TIMEOUT: agent timed out after 600s",
    "- verify:api [Verify] WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE: no final_answer",
    "- synth [Synthesize] error",
    "- parallel slot 2 threw TypeError: x is undefined",
    "  at script line 12: return x.y;",
    "- pipeline items 0, 1, 4 (+2 more) stage 1 threw plain failure at script line 30",
    "- child: parallel slot 0 threw TypeError: inner",
    "  at child script line 5: return t.nope;",
    "Warnings: schema_reprompt ×2, journal_write_failed ×1",
    "Recent log (last 8):",
    ...Array.from({ length: 8 }, (_, index) => `  log ${index + 2}`),
  ]);
  assert.equal(isRunHealthDegraded(degraded, diagnostics), true);
});

test("the record audience keeps counts, codes and script error sites, never messages or log lines", () => {
  const failed = snapshot(
    { Verify: [row("verify:db", { status: "failed", errorCode: "WORKFLOW_AGENT_TIMEOUT", error: "SECRET prompt text" })] },
    ["SECRET log"],
  );
  const diagnostics: RunHealthDiagnostics = {
    counts: { scriptErrors: 2 },
    warnings: {},
    scriptErrors: [
      { kind: "parallel", indexes: [0], count: 1, line: 3, message: "SECRET thrown", excerpt: "at script line 3: SECRET line" },
      { kind: "pipeline", indexes: [1], count: 1, stage: 2, workflow: "child", line: 7 },
    ],
  };
  const lines = formatRunHealth(failed, diagnostics, { audience: "record", runFailed: true });

  assert.deepEqual(lines, [
    "Health: 0/1 agents ok · 1 failed (WORKFLOW_AGENT_TIMEOUT ×1) · 2 script errors",
    "- verify:db [Verify] WORKFLOW_AGENT_TIMEOUT",
    "- parallel slot 0 threw a script error at script line 3",
    "- child: pipeline item 1 stage 2 threw a script error at child script line 7",
  ]);
  assert.doesNotMatch(lines.join("\n"), /SECRET/);

  // A delivery built from the record quotes the run's own lines from its sealed script, never a child's.
  const quoted = formatRunHealth(failed, diagnostics, {
    audience: "record",
    quote: (location, script = "script") => `at ${script} line ${location.line}: const sealed = true;`,
  });
  assert.deepEqual(quoted.slice(2), [
    "- parallel slot 0 threw a script error",
    "  at script line 3: const sealed = true;",
    "- child: pipeline item 1 stage 2 threw a script error at child script line 7",
  ]);
});

test("undefined slots are a hint, not lost coverage; stopped agents are counted apart from failures", () => {
  const sideEffects = snapshot({ Find: [row("a"), row("b")] });
  const undefinedOnly: RunHealthDiagnostics = { counts: { undefinedSlots: 2 }, warnings: {} };
  assert.deepEqual(formatRunHealth(sideEffects, undefinedOnly, { audience: "transcript" }), ["Health: 2/2 agents ok · 2 undefined slots"]);
  assert.equal(isRunHealthDegraded(sideEffects, undefinedOnly), false);

  const stopped = snapshot({ Find: [row("a"), row("b", { status: "failed", errorCode: "stopped", error: "The operation was aborted." })] });
  assert.deepEqual(formatRunHealth(stopped, undefined, { audience: "transcript" }), ["Health: 1/2 agents ok · 1 stopped"]);
  assert.equal(isRunHealthDegraded(stopped, undefined), true);

  // No configured classifier is a warning, which never degrades a run.
  const unavailable: RunHealthDiagnostics = { counts: {}, warnings: { classifier_unavailable: 1 } };
  assert.deepEqual(formatRunHealth(sideEffects, unavailable, { audience: "transcript" }), ["Health: 2/2 agents ok", "Warnings: classifier_unavailable ×1"]);
  assert.equal(isRunHealthDegraded(sideEffects, unavailable), false);
});

test("failure lines stop at five, and a failed run shows its log even with every agent ok", () => {
  const failures = Array.from({ length: 7 }, (_, index) => row(`find:${index}`, { status: "failed", errorCode: "WORKFLOW_PROVIDER_ERROR" }));
  const lines = formatRunHealth(snapshot({ Find: failures }), undefined, { audience: "record" });
  assert.equal(lines.filter((line) => line.startsWith("- find:")).length, 5);
  assert.equal(lines.at(-1), "- … 2 more failed (the Record lists each agent with its error code)");

  const clean = snapshot({ Find: [row("a")] }, ["run id: x"]);
  assert.deepEqual(formatRunHealth(clean, undefined, { audience: "transcript", runFailed: true }), [
    "Health: 1/1 agents ok",
    "Recent log (last 1):",
    "  run id: x",
  ]);
});

test("a live run's Health block reads queued and running agents as in progress and leaves the log to its digest", () => {
  const live = snapshot(
    { Find: [row("a"), row("b", { status: "running" }), row("c", { status: "queued" }), row("d", { status: "failed", errorCode: "WORKFLOW_PROVIDER_ERROR", error: "503" })] },
    ["run id: live"],
  );
  assert.deepEqual(formatRunHealth(live, undefined, { audience: "transcript", live: true }), [
    "Health: 1/4 agents ok · 1 failed (WORKFLOW_PROVIDER_ERROR ×1) · 2 in progress",
    "- d [Find] WORKFLOW_PROVIDER_ERROR: 503",
  ]);
  assert.deepEqual(formatRunHealth(snapshot({}), undefined, { audience: "transcript", live: true }), ["Health: no agents yet"]);
  // A settled run's leftover rows are still unfinished work, with its log.
  assert.deepEqual(formatRunHealth(live, undefined, { audience: "transcript" }).slice(0, 1), [
    "Health: 1/4 agents ok · 1 failed (WORKFLOW_PROVIDER_ERROR ×1) · 2 unfinished",
  ]);
  assert.match(formatRunHealth(live, undefined, { audience: "transcript" }).join("\n"), /Recent log \(last 1\):\n {2}run id: live/);
});

test("refused rows count apart from failures, and limit refusals are named", () => {
  const refused = snapshot({
    Find: [
      row("a", { status: "failed", errorCode: "WORKFLOW_AGENT_LIMIT_EXCEEDED" }),
      row("b", { status: "failed", errorCode: "WORKFLOW_BUDGET_EXCEEDED" }),
      row("c", { status: "running" }),
    ],
  });
  assert.deepEqual(formatRunHealth(refused, undefined, { audience: "record" }), [
    "Health: 0/3 agents ok · 1 unfinished · 2 refused (1 budget, 1 limit)",
  ]);
});

test("authoring warnings follow the engine warnings, with examples for the transcript and counts for the record", () => {
  const clean = snapshot({ Find: [row("find:1"), row("find:2")] });
  const diagnostics: RunHealthDiagnostics = {
    counts: {},
    warnings: { turn_retry: 1 },
    authoring: { default_tools: 2, phase_in_fan_out: 1 },
    authoringExamples: { default_tools: ["find:#"], phase_in_fan_out: ["script line 14"] },
  };

  assert.deepEqual(formatRunHealth(clean, diagnostics, { audience: "transcript" }), [
    "Health: 2/2 agents ok",
    "Warnings: turn_retry ×1",
    "Authoring warnings:",
    "- default_tools ×2 (find:#): no tools and no isolation, so it got pi's default tools (edit and write included) in the shared checkout; pass tools, or isolation: \"worktree\" for an agent that edits",
    "- phase_in_fan_out ×1 (script line 14): phase() inside a parallel/pipeline/map callback races across the concurrent branches; pass phase in each agent()'s options instead",
  ]);
  const record = formatRunHealth(clean, diagnostics, { audience: "record" });
  assert.equal(record[3], "- default_tools ×2: no tools and no isolation, so it got pi's default tools (edit and write included) in the shared checkout; pass tools, or isolation: \"worktree\" for an agent that edits");
  assert.doesNotMatch(record.join("\n"), /find:#|script line 14/);
  // Authoring warnings say how the next script should differ; they do not make this run degraded.
  assert.equal(isRunHealthDegraded(clean, diagnostics), false);
});

test("the recovery hint gives the exact resume call for an inline or a named run", () => {
  assert.deepEqual(
    formatRecoveryHint(
      { runId: "run-1", name: "probe", inline: true, scriptPersisted: true, argumentsPresent: true },
      { journaledCalls: 3, unjournaledCalls: 1 },
    ),
    [
      'Next: call workflow { scriptPath: ".pi/.workflow-runs/run-1.script.js", resumeFromRunId: "run-1", args: <the same args> } to resume this run.',
      "Pass the same args again: no run keeps them, and a call whose prompt changes misses the journal.",
      "Replay: 3 completed calls are journaled and will replay; 1 is not journaled and will run again.",
    ],
  );
  assert.deepEqual(formatRecoveryHint({ runId: "run-2", name: "code-review", inline: false, scriptPersisted: false, argumentsPresent: false }), [
    'Next: call workflow { name: "code-review", resumeFromRunId: "run-2" } to resume this run.',
  ]);
  assert.match(
    formatRecoveryHint({ runId: "run-3", name: "probe", inline: true, scriptPersisted: false }, { journaledCalls: 0, unjournaledCalls: 0 }).join("\n"),
    /^Next: the script was not persisted, so call workflow \{ script: <the same script>, resumeFromRunId: "run-3", args: <the same args, if any> \}.*\n.*\nReplay: no agent call completed/,
  );
});

test("the recovery hint follows the cause: a script fix, a larger budget or agent limit, or the time a usage limit lifts", () => {
  const inline = { runId: "run-4", name: "probe", inline: true, scriptPersisted: true, argumentsPresent: false };
  assert.deepEqual(formatRecoveryHint(inline, { scriptErrors: 2 }), [
    'Next: fix the script errors in .pi/.workflow-runs/run-4.script.js (or the sub-workflow script they name), then call workflow { scriptPath: ".pi/.workflow-runs/run-4.script.js", resumeFromRunId: "run-4" } to resume this run.',
  ]);

  assert.deepEqual(formatRecoveryHint({ ...inline, scriptPersisted: false }, { scriptErrors: 1 }), [
    'Next: the script was not persisted, so fix its script errors, then call workflow { script: <the fixed script>, resumeFromRunId: "run-4", resumeEditedWorkflow: true } to resume this run.',
  ]);

  assert.deepEqual(formatRecoveryHint({ ...inline, inline: false }, { refusedBudget: 3, refusedLimit: 1 }), [
    "Before resuming: the output budget refused 3 calls, and a resume spends it again on every call that does not replay; ask the user to raise it (a larger +N token in their message).",
    "Before resuming: the agent limit refused 1 call; pass a higher maxAgents (replayed calls do not count against it).",
    'Next: call workflow { name: "probe", resumeFromRunId: "run-4", maxAgents: <higher than this run\'s> } to resume this run.',
  ]);

  assert.deepEqual(formatRecoveryHint({ ...inline, inline: false }, {}, { nextEligibleAt: Date.UTC(2026, 11, 10, 17, 1, 8) }), [
    'Next: after 2026-12-10T17:01:08.000Z, when the provider usage limit lifts, call workflow { name: "probe", resumeFromRunId: "run-4" } to resume this run.',
  ]);
});
