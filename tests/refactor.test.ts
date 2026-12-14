import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { Value } from "typebox/value";
import { WorkflowAgentLimiter } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import { Semaphore } from "../.pi/extensions/pi-workflow-engine/src/concurrency.ts";
import { runWorkflowWithContext } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { hostWorkflowModelProfiles } from "../.pi/extensions/pi-workflow-engine/src/model-profiles.ts";
import { parseWorkflowInvocation } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import { captureCleanupDiff } from "../.pi/extensions/pi-workflow-engine/src/review/cleanup-diff.ts";
import * as refactor from "../.pi/extensions/pi-workflow-engine/workflows/refactor.ts";
import { createAgentRunnerSession, createRunContext, executeTestFinalAnswer, testModel } from "./agent-runner-fixtures.ts";
import { createGitRepo, gitCommit, runGit } from "./resume-fixtures.ts";

function testInRepo(name: string, run: (cwd: string) => Promise<void>) {
  test(name, async () => {
    const cwd = await createGitRepo();
    try {
      runGit(cwd, ["branch", "-M", "main"]);
      await run(cwd);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

const finding = { file: "tracked.txt", line: 1, summary: "Use the shared formatter", cost: "Duplicates formatting logic" };
const angles = ["reuse", "simplification", "efficiency", "altitude"];

async function runRefactor(
  cwd: string,
  respond: (prompt: string, tools: string[]) => Promise<string | typeof finding[]>,
  input = "",
) {
  const { args, options } = parseWorkflowInvocation(`refactor ${input}`);
  const host = testModel("test", "host");
  const model = testModel("test", "cleanup");
  const rc = createRunContext({
    cwd, hostModel: host, semaphore: new Semaphore(4), agentLimiter: new WorkflowAgentLimiter(options.maxAgents ?? 5),
    modelProfiles: { ...hostWorkflowModelProfiles(host), big: { name: "big", model, thinkingLevel: "high", source: "host" } },
    createSession: async (session) => {
      assert.equal(session.model, model);
      assert.equal(session.thinkingLevel, "high");
      const tools = [...(session.tools ?? [])];
      let answer: string | undefined;
      return { session: createAgentRunnerSession({
        model,
        getActiveToolNames: () => tools,
        getLastAssistantText: () => answer,
        async prompt(prompt) {
          const result = await respond(prompt, tools);
          if (typeof result === "string") {
            answer = result;
          } else {
            const schema = session.customTools?.find((tool) => tool.name === "final_answer")?.parameters;
            assert.ok(schema);
            assert.ok(Value.Check(schema, { findings: result }));
            assert.ok(!Value.Check(schema, { findings: [{ ...finding, cost: undefined }] }));
            await executeTestFinalAnswer(session, { findings: result });
          }
        },
      }) };
    },
  });
  return runWorkflowWithContext(rc, { phase() {}, event() {}, log() {} },
    { ...refactor, source: { kind: "fingerprint", fingerprint: "refactor-test" } }, args,
    { abortController: new AbortController(), submissionLimit: 4 });
}

testInRepo("four independent reviewers see the same scoped diff before one editor applies the findings", async (cwd) => {
  runGit(cwd, ["switch", "-c", "feature"]);
  await writeFile(join(cwd, "tracked.txt"), "committed duplicate\n");
  gitCommit(cwd, "add duplicate", ["-a"]);
  await writeFile(join(cwd, "tracked.txt"), "uncommitted duplicate\n");
  await writeFile(join(cwd, ".gitignore"), "outside the target\n");

  const reviews: string[] = [];
  const ready = Promise.withResolvers<void>();
  let completed = 0;
  const result = await runRefactor(cwd, async (prompt, tools) => {
    assert.match(prompt, /\+committed duplicate/);
    assert.match(prompt, /\+uncommitted duplicate/);
    assert.doesNotMatch(prompt, /outside the target/);
    if (tools.includes("edit")) {
      assert.equal(completed, 4);
      assert.match(prompt, /Duplicates formatting logic/);
      assert.match(prompt, /Merge findings/);
      await writeFile(join(cwd, "tracked.txt"), "shared formatter\n");
      return "Reused the shared formatter.";
    }
    assert.ok(!tools.includes("bash") && !tools.includes("write"));
    const angle = angles.filter((label) => prompt.includes(`Review only for ${label}.`));
    assert.equal(angle.length, 1);
    reviews.push(angle[0]!);
    if (reviews.length === 4) ready.resolve();
    await ready.promise;
    completed++;
    return angle[0] === "reuse" ? [finding] : [];
  }, "tracked.txt");
  assert.equal(result, "Reused the shared formatter.");
  assert.deepEqual(reviews.sort(), [...angles].sort());
  assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "shared formatter\n");
  assert.equal(await readFile(join(cwd, ".gitignore"), "utf8"), "outside the target\n");
});

testInRepo("review-only reports findings without an editor, including under a one-agent limit", async (cwd) => {
  await writeFile(join(cwd, "tracked.txt"), "pending cleanup\n");
  await writeFile(join(cwd, ".gitignore"), "outside the target\n");
  const before = runGit(cwd, ["diff", "HEAD"]);
  for (const [args, expected] of [
    ["--review-only tracked.txt", 4],
    ["tracked.txt --review-only --max-agents=4", 4],
    ["--max-agents=1 --review-only tracked.txt", 1],
  ] as const) {
    const prompts: string[] = [];
    const result = await runRefactor(cwd, async (prompt, tools) => {
      prompts.push(prompt);
      assert.deepEqual(tools.sort(), ["final_answer", "find", "grep", "ls", "read"]);
      assert.match(prompt, /pending cleanup/);
      assert.doesNotMatch(prompt, /outside the target|apply each remaining cleanup/);
      return [finding];
    }, args);
    assert.equal(prompts.length, expected);
    for (const label of angles) assert.ok(prompts.some((prompt) => prompt.includes(label)));
    assert.ok(typeof result === "string");
    assert.match(result, /tracked\.txt:1.*Use the shared formatter.*Duplicates formatting logic/);
    assert.equal(result.match(/tracked\.txt:1/g)?.length, 1);
    assert.equal(result.includes("Single-pass"), expected === 1);
    assert.equal(runGit(cwd, ["diff", "HEAD"]), before);
  }
});

testInRepo("a misspelled read-only flag or an obsolete option never falls through to edits", async (cwd) => {
  await writeFile(join(cwd, "tracked.txt"), "pending cleanup\n");
  for (const flag of ["--review-onyl", "--challenge", "--simplify"]) {
    await assert.rejects(runRefactor(cwd, async () => assert.fail("unexpected session"), flag), /Unknown option/i);
  }
});

testInRepo("empty diffs require no sessions and clean reviews need no editor", async (cwd) => {
  assert.equal(await runRefactor(cwd, async () => assert.fail("unexpected session")), "No changes to simplify.");
  await writeFile(join(cwd, "tracked.txt"), "staged\n");
  runGit(cwd, ["add", "tracked.txt"]);
  let calls = 0;
  const result = await runRefactor(cwd, async (prompt, tools) => {
    assert.match(prompt, /\+staged/);
    assert.ok(!tools.includes("edit"));
    calls++;
    return [];
  });
  assert.equal(calls, 4);
  assert.match(String(result), /no cleanup opportunities/i);
});

testInRepo("a failed review or a changed working tree stops cleanup before editing", async (cwd) => {
  await writeFile(join(cwd, "tracked.txt"), "duplicate\n");
  let edits = 0;
  for (const failure of ["review", "drift"]) {
    await assert.rejects(runRefactor(cwd, async (prompt, tools) => {
      if (tools.includes("edit")) edits++;
      if (prompt.includes("Review only for altitude.")) {
        if (failure === "review") throw new Error("review failed");
        await writeFile(join(cwd, "tracked.txt"), "concurrent edit\n");
      }
      return [finding];
    }), failure === "review" ? /incomplete.*altitude/ : /working tree changed/);
  }
  assert.equal(edits, 0);
});

testInRepo("an agent limit that cannot fit the full review produces one disclosed pass covering every angle", async (cwd) => {
  await writeFile(join(cwd, "tracked.txt"), "duplicate\n");
  const result = await runRefactor(cwd, async (prompt, tools) => {
    assert.ok(tools.includes("edit"));
    for (const label of angles) assert.ok(prompt.includes(label));
    return "Skipped a behaviour change.";
  }, "--max-agents=1");
  assert.match(String(result), /Single-pass cleanup.*\nSkipped a behaviour change/);
});

testInRepo("the upstream takes precedence over main and a named base overrides the upstream", async (cwd) => {
  runGit(cwd, ["switch", "-c", "base"]);
  await writeFile(join(cwd, "tracked.txt"), "base only\n");
  gitCommit(cwd, "base change", ["-a"]);
  runGit(cwd, ["switch", "--track", "-c", "feature", "base"]);
  const context = { cwd, signal: undefined };
  assert.equal((await captureCleanupDiff(context, "")).text, "");
  assert.match((await captureCleanupDiff(context, "main")).text, /\+base only/);
  await assert.rejects(captureCleanupDiff(context, "--output=unsafe"), /Unknown refactor target/);
});

testInRepo("without main or an upstream, the diff includes only the last commit and local changes", async (cwd) => {
  runGit(cwd, ["branch", "-m", "trunk"]);
  await writeFile(join(cwd, "earlier.txt"), "earlier\n");
  runGit(cwd, ["add", "earlier.txt"]);
  gitCommit(cwd, "earlier change");
  await writeFile(join(cwd, "tracked.txt"), "last commit\n");
  gitCommit(cwd, "latest change", ["-a"]);
  await writeFile(join(cwd, "tracked.txt"), "local change\n");
  const { text } = await captureCleanupDiff({ cwd, signal: undefined }, "");
  assert.doesNotMatch(text, /earlier.txt/);
  assert.match(text, /\+last commit/);
  assert.match(text, /\+local change/);
});
