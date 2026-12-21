import assert from "node:assert/strict";
import { test } from "bun:test";
import type { AgentRowSnapshot, WorkflowProgressSnapshot } from "../.pi/extensions/pi-workflow-engine/src/progress-types.ts";
import {
  agentRowParts,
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
    "- parallel slot index 2 threw TypeError: x is undefined",
    "  at script line 12: return x.y;",
    "- pipeline item indexes 0, 1, 4 (+2 more) stage 1 threw plain failure at script line 30",
    "- child: parallel slot index 0 threw TypeError: inner",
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
    "- parallel slot index 0 threw a script error at script line 3",
    "- child: pipeline item index 1 stage 2 threw a script error at child script line 7",
  ]);
  assert.doesNotMatch(lines.join("\n"), /SECRET/);

  // A delivery built from the record quotes the run's own lines from its sealed script, never a child's.
  const quoted = formatRunHealth(failed, diagnostics, {
    audience: "record",
    quote: (location, script = "script") => `at ${script} line ${location.line}: const sealed = true;`,
  });
  assert.deepEqual(quoted.slice(2), [
    "- parallel slot index 0 threw a script error",
    "  at script line 3: const sealed = true;",
    "- child: pipeline item index 1 stage 2 threw a script error at child script line 7",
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

  // The result's Run line already names the run, so its log line is left out.
  const clean = snapshot({ Find: [row("a")] }, ["run id: x", "checked 4 files"]);
  assert.deepEqual(formatRunHealth(clean, undefined, { audience: "transcript", runFailed: true }), [
    "Health: 1/1 agents ok",
    "Recent log (last 1):",
    "  checked 4 files",
  ]);
});

test("a recent log leaves out the lines the result already shows, and keeps the script's own and unlisted failures", () => {
  const failures = Array.from({ length: 6 }, (_, index) => row(`find:${index}`, { status: "failed", errorCode: "WORKFLOW_PROVIDER_ERROR", error: `503 #${index}` }));
  const failed = snapshot({ Find: failures }, [
    "run id: r1 (resuming from r0)",
    "authoring warning default_tools (find:#): pass tools",
    ...failures.map((failure, index) => `${failure.label} failed: 503 #${index}`),
    "pipeline item index 2 stage 2 threw TypeError: found.issues is undefined at script line 8",
    "child: parallel slot index 0 threw TypeError: inner",
    "checked 4 files",
  ]);
  const diagnostics: RunHealthDiagnostics = {
    counts: { scriptErrors: 2, nullSlots: 2 },
    warnings: {},
    authoring: { default_tools: 1 },
    scriptErrors: [
      { kind: "pipeline", indexes: [2], count: 1, stage: 2, name: "TypeError", message: "found.issues is undefined", line: 8 },
      { kind: "parallel", indexes: [0], count: 1, workflow: "child", name: "TypeError", message: "inner" },
    ],
  };
  const lines = formatRunHealth(failed, diagnostics, { audience: "transcript" });

  assert.deepEqual(lines.slice(lines.indexOf("Recent log (last 2):")), [
    "Recent log (last 2):",
    // The sixth failure is folded into "… 1 more failed", so its log line is the only place its message shows.
    "  find:5 failed: 503 #5",
    "  checked 4 files",
  ]);

  // A fan-out rejected for its arguments ran no slot; its log line reads differently and is left out all the same.
  const misuse = formatRunHealth(
    snapshot({ Find: [row("a")] }, ["parallel call rejected: TypeError: not an array", "child: pipeline call rejected: TypeError: no stage", "checked 4 files"]),
    {
      counts: { scriptErrors: 2 },
      warnings: {},
      authoring: {},
      scriptErrors: [
        { kind: "parallel", indexes: [], count: 1, name: "TypeError", message: "not an array" },
        { kind: "pipeline", indexes: [], count: 1, workflow: "child", name: "TypeError", message: "no stage" },
      ],
    },
    { audience: "transcript" },
  );
  assert.deepEqual(misuse.slice(misuse.indexOf("Recent log (last 1):")), ["Recent log (last 1):", "  checked 4 files"]);

  // Without an authoring warning in the block, a log line that only looks like one stays.
  const noAuthoring = formatRunHealth(failed, { ...diagnostics, authoring: {} }, { audience: "transcript" });
  assert.ok(noAuthoring.includes("  authoring warning default_tools (find:#): pass tools"), noAuthoring.join("\n"));
});

test("calls counted without a row are part of the failed and total agent counts", () => {
  const failed = snapshot({ Find: [row("a"), row("list", { status: "failed", errorCode: "script", error: "bad schema" })] });
  const [line] = formatRunHealth(failed, { counts: { unlistedFailures: 9_900 }, warnings: {}, authoring: {} }, { audience: "record" });
  assert.equal(line, "Health: 1/9902 agents ok · 9901 failed (script ×1, 9900 not listed)");
  assert.deepEqual(agentRowParts(failed, { unlistedFailures: 9_900 }), ["1/9902 agents", "9901 failed"]);
});

test("a live run's Health block reads queued and running agents as in progress and leaves the log to its digest", () => {
  const rows = [row("a"), row("b", { status: "running" }), row("c", { status: "queued" }), row("d", { status: "failed", errorCode: "WORKFLOW_PROVIDER_ERROR", error: "503" })];
  const live = snapshot({ Find: rows }, ["run id: live", "d failed: 503", "retrying the batch"]);
  assert.deepEqual(formatRunHealth(live, undefined, { audience: "transcript", live: true }), [
    "Health: 1/4 agents ok · 1 failed (WORKFLOW_PROVIDER_ERROR ×1) · 2 in progress",
    "- d [Find] WORKFLOW_PROVIDER_ERROR: 503",
  ]);
  assert.deepEqual(formatRunHealth(snapshot({}), undefined, { audience: "transcript", live: true }), ["Health: no agents yet"]);
  // A settled run's leftover rows are still unfinished work, with its log.
  assert.deepEqual(formatRunHealth(live, undefined, { audience: "transcript" }).slice(0, 1), [
    "Health: 1/4 agents ok · 1 failed (WORKFLOW_PROVIDER_ERROR ×1) · 2 unfinished",
  ]);
  // Its log leaves out the run id and the failure the block lists.
  const settledText = formatRunHealth(live, undefined, { audience: "transcript" }).join("\n");
  assert.match(settledText, /Recent log \(last 1\):\n {2}retrying the batch$/);
  assert.doesNotMatch(settledText, /run id:|d failed:/);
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
      "Pass the same args again: this run did not keep them, and a call whose prompt changes misses the journal.",
    ],
  );
  // A resume reuses the args a run sealed beside its record, so the call leaves them out.
  assert.deepEqual(
    formatRecoveryHint(
      { runId: "run-1", name: "probe", inline: true, scriptPersisted: true, argumentsPresent: true, argumentsSealed: true },
      { journaledCalls: 3, unjournaledCalls: 1 },
    ),
    [
      'Next: call workflow { scriptPath: ".pi/.workflow-runs/run-1.script.js", resumeFromRunId: "run-1" } to resume this run.',
      "Leave out args: the resume reuses the args this run kept.",
    ],
  );
  // A record written before calls were counted does not say what a resume replays, so the call still resumes.
  assert.deepEqual(formatRecoveryHint({ runId: "run-2", name: "code-review", inline: false, scriptPersisted: false, argumentsPresent: false }), [
    'Next: call workflow { name: "code-review", resumeFromRunId: "run-2" } to resume this run.',
  ]);
});

test("the recovery call names resumeFromRunId only when a resume would replay something", () => {
  // Nothing journaled: a resume would replay nothing, so the call runs the workflow again.
  assert.deepEqual(
    formatRecoveryHint({ runId: "run-3", name: "probe", inline: true, scriptPersisted: false }, { journaledCalls: 0, unjournaledCalls: 2 }),
    [
      "Next: the script was not persisted, so call workflow { script: <the same script>, args: <the same args, if any> } to run it again; a resume would replay nothing.",
      "Pass the same args again: this run did not keep them.",
    ],
  );
  // Only a resume reuses sealed args, so a call that runs the workflow again names them.
  assert.deepEqual(
    formatRecoveryHint({ runId: "run-3", name: "probe", inline: false, scriptPersisted: false, argumentsPresent: true, argumentsSealed: true }, { journaledCalls: 0 }),
    [
      'Next: call workflow { name: "probe", args: <the same args> } to run it again; a resume would replay nothing.',
      "Pass the same args again: a call without resumeFromRunId does not reuse them.",
    ],
  );
  const named = { runId: "run-5", name: "probe", inline: false, scriptPersisted: false, argumentsPresent: false };
  assert.deepEqual(formatRecoveryHint(named, { journaledCalls: 0, unjournaledCalls: 2, refusedBudget: 1, refusedLimit: 1 }), [
    "Before running it again: the output budget refused 1 call, and a rerun spends it again on every call; ask the user to raise it (a larger +N token in their message).",
    "Before running it again: the agent limit refused 1 call; pass a higher maxAgents.",
    'Next: call workflow { name: "probe", maxAgents: <higher than this run\'s> } to run it again; a resume would replay nothing.',
  ]);
  // Only unverified calls would replay, and only with resumeTrust, which the user must accept.
  assert.deepEqual(formatRecoveryHint(named, { journaledCalls: 0, unjournaledCalls: 4, unverifiedCalls: 4 }), [
    'Next: call workflow { name: "probe", resumeFromRunId: "run-5", resumeTrust: "unchanged-workspace" } to resume this run.',
    "Set resumeTrust only if the user accepts reusing results the engine cannot verify; without it, leave out resumeFromRunId too, since nothing else would replay.",
  ]);
  // One journaled call is enough to resume without trust, but trust is still named: calls built from the
  // unverified results rarely replay without it.
  assert.deepEqual(formatRecoveryHint(named, { journaledCalls: 1, unjournaledCalls: 3, unverifiedCalls: 3 }), [
    'Next: call workflow { name: "probe", resumeFromRunId: "run-5" } to resume this run.',
    'Add resumeTrust: "unchanged-workspace" only if the user accepts reusing results the engine cannot verify: without it, 3 unverified calls run live, and calls whose prompts embed their results usually miss the journal too.',
  ]);
});

test("declining resumeTrust keeps the args a run kept: only resumeTrust is left out", () => {
  const sealed = { runId: "run-6", name: "probe", inline: true, scriptPersisted: true, argumentsPresent: true, argumentsSealed: true };
  assert.deepEqual(formatRecoveryHint(sealed, { journaledCalls: 0, unjournaledCalls: 3, unverifiedCalls: 3 }), [
    'Next: call workflow { scriptPath: ".pi/.workflow-runs/run-6.script.js", resumeFromRunId: "run-6", resumeTrust: "unchanged-workspace" } to resume this run.',
    "Set resumeTrust only if the user accepts reusing results the engine cannot verify; without it, leave out only resumeTrust: nothing replays, but the call still reuses the args this run kept.",
    "Leave out args: the resume reuses the args this run kept.",
  ]);
  // Args the run did not keep are named in the call either way, so dropping resumeFromRunId loses nothing.
  const unsealed = { ...sealed, argumentsSealed: false };
  assert.deepEqual(formatRecoveryHint(unsealed, { journaledCalls: 0, unjournaledCalls: 3, unverifiedCalls: 3 }).slice(1), [
    "Set resumeTrust only if the user accepts reusing results the engine cannot verify; without it, leave out resumeFromRunId too, since nothing else would replay.",
    "Pass the same args again: this run did not keep them, and a call whose prompt changes misses the journal.",
  ]);
});

test("every run that completed an agent call reports what a resume would replay", () => {
  const ran = snapshot({ Find: [row("find:1"), row("find:2"), row("synth")] });
  const health = (counts: RunHealthDiagnostics["counts"], extra: Partial<RunHealthDiagnostics> = {}) =>
    ({ counts, warnings: {}, ...extra }) satisfies RunHealthDiagnostics;

  assert.deepEqual(formatRunHealth(ran, health({ journaledCalls: 2, unjournaledCalls: 1 }), { audience: "transcript" }), [
    "Health: 3/3 agents ok",
    "Replayable: 2 of 3 completed agent calls journaled",
  ]);
  assert.deepEqual(formatRunHealth(ran, health({ journaledCalls: 1, unjournaledCalls: 2, unverifiedCalls: 2 }), { audience: "record" }), [
    "Health: 3/3 agents ok",
    "Replayable: 1 of 3 completed agent calls journaled (2 more with resumeTrust)",
  ]);

  // Nothing journaled: the transcript names the calls that had no resume policy, and the fix.
  const nothing = health(
    { journaledCalls: 0, unjournaledCalls: 3, unverifiedCalls: 3 },
    { unpolicied: { calls: 3, labels: ["find:#", "synth"], more: false } },
  );
  assert.deepEqual(formatRunHealth(ran, nothing, { audience: "transcript" }), [
    "Health: 3/3 agents ok",
    "Replayable: 0 of 3 completed agent calls journaled (3 more with resumeTrust)",
    "- no resume policy on 3 calls (find:#, synth): give synthesis, judge and gap-analysis agents tools: [] so they replay automatically, and advisory agents whose inputs are Git-visible resume: \"read-only\"",
  ]);
  // Labels may quote a prompt, so the record audience never names them.
  assert.deepEqual(formatRunHealth(ran, nothing, { audience: "record" }), [
    "Health: 3/3 agents ok",
    "Replayable: 0 of 3 completed agent calls journaled (3 more with resumeTrust)",
  ]);
  const many = { ...nothing, unpolicied: { calls: 9, labels: ["a", "b", "c", "d", "e"], more: true } };
  assert.match(formatRunHealth(ran, many, { audience: "transcript" })[2] ?? "", /^- no resume policy on 9 calls \(a, b, c, d, e, …\): /);
  // With a journaled call a resume saves work, so no fix is named.
  assert.equal(formatRunHealth(ran, { ...nothing, counts: { journaledCalls: 1, unjournaledCalls: 2 } }, { audience: "transcript" }).length, 2);
  // A run that completed no call has nothing to replay and no line.
  assert.deepEqual(formatRunHealth(snapshot({}), health({ journaledCalls: 0, unjournaledCalls: 0 }), { audience: "transcript" }), ["Health: no agents ran"]);

  // Without an end-of-run workspace fingerprint no resume can trust them, so they are not offered, and the
  // transcript says why the fingerprint could not be taken.
  const untrustable = health(
    { journaledCalls: 1, unjournaledCalls: 2, unverifiedCalls: 0, untrustableCalls: 2 },
    { untrustableReason: "repository replay does not support tracked symbolic links: CLAUDE.md" },
  );
  assert.deepEqual(formatRunHealth(ran, untrustable, { audience: "transcript" }), [
    "Health: 3/3 agents ok",
    "Replayable: 1 of 3 completed agent calls journaled",
    "- resumeTrust cannot replay 2 unverified calls: the workspace could not be fingerprinted when the run ended (repository replay does not support tracked symbolic links: CLAUDE.md)",
  ]);
  assert.deepEqual(formatRunHealth(ran, untrustable, { audience: "record" }).slice(1), [
    "Replayable: 1 of 3 completed agent calls journaled",
    "- resumeTrust cannot replay 2 unverified calls: the workspace could not be fingerprinted when the run ended",
  ]);
});

test("a resumed run says how its calls used the resumed journal, with reason text for the transcript only", () => {
  const ran = snapshot({ Find: [row("find:1"), row("find:2"), row("find:3"), row("verify"), row("synth")] });
  const diagnostics: RunHealthDiagnostics = {
    counts: { journaledCalls: 5, unjournaledCalls: 0 },
    warnings: {},
    resume: { replayed: 2, "live-no-entry": 1, ambiguous: 1, "invalidated:unsupported-repository": 1 },
    resumeExamples: {
      ambiguous: "find:3: multiple cached entries match this agent call",
      "invalidated:unsupported-repository": "verify: repository replay does not support tracked symbolic links: docs/private.md",
    },
  };
  assert.deepEqual(formatRunHealth(ran, diagnostics, { audience: "transcript" }), [
    "Health: 5/5 agents ok",
    "Replayable: 5 of 5 completed agent calls journaled",
    "Resume: 2 of 5 agent calls replayed; 3 ran live (live-no-entry ×1, ambiguous ×1, invalidated:unsupported-repository ×1)",
    "- live-no-entry ×1: no journaled call had the same prompt and options: a prompt built from an upstream call that ran live usually changes, or the resumed run never completed it",
    "- ambiguous ×1 (find:3: multiple cached entries match this agent call): several journaled calls match it; give repeated identical calls distinct cacheKey values",
    "- invalidated:unsupported-repository ×1 (verify: repository replay does not support tracked symbolic links: docs/private.md)",
  ]);
  const record = formatRunHealth(ran, diagnostics, { audience: "record" });
  assert.deepEqual(record.slice(2), [
    "Resume: 2 of 5 agent calls replayed; 3 ran live (live-no-entry ×1, ambiguous ×1, invalidated:unsupported-repository ×1)",
    "- live-no-entry ×1: no journaled call had the same prompt and options: a prompt built from an upstream call that ran live usually changes, or the resumed run never completed it",
    "- ambiguous ×1: several journaled calls match it; give repeated identical calls distinct cacheKey values",
  ]);
  assert.doesNotMatch(record.join("\n"), /docs\/private|find:3/);
  assert.deepEqual(formatRunHealth(ran, { ...diagnostics, resume: { replayed: 5 } }, { audience: "record" })[2], "Resume: 5 of 5 agent calls replayed");

  // A run that asked for resumeTrust skips unverified calls only when it was not applied; telling it to set
  // resumeTrust again would only repeat the call.
  const skipped: RunHealthDiagnostics = { counts: {}, warnings: {}, resume: { "unverified-skipped": 3 } };
  assert.match(formatRunHealth(ran, skipped, { audience: "record" })[2] ?? "", /^- unverified-skipped ×3: .*resumeTrust: "unchanged-workspace" replays them/);
  assert.deepEqual(formatRunHealth(ran, { ...skipped, resumeTrust: "workspace-changed" }, { audience: "record" }).slice(2), [
    "- unverified-skipped ×3: resumeTrust was requested but not applied; the Resume trust line says why",
    "Resume trust not applied: the workspace changed since the resumed run ended, so its unverified calls run live.",
  ]);
});

test("the recovery hint follows the cause: a script fix, a larger budget or agent limit, or the time a usage limit lifts", () => {
  const inline = { runId: "run-4", name: "probe", inline: true, scriptPersisted: true, argumentsPresent: false };
  assert.deepEqual(formatRecoveryHint(inline, { scriptErrors: 2 }), [
    'Next: fix the script errors in .pi/.workflow-runs/run-4.script.js (or the sub-workflow script they name), then call workflow { scriptPath: ".pi/.workflow-runs/run-4.script.js", resumeFromRunId: "run-4" } to resume this run.',
  ]);

  assert.deepEqual(formatRecoveryHint({ ...inline, scriptPersisted: false }, { scriptErrors: 1 }), [
    'Next: the script was not persisted, so fix its script errors, then call workflow { script: <the fixed script>, resumeFromRunId: "run-4" } to resume this run; without resumeEditedWorkflow: true an edited script\'s calls all run live, so add it only if the user accepts reusing unchanged calls after the edit.',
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

test("a sub-workflow allotment's refusals and agents the budget stopped are named apart, and their recovery says what to change", () => {
  const run = snapshot({
    Find: [
      row("a"),
      row("b", { status: "failed", errorCode: "WORKFLOW_AGENT_LIMIT_EXCEEDED" }),
      row("c", { status: "failed", errorCode: "WORKFLOW_BUDGET_EXCEEDED" }),
    ],
  });
  // Two run-budget refusals came before their calls were queued, so they have no row.
  const diagnostics: RunHealthDiagnostics = {
    counts: { refusedBudget: 2, refusedLimit: 0, refusedUsageLimit: 0, refusedAllotment: 1, stoppedAtBudget: 1 },
    warnings: {},
  };
  assert.deepEqual(formatRunHealth(run, diagnostics, { audience: "record" }), [
    "Health: 1/3 agents ok · 1 stopped at budget · 3 refused (2 budget, 1 allotment)",
  ]);
  assert.equal(isRunHealthDegraded(snapshot({ Find: [row("a")] }), { counts: { refusedAllotment: 1 }, warnings: {} }), true);

  const inline = { runId: "run-6", name: "probe", inline: true, scriptPersisted: true, argumentsPresent: false };
  assert.deepEqual(formatRecoveryHint(inline, { refusedAllotment: 1, stoppedAtBudget: 1 }), [
    "Before resuming: sub-workflow allotments refused 1 call; raise the budget or maxAgents the script passes to api.workflow(ref, args, { budget, maxAgents }), since the run's own budget and maxAgents did not refuse them.",
    "Before resuming: the output budget stopped 1 running agent, and a resume spends it again on every call that does not replay; ask the user to raise it (a larger +N token in their message).",
    'Next: make the edits above in .pi/.workflow-runs/run-6.script.js, then call workflow { scriptPath: ".pi/.workflow-runs/run-6.script.js", resumeFromRunId: "run-6" } to resume this run.',
  ]);
});

test("calls a script left running are a script bug, so the recovery asks for the missing awaits before it reruns", () => {
  const inline = { runId: "run-7", name: "probe", inline: true, scriptPersisted: false, argumentsPresent: false };
  assert.deepEqual(formatRecoveryHint(inline, {}, undefined, { orphaned_call: 3 }), [
    "Before resuming: 3 agent calls were still running when the script returned, so they stopped without a result; await every call in the script (api.parallel or api.pipeline, not forEach(async ...)).",
    'Next: the script was not persisted, so make the edits above, then call workflow { script: <the edited script>, resumeFromRunId: "run-7" } to resume this run; without resumeEditedWorkflow: true an edited script\'s calls all run live, so add it only if the user accepts reusing unchanged calls after the edit.',
  ]);
  assert.deepEqual(formatRecoveryHint({ ...inline, scriptPersisted: true }, { scriptErrors: 1 }, undefined, { orphaned_call: 1 }), [
    "Before resuming: 1 agent call was still running when the script returned, so it stopped without a result; await every call in the script (api.parallel or api.pipeline, not forEach(async ...)).",
    'Next: fix the script errors in .pi/.workflow-runs/run-7.script.js (or the sub-workflow script they name) and make the edits above, then call workflow { scriptPath: ".pi/.workflow-runs/run-7.script.js", resumeFromRunId: "run-7" } to resume this run.',
  ]);
});

test("a runaway loop asks for a round cap in the script, not a higher limit for the refusals it made", () => {
  const inline = { runId: "run-8", name: "probe", inline: true, scriptPersisted: true, argumentsPresent: false };
  const next = 'Next: make the edits above in .pi/.workflow-runs/run-8.script.js, then call workflow { scriptPath: ".pi/.workflow-runs/run-8.script.js", resumeFromRunId: "run-8" } to resume this run.';
  const loop = "Before resuming: the script looped on calls that started no agent, so the engine stopped it as a runaway loop; give every loop a round cap that does not depend on agent results, and";
  for (const refused of [{ refusedLimit: 10_000, refusedBudget: 3 }, { refusedAllotment: 10_000 }]) {
    assert.deepEqual(formatRecoveryHint(inline, refused, undefined, { runaway_loop: 1 }), [
      `${loop} end it when api.agents.remaining() or api.budget.remaining() runs out.`,
      next,
    ]);
  }
  // Nothing refused them, so no limit running out ends the loop.
  assert.deepEqual(formatRecoveryHint(inline, {}, undefined, { runaway_loop: 1 }), [
    `${loop} fix the call it repeats (a failed agent's or script error's message says what is wrong) or end the loop when its work list is empty.`,
    next,
  ]);
});

test("a run whose script reserved part of its budget says how much, in the transcript and the record", () => {
  const clean = snapshot({ Find: [row("a")] });
  const reserved: RunHealthDiagnostics = { counts: {}, warnings: {}, budget: { total: 100_000, reserved: 20_000 } };

  for (const audience of ["transcript", "record"] as const) {
    assert.deepEqual(formatRunHealth(clean, reserved, { audience }), [
      "Health: 1/1 agents ok",
      "Budget: 20k of 100k output tokens reserved for reserve: true agents",
    ]);
  }
  assert.equal(isRunHealthDegraded(clean, reserved), false, "a reservation is not a problem");
});

test("a usage window that stopped a synchronous run names its provider and reset, and its stopped calls count as refused", () => {
  const stopped = snapshot({
    Find: [
      row("a"),
      row("b", { status: "failed", errorCode: "WORKFLOW_PROVIDER_USAGE_LIMIT" }),
      row("c", { status: "failed", errorCode: "WORKFLOW_PROVIDER_USAGE_LIMIT" }),
    ],
  });
  const resetAt = Date.UTC(2026, 11, 10, 15);
  // One more refused call never got a row.
  const diagnostics: RunHealthDiagnostics = { counts: { refusedUsageLimit: 3 }, warnings: {}, usageLimit: { provider: "anthropic", resetAt } };

  assert.deepEqual(formatRunHealth(stopped, diagnostics, { audience: "record" }), [
    "Health: 1/3 agents ok · 3 refused (usage limit)",
    "Provider usage limit: anthropic reached a usage window, so the run started no new agents after it (resets 2026-12-10T15:00:00.000Z)",
  ]);
  assert.equal(isRunHealthDegraded(stopped, diagnostics), true);
  assert.deepEqual(
    formatRunHealth(stopped, { counts: { refusedUsageLimit: 2, refusedBudget: 1 }, warnings: {}, usageLimit: {} }, { audience: "record" }),
    [
      "Health: 1/3 agents ok · 3 refused (1 budget, 2 usage limit)",
      "Provider usage limit: a provider reached a usage window, so the run started no new agents after it (reset time unknown)",
    ],
  );

  // The resume call waits for the reset; with no reset known, the hint says to wait for it.
  const named = { runId: "run-5", name: "probe", inline: false, scriptPersisted: false, argumentsPresent: false };
  assert.deepEqual(formatRecoveryHint(named, { refusedUsageLimit: 3 }, { nextEligibleAt: resetAt }), [
    'Next: after 2026-12-10T15:00:00.000Z, when the provider usage limit lifts, call workflow { name: "probe", resumeFromRunId: "run-5" } to resume this run.',
  ]);
  assert.deepEqual(formatRecoveryHint(named, { refusedUsageLimit: 3 }), [
    "Before resuming: a provider usage limit stopped 3 calls and its reset time is unknown; wait until it lifts.",
    'Next: call workflow { name: "probe", resumeFromRunId: "run-5" } to resume this run.',
  ]);
});

test("provider cooldowns the run met are one line, and are not by themselves a problem", () => {
  const clean = snapshot({ Find: [row("a"), row("b")] });
  const cooled: RunHealthDiagnostics = {
    counts: {},
    warnings: {},
    providerCooldowns: [
      { provider: "anthropic", throttles: 2, waitMs: 45_000 },
      { provider: "openai", throttles: 0, waitMs: 12_000 },
    ],
  };

  assert.deepEqual(formatRunHealth(clean, cooled, { audience: "record" }), [
    "Health: 2/2 agents ok",
    "Provider cooldown: anthropic throttled 2×, new agents waited 45s; openai new agents waited 12s",
  ]);
  assert.equal(isRunHealthDegraded(clean, cooled), false);
});
