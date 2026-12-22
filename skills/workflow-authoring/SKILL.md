---
name: workflow-authoring
description: "Reference for writing pi-workflow-engine workflow scripts: the inline script contract, the injected api (agent, parallel, pipeline, classify, budget, workflow), quality patterns, resume, and saving a reusable workflow. Read before writing or editing an inline script for the workflow tool. It does not itself authorize running a workflow."
---

# Writing workflow scripts

Read this before you write or edit a script for the `workflow` tool. It does not grant permission to run one: call the tool only when the user opted in (the `dynamax` token, sticky `/workflow:dynamax`, an explicit request to run or author a workflow, or a command or skill instruction).

A workflow is plain code that fans work out to subagents, passes validated data between stages, and returns one result. Prefer a registered workflow (`name`) when one fits; write a `script` when none does.

## Script contract

```js
export const meta = {
  name: "auth-audit",
  description: "Audit the auth middleware for bypasses.",
  phases: [{ title: "Find" }, { title: "Verify" }],
};

export default async function run(api) {
  const Finding = Type.Object({ file: Type.String(), summary: Type.String() });
  const findings = await api.agent(`Find auth bypasses in ${api.args || "src/"}`, {
    label: "find", phase: "Find", profile: "medium", tools: ["read", "grep", "find", "ls"],
    schema: Type.Object({ items: Type.Array(Finding, { maxItems: 20 }) }),
  });
  return { summary: `${findings.items.length} candidate bypasses`, findings: findings.items };
}
```

- The script is plain JavaScript compiled in-process: no TypeScript annotations, `as` casts, or interfaces.
- It must start with `export const meta = { ... };`, a pure literal: strings, numbers, booleans, `null`, arrays, and objects only. No variables, calls, template literals, spreads, computed keys, or raw newlines inside strings. `name` is required; `description`, `whenToUse` (the situation that should make a model pick it), and `phases` are optional. Each phase is `{ title, profile? }`.
- Exactly one `export default` follows the meta: an `async function` or `async (api) => { ... }` with a block body. Nothing may follow it but `;` and comments. Put helpers and constants inside the function body.
- No `import` statements, no dynamic `import()`, no other exports.
- `Type` (TypeBox) is an injected global: write `Type.Object(...)` directly. It is not a property of `api`. Using the injected `Type` keeps schemas on pi's bundled TypeBox, so validation works.
- The return value becomes the tool result. Return a string or an object with a short `summary` first; the result the host model sees is truncated when it is very large, so return conclusions, not raw transcripts. A later workflow can still read the whole value (see [Chaining phases](#chaining-phases)).

## The api

| Member | What it does |
| --- | --- |
| `agent(prompt, opts?)` | Runs one subagent session. `prompt` must be a plain string (build it with a template string first). Without `schema` it resolves to the final assistant text, a string. With `schema` it resolves to an object already validated against the schema. |
| `parallel(thunks)` | Runs `() => Promise` thunks concurrently and waits for all. A recoverable failure becomes a `null` slot; the other slots keep their results. Every `null` slot is reported in the run's Health block. |
| `parallel(thunks, { settled: true })` | Same, but every slot is `{ ok: true, value }` or `{ ok: false, error: { name?, message, code?, details? } }`, in input order. |
| `pipeline(items, ...stages)` | Runs every item through all stages independently. Each stage is `(prev, item, index) => Promise`; the first stage receives the item as `prev`. A failed stage turns that item's slot into `null` and skips its later stages. |
| `classify(context, opts?)` | Answers typed `choice`/`score`/`bool` questions about JSON `state` with a classifier model and no chat session. |
| `workflow(nameOrRef, args?, { maxAgents?, budget? }?)` | Runs another workflow as a sub-step and returns its result: a registered workflow by name, or an inline-format script file via `{ scriptPath }`, relative to the workflow cwd. `args` is a string or any JSON value, which the child reads as `input` and `args`. The options give the child an allotment: its `api.agents` and `api.budget` show that slice, and it stops there (or at the parent's own limit). Give sub-workflows run side by side explicit allotments so one cannot spend what another planned on. One level of nesting only. Rejects on an unknown name, an unreadable `scriptPath`, or a script that does not compile. |
| `phase(title)` / `log(message)` / `progress(event)` | Drive the live progress tree, logs, counters, and lanes. |
| `budget` | `{ total, spent(), remaining(), reserve(tokens), reserved() }` in output tokens; `total` is `null` when the run has no budget. See [Budget](#budget). |
| `agents` | `{ max, remaining() }`: the run's live-agent limit and the admissions left before `agent()` throws. It is a live reading, not a reservation: agents running alongside, and retries, take admissions too, and journal replays take none, so a resumed run reads more. |
| `input` | The arguments verbatim: the `/workflow` command's string, or the JSON value the tool call or `workflow()` passed; `""` when none was given. |
| `fromRuns` | The results of the earlier runs the tool call named with `inputFromRun`, keyed by run ID: each is the value its run record keeps, not truncated but redacted, so a key such as `message`, `prompt` or `env` reads `"[redacted]"` (see [Chaining phases](#chaining-phases)). `{}` when the call named none, and in a sub-workflow. |
| `args`, `cwd`, `signal` | The arguments as text (a string as is, any other JSON value as JSON text, `""` when none), the host working directory, and the run's abort signal. |

Agent options:

| Option | Meaning |
| --- | --- |
| `profile` | `"small"`, `"medium"`, or `"big"`: the user's central model routes. Set one on every agent: with no `model`, `profile` or phase profile it runs on the host model, and the run warns. |
| `label`, `phase` | Row label and phase group in the progress tree. |
| `schema` | TypeBox schema for the terminating `final_answer` tool. The engine validates the result and makes up to two repair attempts for missing answers. Its root must be `Type.Object(...)`: wrap a list as `Type.Object({ items: Type.Array(...) })`. `agent()` rejects, with code `script` before the agent starts, a root that can only be a list or scalar (`Type.Array`, `Type.String`, a literal, an enum, or a union of only those), a bare property map (a forgotten `Type.Object`), and a `required` key that `properties` lacks when the root declares keys nowhere else. |
| `tools` | Strict allowlist of tool names, for example `["read", "bash", "grep", "find", "ls"]`. `[]` gives a tool-free agent. Omitted, with no `toolHints` or isolation, the agent gets pi's default tools, `edit` and `write` included, in the shared checkout, and the run warns. |
| `toolHints` | `["search"]` adds installed grep/find/code-search tools; `["external-search"]` adds web search, browsing, and URL-extraction tools. `requireToolHints: true` fails before prompting when a hint matched nothing. |
| `skills` | Pi skills to expose to this subagent. Omitted, the agent gets only the skills its prompt opts into (`/skill:name`, `use the name skill`, `skills: a, b`); pass `skills: []` when a prompt mentions skills only as subject matter or embeds other agents' output, which may contain such text. |
| `isolation: "worktree"` | Run in a disposable git worktree and return the patch (see below). |
| `model`, `thinkingLevel` | Intentional per-call overrides of the profile. `model` is `"provider/id"`. |
| `maxOutputTokens` | Output tokens this agent may spend. When a tool turn reaches it the agent is asked to finish now (a schema agent can then only call `final_answer`); another tool turn rejects with `WORKFLOW_AGENT_OUTPUT_CAP` (a `WorkflowBudgetExceededError` with `scope: "agent"`). It can end over the cap by that turn and its answer. |
| `reserve: true` | May use the headroom `budget.reserve()` set aside (see [Budget](#budget)). |
| `timeoutMs` | This agent's time limit, at most the run's agent timeout (the default). At 80% of it the agent is asked to finish; at the limit it rejects with `WORKFLOW_AGENT_TIMEOUT`. |
| `maxTurns` | Tool turns after which the agent is asked to finish; its time limit still bounds it. |
| `resume`, `resumeInputs`, `cacheKey` | Replay controls (see Resume). `maxOutputTokens`, `reserve`, `timeoutMs` and `maxTurns` are limits, not part of the call's replay identity. |

Add `"codemode"` to an agent's `tools` when it should batch or filter many tool calls in one script; those scripts can call only the agent's other allowed tools. On pi 1.4+, independent calls in a script can run concurrently. On current pi, read `content` or `structuredContent` from a structured MCP result. Host MCP tools reach subagents only in synchronous `workflow` tool runs: name them in `tools` (for example `"mcp__linear__create_issue"`) or use `toolHints: ["external-search"]`. Background runs and `/workflow` commands cannot bridge them, and an agent that names one fails before prompting.

## Profiles, labels, and phases

- Set `profile` on every `agent()` call, by the kind of work. `small`: breadth (scouting, listing, gathering) and single-item mechanical checks (verifying one finding, extraction, triage). `medium`: finders that must dig for subtle defects (review and audit lenses), batch verifiers, gap analysis, judges, and synthesis; the built-in `code-review` moved its finders from `small` to `medium` after small finders returned nothing on real PRs. `big`: the hardest reasoning or a deciding judge. Use `model`/`thinkingLevel` only for a deliberate override.
- A phase declared as `{ title: "Verify", profile: "small" }` routes agents that pass `phase: "Verify"` and set neither `profile` nor `model`. Routing order: the agent's `model`, its `profile`, its phase's `profile`, then the host model. A `phase` that is not a declared title gets no phase profile, and the run warns.
- Inside `parallel` and `pipeline`, pass `phase` and `label` in each agent's options. The global `phase()` is one shared value that every concurrent branch reads and writes, so calling it inside fan-out branches races and misfiles rows. Call `phase()` only between sequential stages; the compiler warns about a `phase(` inside a `parallel(`, `pipeline(` or `.map(` callback.

## Concurrency rules

**Use `api.parallel`, never `Promise.all` or `Promise.allSettled` over agents.** `api.parallel` turns a recoverable failure (schema exhaustion, an agent timeout, the budget or agent limit, a provider error) into a `null` slot and the survivors continue; `Promise.all` rejects the whole stage on the first failure and discards every sibling result. `api.parallel` also applies the run's submission limit and cancels siblings on a genuine abort. The compiler rejects `Promise.all`, `Promise.allSettled` and `Promise.race` whose argument calls `agent(` or `workflow(`, naming the line and the replacement. Filter the nulls before using the results:

```js
const READ_TOOLS = ["read", "grep", "find", "ls"];
const found = (await api.parallel(lenses.map((lens) => () =>
  api.agent(`Review ${api.args} for ${lens}`, { label: `find:${lens}`, phase: "Find", profile: "medium", tools: READ_TOOLS, schema: Findings }),
))).filter((result) => result !== null);
```

`api.parallel` takes functions: `items.map((item) => () => api.agent(...))`. Without the inner `() =>`, `items.map((item) => api.agent(...))` passes promises, so every agent starts as the array is built, outside the submission limit. The compiler rejects that form, and `parallel()` rejects any entry that is not a function (and `pipeline()` any stage) before running anything.

Use settled mode when the error detail matters, for example to report which branches failed and why instead of silently shrinking coverage.

**Default to `api.pipeline(items, ...stages)`.** With no barrier between stages, item A can be verified while item B is still being found. The run's concurrency cap bounds the live agents, and at most the submission limit's worth of items (twice the concurrency by default) are in flight at once, so an early item's later stages never queue behind every item's first stage; pass the whole list:

```js
const reviewed = await api.pipeline(
  files,
  (file) => api.agent(`Find defects in ${file}`, { label: `find:${file}`, phase: "Find", profile: "medium", tools: READ_TOOLS, schema: Findings }),
  async (found, file) => {
    const candidates = found.items.map((finding, i) => ({ ...finding, id: `${file}#${i}` }));
    if (candidates.length === 0) return { file, confirmed: [], unverified: [] };
    const Verdicts = Type.Object({
      verdicts: Type.Array(Type.Object({
        id: Type.Enum(candidates.map((c) => c.id)),
        verdict: Type.Union([Type.Literal("CONFIRMED"), Type.Literal("NOT_SUBSTANTIATED"), Type.Literal("REFUTED")]),
        evidence: Type.String(),
      }), { minItems: candidates.length, maxItems: candidates.length }),
    });
    let verdicts = [];
    try {
      const checked = await api.agent(
        `Try to refute each finding in ${file}. Return one verdict per id; REFUTED only with concrete disproof.\n${JSON.stringify(candidates)}`,
        { label: `verify:${file}`, phase: "Verify", profile: "medium", tools: READ_TOOLS, skills: [], schema: Verdicts },
      );
      verdicts = checked.verdicts;
    } catch (error) {
      api.log(`verify:${file} failed, its findings stay unverified: ${error instanceof Error ? error.message : String(error)}`);
    }
    // An id judged twice left another unjudged, so neither verdict counts.
    const verdictOf = (id) => {
      const mine = verdicts.filter((v) => v.id === id);
      return mine.length === 1 ? mine[0].verdict : undefined;
    };
    return {
      file,
      confirmed: candidates.filter((c) => verdictOf(c.id) === "CONFIRMED"),
      unverified: candidates.filter((c) => verdictOf(c.id) === undefined || verdictOf(c.id) === "NOT_SUBSTANTIATED"),
    };
  },
);
```

One batch verifier per file, not one per finding, keeps the verifier count at the finder count. The schema pins the verdict count and the ids, but not one verdict per id: a finding whose verifier failed, or that got no verdict or two, stays `unverified` rather than vanishing.

Barrier smell test: before writing `await api.parallel(...)` followed by another fan-out over its results, ask whether the next stage needs every result of the previous one. A barrier is justified only for cross-item dedupe or merge, an early exit on a zero count, or a stage that compares against all prior results. Flatten, map, or filter alone is not a reason: do it inside a pipeline stage.

Host-written scripts in practice reached for `Promise.all` and never for `pipeline`; both habits lose results or wall-clock time. Check every fan-out against these two rules.

**Await every call.** `items.forEach(async (item) => { await api.agent(...) })` returns before its agents finish. Calls still running when the script returns are stopped, logged (`still running when the workflow returned`) and counted as `orphaned_call` in the Health block, and their results are lost. Use `api.parallel` or `api.pipeline`.

**Failures are reported, not silent.** A failed agent fails its row with an error code. An error your own thunk or stage code throws (a `TypeError` from a misnamed schema field, say) still becomes a `null` slot, but the run logs it with its slot and script line (`pipeline item index 2 stage 2 threw TypeError: ...`) and counts it as a script error. Slot and item numbers are 0-based: a thunk's position in the `parallel()` array, or the `index` a pipeline stage receives; pipeline stages count from 1. A thunk that resolves to `undefined` (a missing `return`) is counted too, as a hint only. All of it reaches the result's Health block (see Diagnose a run).

## Quality patterns

- **Adversarial verify, in batches.** Give one verifier each lens or batch of findings (each file's, say), not one per finding, and no more verifiers than finders. It tries to refute each finding and returns one verdict per finding id, its schema pinning the count (`minItems`/`maxItems`). Drop only what it refutes with concrete evidence; thin evidence means not substantiated, not confirmed. A finding with no verdict, or whose verifier failed (a `null` slot), is unverified, not refuted: report it in `gaps` instead of filtering it out with the nulls. Verify each finding alone only for a short list or when the user asks for depth. The built-in review workflows verify candidates alone when `api.agents.remaining()` allows and batch them by file when it does not.
- **Filter after discovery, not during it.** When the user sets a reporting bar (evidence or experiment requirements, severity or MVP floors, net-LOC rules, dedupe against posted comments), give finders only where to look and ask for every candidate with a nameable impact; apply the bar in verify and synthesis. Finders told that returning nothing is preferred filter out their own candidates before any verifier sees them, and the run reports nothing.
- **Perspective-diverse panel, on request.** Only when the user asks for depth, or for a few high-risk findings the size guideline leaves room for: two or three verifiers per finding, each with a different method (read the callers, reproduce it, check the tests). Drop a finding only when a majority refute it with concrete disproof, and call it confirmed only when every verifier confirms; anything else stays at lower confidence. The built-in review workflows' `--challenge[=N]` is a lighter, registered pass: one falsifying challenger plus an adjudicator on up to N (default 3) uncertain or high-risk findings, where the adjudicator alone can refute.
- **Judge panel.** Generate several independent answers or designs, then have a judge (or several) pick or merge them against stated criteria.
- **Loop until dry.** Repeat discovery rounds, deduping against a `seen` set of every candidate any round returned, refuted and unverified ones included, not against what verification kept: otherwise refuted findings come back every round and the loop runs to its cap. List what was seen in later rounds' finder prompts so they look elsewhere. Stop when a round adds nothing new, or at a round cap or budget guard.
- **Multi-modal sweep.** Cover the space from different angles (per file, per lens, per symptom, search-driven and reading-driven) and take the union.
- **Completeness critic.** After synthesis, have an agent check the result against the original request or work list and name the gaps; follow up only on material ones.
- **No silent caps.** Whenever you slice a list, cap rounds, or skip items, `api.log()` what was dropped and report it in the result, for example in a `gaps` or `skipped` field.
- **Adaptive multi-pass, only when needed.** A single-pass fan-out is the default when it can answer the question. When the first pass may expose gaps, conflicts, weak claims, or missing evidence: run the bounded first-pass agents; give their surviving results to a structured gap-analysis agent so the LLM decides what needs follow-up; put a hard `maxItems` bound on LLM-authored task arrays and defensively slice them before fan-out; use ordinary conditionals or bounded loops to launch follow-up agents only when gaps exist; synthesize the first-pass and follow-up results together. Do not generate a second pass when the first pass is sufficient, and do not invent iteration, quorum, graph, reduction, or retry primitives for this.

## Plan the run

- **Scout inline first, then orchestrate.** Use your own tools to find the work list (the files, failing tests, or findings) before writing the script, then fan out over that concrete list. Embed the list in the script or pass it as a JSON `args` value and read it from `api.input`.
- **Shared agents already see the project's rules.** An agent in the shared checkout loads the context files pi loads for you: your global `AGENTS.md` and the `AGENTS.md`/`CLAUDE.md` in the working directory and each parent directory. Do not paste those rules into its prompt or tell it to reread them; name only the rule a stage must apply. Files in subdirectories below the working directory are not loaded, so point an agent at the one for the directory it works in. An `isolation: "worktree"` agent runs in a temporary checkout of `HEAD` at the repository root, so it sees only the committed `AGENTS.md`/`CLAUDE.md` inside the repository (and your global one): name any rule it needs from a parent directory, an uncommitted file, or the subdirectory you work in.
- **One single-phase workflow per turn.** For multi-phase work (understand, design, implement, review), run one workflow per phase and read each result before choosing the next, rather than one script that guesses every phase in advance. Hand each phase's result to the next with `inputFromRun` (below).
- **Scale to the request and the size guideline.** A focused question needs a few agents, a broad sweep more. The `<workflows>` section's size guideline line (set by the user with `/workflow:size`) bounds each workflow unless the user asks for more. The run's `maxAgents` limit (default 64) is a separate hard backstop, not a target. Under a tight limit, size a fan-out from `api.agents.remaining()` and keep the agents later stages need, such as a final synthesize, rather than letting the fan-out spend them; the built-in review workflows batch verification this way.
- **Read the capacity line.** The `<workflows>` section's `Workflow capacity:` line states a run's `maxAgents`, concurrency (and the process-wide cap when one is lower) and per-agent timeout, each profile's route, whether `api.classify` and worktree isolation are available, and what an agent with no `tools` gets. Size and route the script against it. Leave `concurrency`, `parallelSubmissionLimit` and `perf` unset unless the user asks or a provider rate-limits: a lower cap only makes agents wait for a slot.
- **Check a script before running it.** `validateOnly: true` with `script`, `scriptPath` or `name` starts no run, agent or record and spends no budget. It returns the meta and phases, the static `agent(` call-site count, lint errors and warnings with their lines, the capacity line, and the installed tools each `toolHints` category matches (MCP tools reach only synchronous runs). Use it for a large script, or before relying on `toolHints: ["external-search"]`.
- **Use `classify()` as a cheap gate** between stages: dedupe, triage, or route items without a full agent. It rejects when no classifier model is configured, so call it inside `api.parallel` or a `try`/`catch` and fall back to an agent or to keeping the item. Results are not journaled, so a resumed run classifies again.

```js
const answers = await api.classify(
  { state: { finding }, questions: { real: { type: "bool", instructions: "Is this a real defect?", criteria: { true: "Concrete and reachable", false: "Speculative" } } } },
  { label: `triage:${finding.id}` },
);
const keep = answers.real?.type === "bool" ? answers.real.probability > 0.5 : true;
```

## Chaining phases

Pass an earlier run's result to the next workflow with `inputFromRun: "<runId>"` (or a list of run IDs) instead of copying it into `args` or the script; a truncated result names the call to make. The script reads each run's result as its record keeps it, as `api.fromRuns[runId]`: not truncated, but the record redacts every key, at any depth and in any case, named `message(s)`, `prompt(s)`, `transcript(s)`, `env`, `environment`, `secret`, `password`, `cookie`, `authorization`, `credential(s)`, `api_key`, `private_key`, `tool_output(s)` or `tool_result(s)` (with `_`, `-` or nothing between the words), so those read `"[redacted]"` even where the synchronous result showed them. Give the fields a later phase reads other names (`detail`, not `message`); a `{ settled: true }` slot's `error.message` is redacted too. Only a run whose result or delivery reached this conversation qualifies, and it must have completed with a retained result, so `wait` on a background run with `workflow_runs` first. A resume passes the same `inputFromRun` again (the `Next:` line names it), so the calls built from those values replay; another session cannot make that call, so there `workflow_runs` names none. After a context compaction, a hidden ledger message lists this session's run IDs with their state and outcome.

```js
const scan = api.fromRuns[Object.keys(api.fromRuns)[0]];
const all = Array.isArray(scan?.files) ? scan.files : [];
const files = all.slice(0, 20);
if (all.length > files.length) api.log(`reviewing ${files.length} of ${all.length} files from the scan`);
const reviews = (await api.parallel(files.map((file) => () =>
  api.agent(`Review ${file} for the defects the scan reported.`, { profile: "medium", label: `review:${file}`, tools: ["read", "grep", "find", "ls"], resume: "read-only" }),
))).filter((review) => review !== null);
return { summary: `Reviewed ${reviews.length} of ${all.length} files from the scan.`, reviews, skipped: all.slice(files.length) };
```

## Budget

`api.budget.total` is the output-token ceiling (`null` when unset). `spent()` is live, running agents' finished turns included, and `remaining()` is what ordinary agents may still use. Only the user sets a budget: the `workflow` tool takes none. When the user's prompt carries a `+500k`-style directive, that turn's runs, synchronous and background, draw on one shared pool at once: a run's `total` is what the pool had left as it started, and its `remaining()` also falls as the turn's other runs spend, so runs that overlap split the pool as they spend it. Every `workflow` and `workflow_runs` result, and a background delivery that wakes the request's next turn, ends with `Turn budget: X of Y output tokens left`, naming the runs still spending from it; once the pool is spent the tool refuses further runs that turn.

The budget is checked between turns, not inside one. A new `agent()` rejects with `WorkflowBudgetExceededError` (code `WORKFLOW_BUDGET_EXCEEDED`, a `null` slot inside `parallel`) once it is spent, which the run logs once and counts as refused. A running agent whose tool turn reaches it is asked to finish now, and one that takes another tool turn anyway is stopped with the same error (`stopped at budget` in the Health line). So a run, and a turn's pool, can end over budget by what each agent running at that moment, in any of the pool's runs, spends on the turn that crossed it and on its answer; `maxOutputTokens` bounds that per agent. Scale fleets from `total`, and guard every loop with it so an unbudgeted run still terminates:

- `remaining()` is `Infinity` when the run has no budget, so `while (api.budget.remaining() > N)` alone never ends.
- Once the agent limit or the budget is spent, every `agent()` rejects at once (a `null` slot inside `parallel`), so a loop whose exit depends on agent results spins; so does one whose work list ran out. Give every loop a round cap that does not depend on them. A script that makes 10,000 calls in a row that start no agent (refused, or rejected as script errors such as a bad schema), or 100,000 when they are fan-outs with nothing to run, is stopped with `WORKFLOW_RUNAWAY_LOOP`; a fan-out counts once, so one over more items than the run admits is not a loop.
- When a run is stopped, pending and later calls reject and the script gets up to two seconds to end, so clean up what the script itself started in `finally`, and keep it short. Pass `api.signal` to anything else it waits on.

```js
const width = api.budget.total ? Math.max(2, Math.min(8, Math.floor(api.budget.total / 40_000))) : 4;
for (let round = 0; round < 5 && (api.budget.total === null || api.budget.remaining() > 30_000); round++) {
  // one discovery round
}
```

Reserve the synthesis before the fan-out: `api.budget.reserve(tokens)` sets headroom aside inside `total` that only `agent({ reserve: true })` calls may use, so finders that spend the rest still leave room for it (the Health block shows the reservation; without a budget it does nothing). It is kept from the run's own ordinary agents, not from other runs drawing on the same turn pool. Still wrap the synthesis in `try`/`catch` and return what the run found, with a `gaps` entry, when it fails:

```js
api.budget.reserve(40_000);
const found = (await api.parallel(files.map((file) => () =>
  api.agent(`Find defects in ${file}`, { label: `find:${file}`, phase: "Find", profile: "medium", tools: READ_TOOLS, schema: Findings }),
))).filter((result) => result !== null);
try {
  return await api.agent(`Merge these findings into one report: ${JSON.stringify(found)}`, {
    label: "synthesize", profile: "medium", tools: [], skills: [], reserve: true, maxOutputTokens: 30_000,
  });
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  api.log(`synthesis failed: ${reason}`);
  return { summary: `Unmerged findings from ${found.length} of ${files.length} files`, findings: found, gaps: [`synthesis failed: ${reason}`] };
}
```

## Limits and salvage

- **Partial results.** A failed agent's error keeps what it can; read it with `parallel(..., { settled: true })` or a `try`/`catch`. A timed-out or skipped agent's `details.partialText` holds an excerpt of its last message. A failed isolated agent's changes are saved to `details.patchPath` (`.pi/.workflow-runs/<runId>.<label>.patch`), which the Health block's `Salvaged patches:` line names; review it before `git apply`.
- **Structured output.** A complete schema-valid JSON object or array returned as the final text skips repairs (`structured_salvaged`). The engine also checks for embedded answers after repairs. If recovery fails, `WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE` carries `details.excerpt`. A text agent whose final message is empty is asked once more, then returns `""` (`empty_result`): treat `""` as no answer.

## Provider limits

- A provider usage window stops a synchronous run from starting agents: later `agent()` calls reject with `WORKFLOW_PROVIDER_USAGE_LIMIT` (a `null` slot in `parallel`) and the Health block names when to resume; a background run pauses instead.
- Every run in the pi process shares one agent cap (`PI_WORKFLOW_GLOBAL_CONCURRENCY`), so runs side by side wait for each other; retries and rate-limit cooldowns are automatic.

## Edits in worktrees

Give `isolation: "worktree"` only to agents that edit files. The agent runs in a disposable git worktree, and `agent()` resolves to `{ result, patch, changed, baselineOid }`: `result` is the usual text or schema object, `patch` is its `git diff`, `changed` says whether it touched anything. The user's checkout is never modified; return the patches so the host can review and apply them. It requires the workflow `cwd` to be inside a git work tree.

## Diagnose a run

- Every result, failure and background delivery opens with a Health block; read it before the result, since a run that returned can still have lost coverage. Its lines name their own fixes, and `workflow_runs status <runId>` shows it again. It names up to five failed agents; only the Record (`<runId>.run.json`) lists every agent's status and error code. Errors name the script line they came from (`at script line N`).
- A failed or degraded run ends with a `Next:` line, the exact recovery call. First do what it and the lines before it ask; pass `args` only when it names them (a resume reuses the args the run kept), and `resumeTrust` only with the user's consent. `Replayable:` says what a resume would replay.
- Row codes: `script` is a bug in the script, `stopped` means the run stopped or paused under it, and the `WORKFLOW_*` codes name their cause.

## Resume

- Every result names its run ID. Pass `resumeFromRunId: "<run id>"` to the tool to replay completed agent calls whose prompt, options, and execution identity still match; the rest run live.
- Isolated agents and tool-free agents (`tools: []`, no `toolHints` or `skills`, and, unless `skills: []` is passed, no skill opt-in phrase such as `/skill:x`, `use the x skill` or `skills: ...` anywhere in the prompt, whether or not it names an installed skill) replay by default. Give synthesis, judge, and gap-analysis agents `tools: []`, and `skills: []` when their prompt embeds other agents' output: they replay, and cost less. Give advisory agents whose inputs are Git-visible `resume: "read-only"`, but not one that reads ignored files, services, or the clock. `resume: "off"` forces a live call. Give repeated identical calls a distinct `cacheKey`, such as `` `verify:${finding.id}` ``.
- Other shared agents are journaled unverified: they replay only with `resumeTrust: "unchanged-workspace"`, and only while the workspace is unchanged since that run ended (in a Git work tree without tracked symbolic links or submodules). Set it only when the user accepts reusing results the engine cannot verify. Without it, a synthesis built from their results usually reruns too, because its prompt changes.

```js
const reviews = (await api.parallel(files.map((file) => () =>
  api.agent(`Review ${file} for defects.`, { label: `review:${file}`, phase: "Find", profile: "medium", tools: ["read", "grep"], resume: "read-only", schema: Findings }),
))).filter((review) => review !== null);
return api.agent(`Merge these reviews into one report: ${JSON.stringify(reviews)}`, { label: "synthesize", profile: "medium", tools: [], skills: [] });
```

- To iterate on an inline run, edit the persisted script its result names (`.pi/.workflow-runs/<runId>.script.js`) in place, then call the tool with `scriptPath` set to that file and `resumeFromRunId`. That accepts the edits as `resumeEditedWorkflow` does, with no flag or consent step: unchanged replayable calls are reused and edited or new ones run live. Edit that file, not a copy: it is excluded from the repository fingerprint, while editing any other copy in the repository, or a saved `.pi/workflows` script, changes repository state, so every shared `read-only` call reruns live. Pass `resumeEditedWorkflow: true` yourself, for a `script` or `name` resume, only when the user accepts reusing unchanged calls after an edit.

## Run modes

- `background: true` only when the user wants the run to continue after this tool call, or under sticky Dynamax for an independent long-running phase; the tool returns a run ID and the result arrives later as a message that opens with the run's Health block and names its record and journal (and script, for an inline run). Under Dynamax that message carries the full result (as the record keeps it, so redacted keys such as `message` read `"[redacted]"`) or error and starts a new turn, so you wake to read it and choose the next step; that turn continues the same Dynamax request and draws on its `+N` pool. Otherwise it arrives silently for the next turn with only the summary; `workflow_runs status <runId>` returns its result (pass `inputFromRun` to hand a cut value to another workflow). `autoResumeOnUsageLimit: true` only for such a background run when the user wants bounded automatic continuation after a provider usage window.
- Give background runs whose results you need together the same `wakeGroup` label (letters, digits, `.`, `_`, `:`, `-`): each member's completion arrives silently as a short notice (state, Health line, summary) until the last one settles, whose message carries every member's full result, Health block and next steps and wakes you once. A start receipt and a waking message end with `Still running in this session:` lines; before acting on one run's result, check whether the others matter, and `wait` on them with `workflow_runs` if they do.
- Check runs with `workflow_runs`, not their files: `list` (run IDs), `status` (a run's health and outcome, and a finished run's result and resume call; the result only when it reached this session), `wait` (until it settles or, with `until: "phase"`, its phase changes), `stop` (a background run this session started, only when the user asks or it is clearly mis-scoped).

## Save a reusable workflow

When a script is worth keeping, write it to `.pi/workflows/<name>.js` with the same contract (pure-literal `meta`, one default export, no imports, injected `Type`). Saved workflows are discovered by name, so later runs can use `name: "<name>"` or `/workflow <name>`; `scriptPath: ".pi/workflows/<name>.js"` runs the file directly. The file is read again on every run by name, so a script saved or edited this session runs with its current content right away, but it appears in the `<workflows>` catalog only from the next session.
