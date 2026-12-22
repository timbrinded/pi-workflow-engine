# AGENTS.md — pi-workflow-engine

Guidance for working in this repo. Read the "Critical non-obvious facts" before editing.

## What this repo is

A **pi extension** with canonical entrypoint `.pi/extensions/pi-workflow-engine/index.ts` that adds a multi-agent **workflow engine**: workflows authored in TypeScript fan out to many subagents, pass validated structured data between stages, and synthesise a result. Distributed as a pi package — install with `pi install git:github.com/timbrinded/pi-workflow-engine`.

## What pi is

`pi` is a terminal coding agent (CLI/TUI) by Earendil Inc., shipped as the npm package `@earendil-works/pi-coding-agent` and run via bun. Open and extensible. The bundled binary embeds its sibling packages: `@earendil-works/pi-ai` (models/providers), `@earendil-works/pi-agent-core` (the agent loop), `@earendil-works/pi-tui` (terminal UI), and `typebox` (schemas). Docs: https://pi.dev/docs/latest — key pages: `extensions`, `sdk`, `packages`.

## What a pi extension / package is

- **Extension**: a TypeScript module loaded at startup via [jiti] (no build step). It default-exports a factory `export default function (pi: ExtensionAPI) { ... }` that can `pi.registerTool(...)`, `pi.registerCommand(name, ...)`, subscribe to lifecycle events via `pi.on(...)`, and drive the TUI via `ctx.ui`. The SDK's `createAgentSession(...)` lets an extension spawn its own in-process agent sessions — this engine is built on that.
- **Package**: a repo whose `package.json` has a `"pi"` manifest declaring resources (`extensions`, `skills`, `prompts`, `themes`). Installed with `pi install <source>`; git sources pin to a ref. Include `keywords: ["pi-package"]` for the pi.dev gallery.

## What this extension does

`.pi/extensions/pi-workflow-engine/index.ts` registers these surfaces:
- `/workflow <name> [args]` — slash command to run a saved workflow.
- `/refactor [--review-only] [target]` — shortcut for `/workflow refactor`. Applies cleanup edits by default.
- `/workflow:inspector [last]` — opens the live or most recently completed workflow inspector.
- `/workflow:results` — reopens the most recent code-review findings without rerunning the workflow.
- `/workflow:runs` — browses recent durable project runs and their lifecycle actions (inspect, stop, resume, restart).
- `/workflow:models` — inspects and sets the `small`/`medium`/`big` model routes.
- `/workflow:size [small|medium|large|off]` — the workflow size guideline line in the `<workflows>` prompt section (a prompt hint only; `maxAgents` stays the hard cap).
- `/workflow:dynamax [on|off|status]` (no argument toggles sticky mode) plus the literal `dynamax` token — opt-in signals for host-agent workflow orchestration. A standalone `+500k`-style token in a typed prompt sets that turn's shared workflow output-token pool.
- configurable inspector and results shortcuts (defaults `ctrl+shift+m` / `ctrl+shift+r`).
- a `workflow` tool — lets the host agent run a saved workflow by `name` or a one-off inline workflow by `script` (or a script file by `scriptPath`) mid-conversation. Run params: `background` (+ `wakeGroup`: members wake the host once, when the last settles), `inputFromRun` (earlier runs' results as `api.fromRuns`), `validateOnly` (compile and lint only: no record, agent or budget), and `resumeFromRunId` (+ `resumeTrust: "unchanged-workspace"`).
- a `workflow_runs` tool — the host's `list` / `status` / `wait` / `stop` over its runs (`src/workflow-runs-tool.ts`).

A **workflow** (`.pi/extensions/pi-workflow-engine/workflows/*.ts`) exports `meta` + a default `async (api) => result`. The injected `api`:
- `agent(prompt, { schema?, profile?, model?, thinkingLevel?, tools?, label?, phase?, maxOutputTokens?, reserve? })` — runs one subagent; with a typebox `schema` it returns validated structured data, else final text.
- `budget` (`total`, live `spent()` / `remaining()`, `reserve(n)` for `reserve: true` agents) and `fromRuns` (the `inputFromRun` results by run id).
- `parallel(thunks)` — concurrent barrier; recoverable failures become `null` slots and survivors continue.
- `pipeline(items, ...stages)` — each item through all stages independently; recoverable item failures become `null`, with no barrier between stages.
- `classify(context, opts?)` — answers typed questions about JSON state with a pi classifier model (no chat session).
- `phase(title)` / `log(msg)` — drive the live progress tree.

Example: `.pi/extensions/pi-workflow-engine/workflows/code-review.ts` — Scope → per-angle Find → independent Verify → Synthesize.

## Architecture / key files

- `.pi/extensions/pi-workflow-engine/index.ts` — canonical pi extension entry; registers workflow commands and shortcuts, the `workflow` tool, and result rendering.
- `.pi/extensions/pi-workflow-engine/src/agent-runner.ts` — per-`agent()` orchestration around each subagent session: profile/model resolution, budget, limits, replay, and retries.
- `.pi/extensions/pi-workflow-engine/src/agent-session.ts` — **the bridge**. Builds each subagent's in-process pi session (`SessionManager.inMemory`). Structured output = one **terminating tool** (`final_answer`) whose `parameters` IS the schema; pi validates the call, `execute` captures the args in a closure, `terminate: true` ends the turn. No event parsing.
- `.pi/extensions/pi-workflow-engine/src/concurrency.ts` — `Semaphore` (the run's concurrency cap, acquired inside every `agent()`), `parallel`, `pipeline`. `src/global-concurrency.ts` adds the process-wide agent cap across runs.
- `.pi/extensions/pi-workflow-engine/src/engine.ts` — `runResolvedWorkflow()` (what index.ts calls; `runWorkflow()` resolves options first) binds the primitives to one run (shared semaphore + progress tracker). The default concurrency comes from `defaultConcurrency()` in `src/options.ts`.
- `.pi/extensions/pi-workflow-engine/src/progress.ts` — live phase/agent tree via `ctx.ui.setWidget`; stderr breadcrumbs when headless.
- `.pi/extensions/pi-workflow-engine/src/discovery.ts` + `.pi/extensions/pi-workflow-engine/src/workflows.ts` — static registry (`BUILTIN_WORKFLOW_DEFINITIONS`) plus best-effort dynamic drop-in loading.
- `.pi/extensions/pi-workflow-engine/src/inline-workflow.ts` — inline workflow compiler (`script` string → `WorkflowModule`) with pure-literal `export const meta` extraction and injected Type schemas.
- `.pi/extensions/pi-workflow-engine/src/dynamax.ts` — `dynamax` trigger/sticky state and the `<dynamax>` system prompt section.
- `.pi/extensions/pi-workflow-engine/src/workflow-catalog.ts` — the `<workflows>` system prompt section (name, description, `whenToUse` per discovered workflow), cached per session.
- `skills/workflow-authoring/SKILL.md` — the host model's script-authoring reference. The `workflow` tool's `promptGuidelines` name it by path and stay short; put new authoring rules and patterns in the skill (its `js` examples must compile as inline workflows; a test checks).
- `.pi/extensions/pi-workflow-engine/src/host-tools.ts` — bridge that lets subagents call host MCP tools via `ctx.executeTool`.
- `.pi/extensions/pi-workflow-engine/src/classify.ts` — `api.classify()` over `ctx.modelRegistry.classify()`.
- `.pi/extensions/pi-workflow-engine/src/types.ts` — `WorkflowApi` / `WorkflowModule` / `AgentOptions` contracts.
- `.pi/extensions/pi-workflow-engine/src/budget.ts` — run budgets, `reserve`, and the `+N` turn pool (`SharedBudgetPool`).
- Run reporting: `run-diagnostics.ts` (warnings and counts a run collects), `run-health.ts` (the Health block), `error-codes.ts`, `script-error-location.ts` (script line of a failure), `authoring-warnings.ts`, `workflow-ledger.ts` (post-compaction run list), `workflow-capacity.ts` / `workflow-preflight.ts` (what a run can do; `validateOnly`).
- Run lifecycle: `background-workflows.ts` (background runs, wake groups, deliveries), `workflow-run-controller.ts` (`/workflow:runs` actions, automatic usage-limit resume), `workflow-run-args.ts` (`<runId>.args.json`), `workflow-run-inputs.ts` (`inputFromRun`), `workflow-inspections.ts` / `session-workflow-runs.ts` (a session's live and delivered runs).
- Resume: `resume-trust.ts`, `resume-accounting.ts` (why each call replayed or ran live), `agent-replay.ts`, `journal.ts`.
- Execution limits: `agent-lifecycle.ts` (wrap-up, idle, loops), `runaway-watch.ts` (the runaway-loop stop), `agent-output-limit.ts`, `agent-salvage.ts` (failed isolated agents' patches), `provider-cooldown.ts`, `workflow-call-scope.ts` (when a script sees its calls settle; orphaned calls), `script-rejections.ts` (what a script rejects without awaiting).

## Critical non-obvious facts (read before editing)

- **Core deps belong in `peerDependencies: "*"`, not `dependencies`/`devDependencies`.** pi bundles `@earendil-works/{pi-ai,pi-agent-core,pi-coding-agent,pi-tui}` and `typebox`. Local `node_modules` copies exist only so TypeScript 7 (`tsc`) has types.
- **At runtime, pi resolves those bare imports to its bundled copies via jiti `virtualModules`** (bun-binary mode: `virtualModules` + `tryNative:false`), intercepting before `node_modules` — so there is no dual-package hazard regardless of what's installed locally.
- **`jiti` is NOT a virtual module.** A dynamically `import()`-ed drop-in workflow may resolve a *different* `typebox` than pi's bundled one, breaking schema validation. **Therefore guaranteed workflows must be statically imported and registered in `.pi/extensions/pi-workflow-engine/src/workflows.ts`** (they ride pi's jiti and share its typebox). Dynamic discovery is best-effort only. Saved `.js` scripts (`.pi/workflows/`, `<agentDir>/workflows/`) avoid the hazard because they compile like inline scripts; their `file` source is `selfContained`, so resume trusts the content fingerprint instead of re-hashing a source tree. Load a project's scripts only when `ctx.isProjectTrusted()`.
- **Inline workflow scripts must never use `import`/dynamic `import()`.** They compile in-process via `AsyncFunction` and receive the extension's injected Type value so `agent({ schema })` preserves pi's bundled TypeBox identity. The `export const meta` block must stay a pure literal so metadata can be validated before untrusted code runs.
- **Run records never hold prompts; an inline run's script and a run's args live beside its record.** `<runId>.run.json` is redacted by design, so the script is written to `<runId>.script.js` and the args to `<runId>.args.json` (mode 0600), and the record keeps only a reference or digest. Its health is fixed vocabulary only (counts, error codes, script line numbers, timing), never an error message, agent text or excerpt: those reach the transcript alone (`src/run-health.ts`). Create `.pi/.workflow-runs/` through `ensureWorkflowRunsDir()` (`src/journal.ts`), which adds the `*` `.gitignore` user projects do not have.
- **Inline workflow bodies must execute in the same VM as the extension.** `agent()` closes over live `RunContext` handles (`Semaphore`, `ProgressTracker`, model registry, abort signal); subprocess/stdin execution cannot access those handles without building a second orchestration system.
- **`/workflow:runs` relaunches a record only with a valid seal.** `.pi/.workflow-runs/` lives in the project, so a cloned repo can ship a forged `<id>.run.json` plus `<id>.script.js`, a record naming a `.pi/workflows` script it also ships, or a record and journal for a registered workflow the user has installed. The engine stores `scriptSeal` = HMAC-SHA256 of `runId + "\0" + sourceFingerprint`, or with args `"v2:" + runId + "\0" + sourceFingerprint + "\0" + argsDigest`, under the per-install key `<agentDir>/workflow-run-seal.key` (`src/workflow-run-seal.ts`); relaunch verifies the seal of every record, a registered workflow's included, before reading its script, journal or args, then requires the script's fingerprint (the persisted copy for an inline run, the resolved file for a saved script) to match the record. Read an inline run's script through `readSealedWorkflowRunScript()` (`src/workflow-run-store.ts`), which does both, and build every seal check's input with `workflowRunSealInput()`. Never run a persisted script or reuse persisted args on a record's say-so without that check, never change a seal input without a new version prefix, and never write the key into the project. Every run with a verifiable source is sealed, and the `workflow` tool resumes only a run whose seal verifies or whose result reached the session, refusing a second resume of a paused, failed or stopped run as `/workflow:runs` does (`checkWorkflowRunResume` in `src/workflow-run-resume.ts`), except that a queued or running resume blocks only while it executes in this process: a record cannot say, since a sync run cut off with its process keeps `running`. The host follows `workflow_runs`' `Next:` calls, so it names a resume call only under the same rule (`isOwnWorkflowRun`), and a recovery hint leaves out args only once `readSealedWorkflowRunArgs()` verifies them, never on a record's seal fields alone.
- **Journal entries are verified or unverified.** A verified entry binds the repository state its call observed and replays on any resume while that state holds. An unverified one (`replay: "unverified"`, no repository identity) replays only when the resume asked for `resumeTrust: "unchanged-workspace"` and the workspace matches the resumed run's end-of-run fingerprint (`src/resume-trust.ts`). Agent limit and budget options (`maxOutputTokens`, `reserve`, `timeoutMs`, `maxTurns`, `label`, `phase`) stay out of `captureAgentCallHash` (`src/journal.ts`): they do not change what a call does, so raising one must not make a resume miss.
- **Subagents are SDK sessions, so pi's built-in extensions (codemode, MCP, tool_search) do not load in them.** Codemode is registered per agent only when its `tools` allowlist names it; MCP tools reach subagents only through `host-tools.ts`, which needs `ctx.executeTool`. That exists only on the context of a running tool call, so only synchronous `workflow` tool runs get the bridge, never `/workflow` commands or background runs. On pi 1.10+, `host-tools.ts` waits for pending MCP namespaces per agent before slot acquisition. Keep the up-front `reachesTools` policy in `src/workflow-tool-request.ts` for older hosts and `validateOnly`.
- **Pi 1.4+ queues codemode workers across sessions.** Use the native queue and preserve parallel execution. On earlier hosts `src/codemode-slots.ts` takes one of two slots in `tool_call`. Keep `runToolCallsSequentially` paired with that fallback because parallel execution runs every call's hook before starting any call. Three scripts in one message could otherwise deadlock.
- **Change the host prompt through `systemPromptOptions`, not by returning `systemPrompt` from `before_agent_start`.** A returned prompt forces pi to replace the whole prompt head; a section edit is appended as a patch and keeps the provider's prompt cache. Keep a standing section's text identical across turns (the `<workflows>` catalog is built once per session for this), and finish every section add with `appendSectionToForcedPrompt()` (`src/prompt-sections.ts`), which covers an earlier extension having forced the prompt.
- **Extend a subagent's system prompt with `appendSystemPromptOverride`, never `appendSystemPrompt`.** Passing `appendSystemPrompt` in `resourceLoaderOptions` replaces pi's discovery of the user's `APPEND_SYSTEM.md`. The system prompt is part of resume identity, so any edit to that text makes every earlier journal miss once.
- **Never call `session.setAutoRetryEnabled()` on a subagent.** In pi it is not session-scoped: it writes `retry.enabled` to the user's global `~/.pi/agent/settings.json`, changing retry for the host and every later session. Subagents inherit pi's in-session turn retry; `raiseSubagentTurnRetries` (`src/agent-session.ts`) raises its count only through `applyOverrides` on each subagent's own fresh `SettingsManager`, an in-memory override never written to disk. `agentRetries` is the outer whole-agent restart.
- **An agent takes its run's semaphore slot first, then the process-wide slot (`runInGlobalSlot`).** Every run acquires in that order, so none can deadlock, and an agent queued behind its own run's cap holds no global slot.
- **Calls a script leaves running are aborted per scope, not by failing the run.** When a workflow's or sub-workflow's script settles, `WorkflowCallScope` (`src/workflow-call-scope.ts`) aborts that scope's still-running calls with `WorkflowOrphanedCallError`, drains them briefly so their usage is recorded, and the run keeps its outcome with an `orphaned_call` warning.
- **`WorkflowCallScope` alone decides when, and whether, a script sees a call settle.** Every script-visible call goes through its `call`, `subWorkflow` or `fanOut` (`src/workflow-call-scope.ts`); never hand a script a promise from anywhere else. (1) Once a scope is `closed` (its script settled while the run went on) nothing settles for the script. Once it is `stopped` (the whole run stopped, or its parent closed or stopped) its calls reject, so its `catch` and `finally` blocks run, until it has made `CALLS_AFTER_STOP` more or its run ended `CALLS_AFTER_END_MS` ago; then it is parked and its next call never settles. The engine races only the top-level script against the stop (`untilAborted`), and `close({ script })` gives a stopped script up to two seconds to end. (2) A failure, or a call that started no agent, reaches the script only after a turn of the event loop, so no loop can starve it. (3) `RunawayWatch` (`src/runaway-watch.ts`) counts the calls that started no agent, and only `noteAdmission()` (a live admission, which the agent limit bounds) resets it: a replay does not, since one journal entry replays any number of times. Each fan-out slot is a call chain of its own, starting at 0, and only a chain that reaches the limit by itself is a loop; everything else counts toward the run's total. A sub-workflow whose own scope aborted while the run carries on is not `stopped`: it is never parked, so its script ends.
- **A script's own promises can reject with nothing awaiting them, and only a process-level listener can catch that.** Node ends the process on an unhandled rejection, and the engine cannot see a promise a script derives from a call (`async` helper, `.then`, `forEach(async ...)`). So the first run installs one `unhandledRejection` listener for the life of the process (`src/script-rejections.ts`), kept on `globalThis` because `/reload` loads the module again. Scripts run inside its `AsyncLocalStorage`, agents and classifiers outside it (`runOutsideScript`), and a rejection without an owner is rethrown, so it still ends the process as it would without the extension. Bun reports rejections without their async context, so errors handed to scripts are remembered too (`markDelivered`). Give scripts `scriptSignal()`, never a raw `AbortSignal`: a promise rejected from an outer abort listener has no owner.
- **Keep the async stack from a call to the script line that awaited it.** Script errors are located by it. Never put a `.then` bridge or race between a sub-workflow's script and its parent, and never add a second reaction to a promise a script gets before it is about to reject: V8 follows a promise only while it has one reaction, and pi runs on Node while the tests run on Bun. `tests/script-loops.test.ts` runs its scenarios on Node for this.
- **The compiler's lint rejects `Promise.all` / `allSettled` / `race` over `agent()` or `workflow()`** (`lintWorkflowScript`, `src/inline-workflow.ts`): the engine cannot see such a fan-out. Scripts use `api.parallel` / `api.pipeline`, whose recoverable failures become `null` slots.
- **A `+N` turn pool is one live `SharedBudgetPool` shared by every run of the turn, sync or background.** Each run attaches as it starts, counts its live output against the pool, and settles once as it ends, whatever the outcome; a run's budget is a view on the pool, and `reserve` carves only from that run's own headroom. Nothing holds a share of the pool for a run, so the `workflow` tool has no `executionMode: "sequential"`: overlapping runs stop together where the pool does, the overshoot bounded by what each agent running then spends on the turn that crossed it and on its answer. A record keeps only `turnPool: { id, total }`; after a restart the pool is rebuilt from the output its runs' records kept (`restoreTurnPool`, `src/background-workflows.ts`).
- **Set `profile` per `agent()` stage.** Use `small`, `medium`, or `big` so users can centrally configure exact model/effort routes; reserve `model` and `thinkingLevel` for intentional per-call overrides.
- **`pi install` runs `npm install`** (not bun). `bun.lock` is for local dev only.
- Never bundle the core packages. Never use `as any` — use typebox `Static<>` and structural narrowing.

## Local development

```bash
bun install            # installs peers + devDeps (TypeScript 7, @types/node) for typecheck
bun run typecheck      # tsc --noEmit — must be clean before commit
bun run test           # no-LLM test suite via Bun's built-in test runner
bun run test:smoke     # optional focused discovery smoke
pi -e .                                      # load this package manifest/entrypoint ephemerally
```

Add a workflow: create `.pi/extensions/pi-workflow-engine/workflows/<name>.ts`, import it in `.pi/extensions/pi-workflow-engine/src/workflows.ts`, and add a `defineBuiltinWorkflow(mod, "<name>.ts")` entry to `BUILTIN_WORKFLOW_DEFINITIONS`. Customise review lenses via the `ANGLES` array in `.pi/extensions/pi-workflow-engine/workflows/code-review.ts`.

## How to make a release

This package ships through **three channels that must stay in lockstep**: the npm package (`npm publish`), a git **tag**, and a **GitHub Release**. `pi install git:…@vX.Y.Z` pins to the tag; `pi update` reconciles a clone to its ref. A release is only "done" when `package.json`, the git tag, npm's `latest` dist-tag, and the GitHub Release all read the same `vX.Y.Z`.

1. `bun run typecheck` and `bun run test` pass; all changes committed.
2. Bump `version` in `package.json` (semver).
3. `git commit -am "chore(release): vX.Y.Z"`
4. `git tag -a vX.Y.Z -m "vX.Y.Z"`
5. `git push origin master --follow-tags`
6. `npm publish` (runs the `prepublishOnly` typecheck). Confirm with `npm view pi-workflow-engine version`.
7. **Write release notes and publish the GitHub Release — mandatory, not optional.** Seed a bullet list from the commit range, curate it (group feat/fix/chore; drop noise like `rollback:`/scaffolding commits), then publish:
   ```bash
   git log --pretty='- %s' v<prev>..vX.Y.Z   # seed the notes
   gh release create vX.Y.Z --title vX.Y.Z --notes-file <notes.md>   # or --notes "…"
   ```
   **Do not use `--generate-notes`.** It only summarises merged PRs; this repo commits directly to `master`, so it yields nothing but a bare "Full Changelog" link (why v0.1.0–v0.2.0 read as empty). The notes must describe what changed in human terms.

**Consistency check before calling it done** — all four must match `vX.Y.Z`:
`package.json` version · `git tag -l | sort -V | tail -1` · `npm view pi-workflow-engine version` · `gh release view vX.Y.Z`.

Users pin a release with `pi install git:github.com/timbrinded/pi-workflow-engine@vX.Y.Z`; existing users run `pi update`.
