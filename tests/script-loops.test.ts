import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, test } from "bun:test";
import type { LoopReport } from "./script-loop-runner.ts";
import { LOOP_SCENARIOS, REJECTION_SCENARIOS, STOP_SCENARIOS, type LoopScenario } from "./script-loop-scenarios.ts";

const root = join(import.meta.dirname, "..");
const reports = new Map<string, LoopReport>();
let stderr = "";
let foreign: readonly RunnerExit[] = [];

interface RunnerExit {
  readonly code: number | null;
  readonly stderr: string;
}

/** Build the runner for Node, inside node_modules so that it resolves pi's packages, and collect its reports. */
beforeAll(async () => {
  const version = spawnSync("node", ["--version"], { encoding: "utf8" }).stdout?.trim() ?? "";
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
  assert.ok(major > 22 || (major === 22 && minor >= 19), `pi needs Node 22.19 or later; \`node\` is ${version || "missing"}`);
  const cache = join(root, "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, "script-loops-"));
  // The runs' own directories: outside this repository's work tree, and removed even when a runner is killed.
  const temp = mkdtempSync(join(tmpdir(), "pi-workflow-loops-"));
  try {
    const bundle = join(dir, "runner.mjs");
    const built = spawnSync(process.execPath, [
      "build", join(import.meta.dirname, "script-loop-runner.ts"), "--target=node", "--packages=external", `--outfile=${bundle}`,
    ], { cwd: root, encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr);
    const exits = await Promise.all(["foreign", "foreign-agent", "foreign-warn", "stops", "0/4", "1/4", "2/4", "3/4"].map((mode) => collect(bundle, mode, temp)));
    foreign = exits.slice(0, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(temp, { recursive: true, force: true });
  }
}, 130_000);

/** Run one share of the scenarios. A loop that starves its event loop ignores every signal but the last one here. */
async function collect(bundle: string, mode: string, temp: string): Promise<RunnerExit> {
  const env = { ...process.env, TMPDIR: temp, PI_CODING_AGENT_DIR: join(temp, "agent") };
  const args = mode === "foreign-warn" ? ["--unhandled-rejections=warn", bundle, "foreign"] : [bundle, mode];
  const child = spawn("node", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], env });
  let stdout = "";
  let errors = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { errors = (errors + String(chunk)).slice(-2_000); });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 120_000);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  clearTimeout(deadline);
  if (!mode.startsWith("foreign")) {
    if (code !== 0) stderr += `[${mode}] exit ${code}\n${errors}\n`;
    for (const line of stdout.split("\n")) {
      if (!line.startsWith("{")) continue;
      const report: LoopReport = JSON.parse(line);
      reports.set(report.name, report);
    }
  }
  return { code, stderr: errors };
}

function checked(name: string, { expected }: LoopScenario): LoopReport {
  const report = reports.get(name);
  assert.ok(report, `no report: this scenario, or one before it, froze or ended the process\n${stderr}`);
  assert.deepEqual({ failure: report.failure, value: report.value }, { failure: expected.failure, value: expected.value });
  if (expected.line !== undefined) assert.equal(report.line, expected.line);
  if (expected.log !== undefined) assert.ok(report.logs.some((line) => line.startsWith(expected.log ?? "")), report.logs.join("\n"));
  if (expected.sites !== undefined) assert.deepEqual(report.sites, expected.sites);
  if (expected.scriptErrors !== undefined) assert.equal(report.scriptErrors, expected.scriptErrors);
  assert.deepEqual(report.raised, []);
  return report;
}

for (const [name, scenario] of Object.entries(LOOP_SCENARIOS)) {
  test(`on Node, the engine ends a script by itself: ${name}`, () => {
    const report = checked(name, scenario);
    const runaway = scenario.expected.failure === "WORKFLOW_RUNAWAY_LOOP" ? 1 : 0;
    assert.deepEqual({ lines: report.stopLines, warnings: report.runawayWarnings }, { lines: runaway, warnings: runaway });
  });
}

for (const [name, scenario] of Object.entries(REJECTION_SCENARIOS)) {
  test(`on Node, an error a script does not catch stays the run's own, located where it can be: ${name}`, () => {
    checked(name, scenario);
  });
}

for (const [name, scenario] of Object.entries(STOP_SCENARIOS)) {
  test(`on Node, a stop ends the run at once and cannot end the process: ${name}`, () => {
    const report = checked(name, scenario);
    assert.ok(report.ms < 1_000, `the stop took ${report.ms}ms`);
    assert.equal(report.recordRewritten, false);
  });
}

for (const [index, source] of ["the host", "an agent a script started"].entries()) {
  test(`on Node, a rejection that is no script's still ends the process: from ${source}`, () => {
    assert.equal(foreign[index]?.code, 1);
    assert.match(foreign[index]?.stderr ?? "", /not a script's/);
  });
}

test("on Node started to only warn about unhandled rejections, a rejection that is no script's still only warns", () => {
  assert.equal(foreign[2]?.code, 0, foreign[2]?.stderr);
  assert.match(foreign[2]?.stderr ?? "", /UnhandledPromiseRejectionWarning/);
});
