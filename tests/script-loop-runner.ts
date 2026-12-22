/** Runs every scenario of `script-loop-scenarios.ts` and prints one JSON report per line; see `script-loops.test.ts`. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CreateAgentSession } from "../.pi/extensions/pi-workflow-engine/src/agent-runner.ts";
import { runWorkflow } from "../.pi/extensions/pi-workflow-engine/src/engine.ts";
import { compileInlineWorkflow } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { hostWorkflowModelProfiles } from "../.pi/extensions/pi-workflow-engine/src/model-profiles.ts";
import { describeScriptErrorSite, type RunDiagnosticsSnapshot } from "../.pi/extensions/pi-workflow-engine/src/run-diagnostics.ts";
import { workflowRunRecordPath } from "../.pi/extensions/pi-workflow-engine/src/workflow-run-store.ts";
import { assistantTextMessage, createAgentRunnerSession, createRegistry, createTextSession } from "./agent-runner-fixtures.ts";
import { LOOP_SCENARIOS, REJECTION_SCENARIOS, STOP_SCENARIOS, type LoopScenario } from "./script-loop-scenarios.ts";

export interface LoopReport {
  readonly name: string;
  readonly failure?: string;
  readonly line?: number;
  readonly value?: unknown;
  /** How long the run took, and a stop from when it was asked for. */
  readonly ms: number;
  /** How often each "Stopped the workflow" line was logged, and the warning counted. */
  readonly stopLines: number;
  readonly runawayWarnings: number;
  /** The run's log as it stood when the run ended. */
  readonly logs: readonly string[];
  readonly sites: readonly string[];
  readonly scriptErrors: number;
  /** Whether something changed the run's record after the run ended. */
  readonly recordRewritten?: boolean;
  /** What the scenario raised that would have ended pi, whose process has no more to catch it than this one. */
  readonly raised: readonly string[];
}

const SESSIONS: Readonly<Record<NonNullable<LoopScenario["agents"]> | "answer", CreateAgentSession>> = {
  answer: async () => createTextSession(),
  hang: async () => {
    let release = (): void => {};
    return {
      session: createAgentRunnerSession({
        prompt: () => new Promise<void>((resolve) => { release = resolve; }),
        async abort() {
          release();
        },
      }),
    };
  },
  leak: async () => {
    void Promise.reject(new Error("not a script's"));
    return createTextSession();
  },
  "usage-window": async () => ({
    session: createAgentRunnerSession({ messages: [{
        ...assistantTextMessage(""),
        content: [],
        stopReason: "error",
        errorMessage: "You have hit your usage limit. Your quota resets in 3 hours.",
      }],
    }),
  }),
};

const raised: string[] = [];
if (!process.argv[2]?.startsWith("foreign")) process.on("uncaughtException", (error) => raised.push(String(error)));

function script(name: string, body: string) {
  return compileInlineWorkflow(`export const meta = { name: "${name}", description: "" };\nexport default async (api) => {\n${body}\n}`);
}

async function run(name: string, scenario: LoopScenario): Promise<LoopReport> {
  const cwd = mkdtempSync(join(tmpdir(), "pi-workflow-loops-"));
  const ctx = { cwd, hasUI: false, mode: "print", model: undefined, modelRegistry: createRegistry([]), signal: undefined } as unknown as ExtensionContext;
  const runId = `loop-${Object.keys({ ...LOOP_SCENARIOS, ...REJECTION_SCENARIOS, ...STOP_SCENARIOS }).indexOf(name)}`;
  const stopReason = `stopped: ${name}`;
  try {
    const once = async (id: string, resumeFromRunId?: string) => {
      const stop = new AbortController();
      let logs: readonly string[] = [];
      let diagnostics: RunDiagnosticsSnapshot | undefined;
      let from = performance.now();
      const compiled = script("loop", scenario.body);
      const mod: typeof compiled = {
        ...compiled,
        default: (api) => {
          if (scenario.stopAfterMs !== undefined) {
            setTimeout(() => {
              from = performance.now();
              stop.abort(new Error(stopReason));
            }, scenario.stopAfterMs);
          }
          return compiled.default(api);
        },
      };
      let outcome: Pick<LoopReport, "failure" | "value">;
      try {
        const value = await runWorkflow(ctx, mod, "", {
          runId: id,
          signal: stop.signal,
          ...(resumeFromRunId === undefined ? {} : { resumeFromRunId }),
          ...(scenario.maxAgents === undefined ? {} : { maxAgents: scenario.maxAgents }),
          ...(scenario.background ? { background: { sessionId: "loops", requestedAt: 1 } } : {}),
          onProgressSnapshot: (snapshot) => {
            logs = snapshot.logs;
          },
          onDiagnosticsSnapshot: (snapshot) => {
            diagnostics = snapshot;
          },
          resolveWorkflow: async (ref) => {
            if (ref !== "child" || scenario.child === undefined) throw new Error(`Unknown workflow ${String(ref)}`);
            return script("child", scenario.child);
          },
        }, { createSession: SESSIONS[scenario.agents ?? "answer"], modelProfiles: hostWorkflowModelProfiles(undefined) });
        outcome = { value };
      } catch (error) {
        outcome = { failure: error instanceof Error ? ("code" in error && typeof error.code === "string" ? error.code : error.name) : String(error) };
      }
      return {
        ...outcome,
        ms: Math.round(performance.now() - from),
        stopLines: logs.filter((line) => line.startsWith("Stopped the workflow")).length,
        logs: logs.slice(-20),
        scriptErrors: diagnostics?.counts.scriptErrors ?? 0,
        sites: (diagnostics?.scriptErrors ?? []).map((site) => `${describeScriptErrorSite(site)} line ${site.line}`),
        runawayWarnings: diagnostics?.warnings.runaway_loop ?? 0,
        ...(diagnostics?.failureLine === undefined ? {} : { line: diagnostics.failureLine }),
      };
    };
    let report = await once(runId);
    if (scenario.resumed) report = await once(`${runId}-resumed`, runId);
    // A stopped fan-out gives up on its slots after a second; whatever is left of the script must not reject then.
    if (scenario.stopAfterMs === undefined) return { name, ...report, raised };
    const record = readFileSync(workflowRunRecordPath(cwd, runId), "utf8");
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    const recordRewritten = readFileSync(workflowRunRecordPath(cwd, runId), "utf8") !== record;
    return { name, ...report, recordRewritten, raised: raised.filter((reason) => reason.includes(stopReason)) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const print = (report: LoopReport): void => void process.stdout.write(`${JSON.stringify(report)}\n`);
// `foreign`, `foreign-agent`, `stops`, or one share of the rest, as `<share>/<shares>`: a loop keeps its process busy, so the shares run beside each other.
const mode = process.argv[2] ?? "";
const [share = 0, shares = 1] = mode.split("/").map(Number);
if (mode === "stops") {
  await Promise.all(Object.entries(STOP_SCENARIOS).map(async ([name, scenario]) => print(await run(name, scenario))));
} else if (mode === "foreign-agent") {
  print(await run("labels that are numbers", { ...REJECTION_SCENARIOS["labels that are numbers"]!, agents: "leak" }));
} else if (mode === "foreign") {
  // With the engine's guard installed by a run, a rejection that is no script's still ends the process.
  print(await run("labels that are numbers", REJECTION_SCENARIOS["labels that are numbers"]!));
  void Promise.reject(new Error("not a script's"));
  await new Promise((resolve) => setTimeout(resolve, 1_000));
} else {
  const scenarios = Object.entries({ ...REJECTION_SCENARIOS, ...LOOP_SCENARIOS });
  for (const [index, [name, scenario]] of scenarios.entries()) if (index % shares === share) print(await run(name, scenario));
}
process.exit(0);
