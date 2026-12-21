/**
 * Scripts that loop without ever starting an agent, or that are stopped while they hold a promise they built on a
 * call. `script-loops.test.ts` runs them in a Node process of their own (`script-loop-runner.ts`): pi runs on Node,
 * whose async stacks and unhandled rejections differ from Bun's, and a loop that starves the event loop can only be
 * killed from outside.
 */
export interface LoopScenario {
  /** The body of the script's default export; its first line is script line 3. */
  readonly body: string;
  /** The body of the sub-workflow the script calls as `child`. */
  readonly child?: string;
  readonly maxAgents?: number;
  /** What every agent does: answer (the default), run until it is aborted, or hit a provider usage window. */
  readonly agents?: "hang" | "usage-window";
  /** Run in the background, where a usage window pauses the run. */
  readonly background?: boolean;
  /** Run the script twice, the second time resuming the first. */
  readonly resumed?: boolean;
  /** Stop the run as a user would, this long after it starts. */
  readonly stopAfterMs?: number;
  readonly expected: {
    /** The code, or without one the name, of the error the run ends with. */
    readonly failure?: string;
    /** The script line the run's record gives the failure. */
    readonly line?: number;
    readonly value?: unknown;
  };
}

const RUNAWAY = "WORKFLOW_RUNAWAY_LOOP";
const swallow = (call: string): string => `  for (;;) {\n    try {\n      await ${call};\n    } catch {}\n  }`;

export const LOOP_SCENARIOS: Readonly<Record<string, LoopScenario>> = {
  "refused agents": {
    maxAgents: 1,
    body: swallow('api.agent("find", { label: "find", tools: ["read"] })'),
    expected: { failure: RUNAWAY, line: 5 },
  },
  "refused agents in a fan-out": {
    maxAgents: 1,
    body: swallow('api.parallel([() => api.agent("find", { label: "find", tools: ["read"] })])'),
    expected: { failure: RUNAWAY, line: 5 },
  },
  "refused agents in a resumed run, whose journal misses": {
    maxAgents: 1,
    resumed: true,
    body: swallow('api.agent("find", { label: "find", tools: [] })'),
    expected: { failure: RUNAWAY, line: 5 },
  },
  "a schema no agent can answer": {
    body: swallow('api.agent("list", { label: "list", schema: Type.Array(Type.String()) })'),
    expected: { failure: RUNAWAY, line: 5 },
  },
  "an option the engine cannot read": {
    body: swallow('api.agent("list", { label: 7, tools: ["read"], phase: { toString: null } })'),
    expected: { failure: RUNAWAY, line: 5 },
  },
  "a classifier option the engine cannot read": {
    body: swallow("api.classify({}, { phase: { toString: null } })"),
    expected: { failure: RUNAWAY, line: 5 },
  },
  "a fan-out over something that is not an array": {
    body: swallow("api.parallel(new Set())"),
    expected: { failure: RUNAWAY, line: 5 },
  },
  "a pipeline stage that is missing": {
    body: swallow('api.pipeline(["a"], undefined)'),
    expected: { failure: RUNAWAY, line: 5 },
  },
  "fan-outs over a work list that ran out": {
    body: "  const queue = [];\n  let found = 0;\n  while (found < 5) {\n    found += (await api.parallel(queue.splice(0, 3).map((item) => () => api.agent(item)))).length;\n  }",
    expected: { failure: RUNAWAY, line: 6 },
  },
  "thunks that throw before their agent": {
    body: "  const found = [];\n  while (found.length < 5) {\n    found.push(...(await api.parallel([() => api.agent(undefined.name)])).filter(Boolean));\n  }",
    expected: { failure: RUNAWAY, line: 5 },
  },
  "an unknown sub-workflow": {
    body: swallow('api.workflow("missing")'),
    expected: { failure: RUNAWAY, line: 5 },
  },
  "a script that recurses through fan-outs": {
    maxAgents: 1,
    body: [
      "  const explore = async (question) => {",
      '    let next; try { next = [await api.agent(question, { label: "explore", tools: ["read"] })]; } catch { next = [question]; }',
      "    return await api.parallel(next.map((item) => () => explore(item)));",
      "  };",
      '  return await explore("start");',
    ].join("\n"),
    expected: { failure: RUNAWAY },
  },
  "a fan-out that refills its own list": {
    maxAgents: 1,
    body: '  const thunks = [];\n  const next = async () => { thunks.push(next); return await api.agent("find", { label: "find", tools: ["read"] }); };\n  thunks.push(next, next, next);\n  return await api.parallel(thunks);',
    expected: { failure: RUNAWAY },
  },
  "every slot of a fan-out": {
    maxAgents: 1,
    body: `  return await api.parallel(Array.from({ length: 8 }, () => async () => {\n${swallow('api.agent("find", { label: "find", tools: ["read"] })')}\n  }));`,
    expected: { failure: RUNAWAY },
  },
  "every slot of a fan-out, retrying a schema no agent can answer": {
    body: `  return await api.parallel(Array.from({ length: 16 }, () => async () => {\n${swallow('api.agent("list", { label: "list", schema: Type.String() })')}\n  }));`,
    expected: { failure: RUNAWAY },
  },
  "a sub-workflow that swallows its own pause": {
    agents: "usage-window",
    background: true,
    body: '  return await api.workflow("child");',
    child: swallow('api.parallel([() => api.agent("find", { label: "find", tools: ["read"] })])'),
    expected: { failure: "WORKFLOW_PROVIDER_USAGE_LIMIT" },
  },
  "a sub-workflow its parent never awaited": {
    body: '  api.workflow("child");\n  await api.agent("quick", { label: "quick", tools: ["read"] });\n  return "done";',
    child: swallow('api.parallel([async () => { await new Promise((resolve) => setTimeout(resolve, 1)); throw new Error("no"); }])'),
    expected: { value: "done" },
  },
  "no loop: several refused calls in each slot of a wide fan-out": {
    maxAgents: 64,
    body: [
      "  const files = Array.from({ length: 2600 }, (_, index) => index);",
      "  const reports = await api.pipeline(files, async (file) => {",
      "    let answered = 0;",
      '    for (const lens of ["a", "b", "c", "d", "e"]) { try { await api.agent(`${file} ${lens}`, { label: "review", tools: ["read"] }); answered++; } catch {} }',
      "    return answered;",
      "  });",
      "  return reports.reduce((sum, answered) => sum + answered, 0);",
    ].join("\n"),
    expected: { value: 64 },
  },
  "no loop: one call beside more refused ones than a loop has": {
    maxAgents: 1,
    body: '  const calls = [];\n  for (let i = 0; i < 10050; i++) calls.push(api.agent("find", { label: "find", tools: ["read"] }).catch(() => null));\n  let answered = 0;\n  for (const call of calls) if (await call) answered++;\n  return await api.agent("synthesise", { label: "last", tools: ["read"] }).catch(() => answered);',
    expected: { value: 1 },
  },
};

const HANGING = { agents: "hang", stopAfterMs: 50, expected: { failure: "Error" } } as const;
const audit = 'api.parallel([() => api.agent("audit", { label: "audit", tools: ["read"] })])';
const quick = 'try { await api.agent("quick", { label: "quick", tools: ["read"] }); } catch {}';

/** Each is stopped while the script holds a promise nothing awaits any more; none may reject unhandled. */
export const STOP_SCENARIOS: Readonly<Record<string, LoopScenario>> = {
  "a bare fan-out": { ...HANGING, body: `  const pending = ${audit};\n  ${quick}\n  return await pending;` },
  "a fan-out wrapped in a helper": { ...HANGING, body: `  const pending = (async () => await ${audit})();\n  ${quick}\n  return await pending;` },
  "a fan-out built on with then": { ...HANGING, body: `  const pending = ${audit}.then((found) => found.length);\n  ${quick}\n  return await pending;` },
  "an agent wrapped in a helper": { ...HANGING, body: `  const pending = (async () => await api.agent("audit", { label: "audit", tools: ["read"] }))();\n  ${quick}\n  return await pending;` },
  "a helper in a sub-workflow that calls again after the stop": {
    ...HANGING,
    body: '  return await api.workflow("child");',
    child: `  const pending = (async () => await ${audit})();\n  ${quick}\n  ${quick}\n  return await pending;`,
  },
  "a sub-workflow wrapped in a helper": {
    ...HANGING,
    body: `  const pending = (async () => await api.workflow("child"))();\n  ${quick}\n  return await pending;`,
    child: `  return await ${audit};`,
  },
};
