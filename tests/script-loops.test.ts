import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, test } from "bun:test";
import type { LoopReport } from "./script-loop-runner.ts";
import { LOOP_SCENARIOS, STOP_SCENARIOS } from "./script-loop-scenarios.ts";

const root = join(import.meta.dirname, "..");
const reports = new Map<string, LoopReport>();
let stderr = "";

/** Build the runner for Node, inside node_modules so that it resolves pi's packages, and collect its reports. */
beforeAll(async () => {
  const cache = join(root, "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, "script-loops-"));
  try {
    const bundle = join(dir, "runner.mjs");
    const built = spawnSync(process.execPath, [
      "build", join(import.meta.dirname, "script-loop-runner.ts"), "--target=node", "--packages=external", `--outfile=${bundle}`,
    ], { cwd: root, encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr);
    await Promise.all(["stops", "0/4", "1/4", "2/4", "3/4"].map((share) => collect(bundle, share, dir)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 70_000);

/** Run one share of the scenarios. A loop that starves its event loop ignores every signal but the last one here. */
async function collect(bundle: string, share: string, agentDir: string): Promise<void> {
  const child = spawn("node", [bundle, share], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-2_000); });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 60_000);
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  clearTimeout(deadline);
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    const report: LoopReport = JSON.parse(line);
    reports.set(report.name, report);
  }
}

function reported(name: string): LoopReport {
  const report = reports.get(name);
  assert.ok(report, `no report: this scenario, or one before it, froze or ended the process\n${stderr}`);
  return report;
}

for (const [name, { expected }] of Object.entries(LOOP_SCENARIOS)) {
  test(`on Node, the engine ends a script by itself: ${name}`, () => {
    const report = reported(name);
    assert.deepEqual({ failure: report.failure, value: report.value }, { failure: expected.failure, value: expected.value });
    if (expected.line !== undefined) assert.equal(report.line, expected.line);
    const runaway = expected.failure === "WORKFLOW_RUNAWAY_LOOP" ? 1 : 0;
    assert.deepEqual({ lines: report.stopLines, warnings: report.runawayWarnings }, { lines: runaway, warnings: runaway });
    assert.deepEqual(report.unhandled, []);
  });
}

for (const [name, { expected }] of Object.entries(STOP_SCENARIOS)) {
  test(`on Node, a stop ends the run at once and leaves nothing to reject unhandled: ${name}`, () => {
    const report = reported(name);
    assert.equal(report.failure, expected.failure);
    assert.deepEqual(report.unhandled, []);
    assert.ok(report.ms < 1_000, `the stop took ${report.ms}ms`);
  });
}
