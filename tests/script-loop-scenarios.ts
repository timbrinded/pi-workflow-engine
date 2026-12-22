/**
 * Scripts that loop without ever starting an agent, that leave promises they built unawaited, or that are stopped
 * in the middle of something. `script-loops.test.ts` runs them in a Node process of their own (`script-loop-runner.ts`): pi runs on Node,
 * whose async stacks and unhandled rejections differ from Bun's, and a loop that starves the event loop can only be
 * killed from outside.
 */
export interface LoopScenario {
  /** The body of the script's default export; its first line is script line 3. */
  readonly body: string;
  /** The body of the sub-workflow the script calls as `child`. */
  readonly child?: string;
  readonly maxAgents?: number;
  /** What every agent does: answer (the default), run until it is aborted, hit a provider usage window, or let a promise of pi's own reject. */
  readonly agents?: "hang" | "usage-window" | "leak";
  /** Run in the background, where a usage window pauses the run. */
  readonly background?: boolean;
  /** Run the script twice, the second time resuming the first. */
  readonly resumed?: boolean;
  /** Stop the run as a user would, this long after its script starts. */
  readonly stopAfterMs?: number;
  readonly expected: {
    /** The code, or without one the name, of the error the run ends with. */
    readonly failure?: string;
    /** The script line the run's record gives the failure. */
    readonly line?: number;
    readonly value?: unknown;
    /** How a line of the run's log starts once the run has ended. */
    readonly log?: string;
    /** The script errors the run's record names, as `<site> line <line>`. */
    readonly sites?: readonly string[];
    readonly scriptErrors?: number;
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
  "refused agents in a resumed run, which journaled none of them": {
    maxAgents: 1,
    resumed: true,
    body: '  for (let round = 0; ; round++) {\n    try {\n      await api.agent(`find ${round}`, { label: "find", tools: [] });\n    } catch {}\n  }',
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
  "a script that recurses through fan-outs with several branches": {
    maxAgents: 6,
    body: [
      "  const explore = async (question) => {",
      '    let next; try { next = [await api.agent(question, { label: "explore", tools: ["read"] })]; } catch { next = [question + " (causes)", question + " (evidence)"]; }',
      "    return await api.parallel(next.map((item) => () => explore(item)));",
      "  };",
      '  return await explore("start");',
    ].join("\n"),
    expected: { failure: RUNAWAY },
  },
  "a fan-out that refills its own list with a schema no agent can answer": {
    body: '  const thunks = [];\n  const next = async () => { thunks.push(next); return await api.agent("find", { label: "find", schema: Type.String() }); };\n  thunks.push(next, next, next);\n  return await api.parallel(thunks);',
    expected: { failure: RUNAWAY },
  },
  "rounds of fan-outs over a schema no agent can answer": {
    body: '  let found = [];\n  while (found.length === 0) {\n    found = (await api.parallel(["a", "b", "c", "d", "e", "f"].map((lens) => () => api.agent(lens, { label: lens, schema: Type.String() })))).filter(Boolean);\n  }',
    expected: { failure: RUNAWAY, line: 5 },
  },
  "a classifier that is not configured": {
    body: '  let answer;\n  while (!answer) { try { answer = await api.classify({ row: 1 }); } catch {} }',
    expected: { failure: RUNAWAY, line: 4 },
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
  "no loop: a usage window that pauses a run beside a script error": {
    agents: "usage-window",
    background: true,
    body: '  return await api.parallel([\n    async () => undefined.length,\n    () => api.agent("a", { label: "a", tools: ["read"] }),\n    () => api.agent("b", { label: "b", tools: ["read"] }),\n  ]);',
    expected: { failure: "WORKFLOW_PROVIDER_USAGE_LIMIT", sites: ["parallel slot index 0 line 4"] },
  },
  "no loop: a fan-out the script never awaits, with a script error in it": {
    body: '  void api.parallel([async () => undefined.length, () => api.agent("a", { label: "a", tools: ["read"] })]);\n  return await api.agent("b", { label: "b", tools: ["read"] });',
    expected: { value: "done", sites: ["parallel slot index 0 line 3"] },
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
  "no loop: many rounds of refused fan-outs, as over a long list file by file": {
    maxAgents: 6,
    body: [
      "  const reports = [];",
      "  for (let file = 0; file < 2200; file++) {",
      '    const notes = (await api.parallel(["a", "b", "c", "d", "e"].map((lens) => () => api.agent(`${file} ${lens}`, { label: lens, tools: ["read"] })))).filter(Boolean);',
      "    if (notes.length > 0) reports.push(notes.length);",
      "  }",
      "  return reports;",
    ].join("\n"),
    expected: { value: [5, 1] },
  },
  "no loop: a long list labelled by a rule because no classifier is configured": {
    body: '  let labelled = 0;\n  for (let row = 0; row < 12000; row++) { try { await api.classify({ row }); } catch { labelled++; } }\n  return labelled;',
    expected: { value: 12000 },
  },
  "no loop: slots that each work through a long bounded list after the agents ran out": {
    maxAgents: 6,
    body: [
      "  const docs = Array.from({ length: 60 }, (_, index) => index);",
      "  const notes = await api.pipeline(docs, async (doc) => {",
      "    let read = 0;",
      '    for (let chunk = 0; chunk < 300; chunk++) { try { await api.agent(`${doc} ${chunk}`, { label: "read", tools: ["read"] }); read++; } catch {} }',
      "    return read;",
      "  });",
      "  return notes.reduce((sum, read) => sum + read, 0);",
    ].join("\n"),
    expected: { value: 6 },
  },
  "no loop: a long list of fan-outs that only do work of their own": {
    body: '  let bytes = 0;\n  for (let file = 0; file < 10400; file++) { const [a, b] = await api.parallel([async () => 1, async () => 2]); bytes += a + b; }\n  return [bytes, await api.agent("review", { label: "review", tools: ["read"] })];',
    expected: { value: [31200, "done"] },
  },
  "no loop: a long list whose items mostly have nothing to fan out over": {
    body: '  const notes = [];\n  for (let file = 0; file < 12000; file++) { const todos = file >= 11998 ? [file] : []; notes.push(...await api.parallel(todos.map((todo) => () => api.agent(String(todo), { label: "review", tools: ["read"] })))); }\n  return notes;',
    expected: { value: ["done", "done"] },
  },
  "a loop over fan-outs that only do work of their own": {
    body: '  const found = [];\n  while (found.length === 0) { await api.parallel([async () => 1]); }',
    expected: { failure: RUNAWAY, line: 4 },
  },
  "no loop: one call beside more refused ones than a loop has": {
    maxAgents: 1,
    body: '  const calls = [];\n  for (let i = 0; i < 10050; i++) calls.push(api.agent("find", { label: "find", tools: ["read"] }).catch(() => null));\n  let answered = 0;\n  for (const call of calls) if (await call) answered++;\n  return await api.agent("synthesise", { label: "last", tools: ["read"] }).catch(() => answered);',
    expected: { value: 1 },
  },
};

/** Scripts whose promises reject before anything awaits them, or that let a call's error escape. */
export const REJECTION_SCENARIOS: Readonly<Record<string, LoopScenario>> = {
  "a failing call in forEach(async ...)": {
    body: '  ["a", "b"].forEach(async (name) => { await api.workflow(name); });\n  return await api.agent("plan", { label: "plan", tools: ["read"] });',
    expected: { value: "done" },
  },
  "a failing helper awaited only after other work": {
    body: [
      '  const audit = async () => (await api.workflow("missing")).issues;',
      "  const pending = audit();",
      '  await api.agent("plan", { label: "plan", tools: ["read"] });',
      '  try { return await pending; } catch { return "no audit"; }',
    ].join("\n"),
    expected: { value: "no audit" },
  },
  "a script error in a helper nothing awaits": {
    body: [
      "  const count = async () => {",
      '    const report = await api.agent("quick", { label: "quick", tools: ["read"] });',
      "    return report.issues.length;",
      "  };",
      "  void count();",
      '  return await api.agent("plan", { label: "plan", tools: ["read"], timeoutMs: 5000 }).then(async (plan) => { await new Promise((resolve) => setTimeout(resolve, 20)); return plan; });',
    ].join("\n"),
    expected: { value: "done", log: "rejected with nothing awaiting it: TypeError: Cannot read properties of undefined (reading 'length') at script line 5" },
  },
  "a script error in forEach(async ...) as the script returns": {
    body: [
      '  const text = await api.agent("quick", { label: "quick", tools: ["read"] });',
      "  const sizes = {};",
      "  [{}].forEach(async (file) => { sizes[file.meta.path] = 1; });",
      "  return text;",
    ].join("\n"),
    expected: { value: "done", log: "rejected with nothing awaiting it: TypeError: Cannot read properties of undefined (reading 'path') at script line 5" },
  },
  "a helper that fails before its slot awaits it": {
    body: [
      "  const load = async (file) => file.meta.title;",
      "  return await api.parallel([{}].map((file) => async () => {",
      "    const title = load(file);",
      '    const text = await api.agent("quick", { label: "quick", tools: ["read"] });',
      "    return text + (await title);",
      "  }));",
    ].join("\n"),
    expected: { value: [null], sites: ["parallel slot index 0 line 3"] },
  },
  "a sub-workflow that throws before its first await": {
    body: '  const x = 1;\n  return await api.workflow("child");',
    child: '  const check = () => { throw new Error("no input"); };\n  check();',
    expected: { failure: "Error", line: 4 },
  },
  "a sub-workflow whose helper throws after an agent": {
    body: '  const x = 1;\n  return await api.workflow("child");',
    child: '  const plan = async () => JSON.parse(await api.agent("plan", { label: "plan", tools: ["read"] }));\n  return await plan();',
    expected: { failure: "SyntaxError", line: 4 },
  },
  "a failed helper that two stages await": {
    body: [
      "  const plan = async () => { throw new TypeError('no plan'); };",
      "  const planning = plan();",
      "  const reviewing = (async () => (await planning).goal)();",
      "  const goal = await planning;",
      "  return { goal, review: await reviewing };",
    ].join("\n"),
    expected: { failure: "TypeError", line: 3, scriptErrors: 1 },
  },
  "parallel over something that is not an array": {
    body: "  const x = 1;\n  return await api.parallel(undefined);",
    expected: { failure: "TypeError", line: 4 },
  },
  "a missing pipeline stage in a slot": {
    body: '  const lenses = ["a", "b"];\n  const run = await api.parallel(lenses.map((lens) => async () => {\n    return await api.pipeline([lens], undefined);\n  }), { settled: true });\n  throw run[0].error;',
    expected: { failure: "[object Object]", log: "pipeline call rejected: TypeError: api.pipeline() stage 1 is undefined, not a function. Each stage is (prev, item, index) => api.agent(...). at script line 5" },
  },
  "a malformed sub-workflow allotment": {
    body: '  const x = 1;\n  return await api.workflow("child", "", { maxAgents: 0 });',
    child: '  return "child";',
    expected: { failure: "TypeError", line: 4 },
  },
  "an agent the limit refuses": {
    maxAgents: 1,
    body: '  await api.agent("one", { label: "one", tools: ["read"] });\n  return await api.agent("two", { label: "two", tools: ["read"] });',
    expected: { failure: "WORKFLOW_AGENT_LIMIT_EXCEEDED", line: 4 },
  },
  "a failing agent in a helper nothing awaits": {
    maxAgents: 1,
    body: '  await api.agent("one", { label: "one", tools: ["read"] });\n  void (async () => { await api.agent("two", { label: "two", tools: ["read"] }); })();\n  return await new Promise((resolve) => setTimeout(() => resolve("done"), 50));',
    expected: { value: "done", sites: [] },
  },
  "labels that are numbers": {
    body: '  return await api.parallel(["a", "b"].map((name, index) => () => api.agent(name, { label: index, tools: ["read"] })));',
    expected: { value: ["done", "done"] },
  },
};

const HANGING = { agents: "hang", stopAfterMs: 50, expected: { failure: "Error" } } as const;
const CLEANED = { ...HANGING, expected: { failure: "Error", log: "cleaned up" } } as const;
const audit = 'api.parallel([() => api.agent("audit", { label: "audit", tools: ["read"] })])';
const quick = 'try { await api.agent("quick", { label: "quick", tools: ["read"] }); } catch {}';
const cleanup = 'finally { await new Promise((resolve) => setTimeout(resolve, 20)); api.log("cleaned up"); }';
/** Rejects when the run stops, as a `fetch` given `api.signal` does. */
const wait = 'new Promise((_, reject) => api.signal.addEventListener("abort", () => reject(new Error("wait cut short: " + api.signal.reason.message))))';

/** Each is stopped partway. The run must end at once, let the script clean up, and leave nothing that ends the process. */
export const STOP_SCENARIOS: Readonly<Record<string, LoopScenario>> = {
  "a bare fan-out": { ...HANGING, body: `  const pending = ${audit};\n  ${quick}\n  return await pending;` },
  "a fan-out wrapped in a helper": { ...HANGING, body: `  const pending = (async () => await ${audit})();\n  ${quick}\n  return await pending;` },
  "a fan-out built on with then": { ...HANGING, body: `  const pending = ${audit}.then((found) => found.length);\n  ${quick}\n  return await pending;` },
  "an agent wrapped in a helper": { ...HANGING, body: `  const pending = (async () => await api.agent("audit", { label: "audit", tools: ["read"] }))();\n  ${quick}\n  return await pending;` },
  "a helper the script never gets to await": { ...HANGING, body: `  const pending = (async () => await ${audit})();\n  await api.agent("quick", { label: "quick", tools: ["read"] });\n  return await pending;` },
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
  "a wait on api.signal, awaited later": { ...HANGING, body: `  const page = ${wait};\n  ${quick}\n  return await page.catch(() => "no page");` },
  "a wait on api.signal the script never gets to await": { ...HANGING, body: `  const page = ${wait};\n  await api.agent("quick", { label: "quick", tools: ["read"] });\n  return await page;` },
  "a wait on api.signal in a sub-workflow": {
    ...HANGING,
    body: '  return await api.workflow("child");',
    child: `  const page = ${wait}.then((text) => text.trim());\n  await api.agent("quick", { label: "quick", tools: ["read"] });\n  return await page;`,
  },
  "cleanup after an agent": { ...CLEANED, body: `  try { return await api.agent("test", { label: "test", tools: ["read"] }); } ${cleanup}` },
  "cleanup after a fan-out": { ...CLEANED, body: `  try { return await ${audit}; } ${cleanup}` },
  "cleanup in a sub-workflow": {
    ...HANGING,
    body: '  return await api.workflow("child");',
    child: `  try { return await ${audit}; } ${cleanup}`,
    expected: { failure: "Error", log: "child: cleaned up" },
  },
  "cleanup after a long list whose every item is caught": {
    ...CLEANED,
    body: `  try { for (let file = 0; file < 1500; file++) { try { await api.agent(String(file), { label: "review", tools: ["read"] }); } catch {} } } ${cleanup}`,
  },
  "cleanup after a sub-workflow that works through a long list": {
    ...CLEANED,
    body: `  try { return await api.parallel([() => api.workflow("child"), () => api.agent("other", { label: "other", tools: ["read"] })]); } ${cleanup}`,
    child: '  for (let file = 0; file < 1500; file++) { try { await api.agent(String(file), { label: "review", tools: ["read"] }); } catch {} }',
  },
  "cleanup after the script's own wait, whose next call is refused": {
    ...CLEANED,
    body: `  try { await new Promise((resolve) => setTimeout(resolve, 90)); await api.agent("test", { label: "test", tools: ["read"] }); } ${cleanup}`,
  },
  "a script error in a slot beside one still running": {
    ...HANGING,
    body: '  return await api.parallel([\n    () => api.agent("audit", { label: "audit", tools: ["read"] }),\n    async () => undefined.length,\n  ]);',
    expected: { failure: "Error", log: "parallel slot index 1 threw TypeError", sites: ["parallel slot index 1 line 5"] },
  },
  "a loop that swallows the stop": { ...HANGING, body: swallow('api.agent("find", { label: "find", tools: ["read"] })') },
  "a loop that swallows the stop in a sub-workflow": {
    ...HANGING,
    body: '  return await api.workflow("child");',
    child: swallow(audit),
  },
};
