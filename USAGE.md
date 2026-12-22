# Usage

`pi-workflow-engine` adds zero-dependency Dynamax workflows to pi: opt into live, parallel subagents for the tasks that need a custom investigation instead of one long prompt. Most users only need these surfaces:

This release requires **pi 1.0.0 or newer**. pi remains host-provided rather
than bundled by this package, and the extension rejects older runtimes at load
time with an update message.

- `/workflow <name> [args]` to run a saved workflow directly.
- `/workflow:*` commands for related actions such as inspector reopening and Dynamax control.
- `dynamax` as a literal one-shot opt-in token when you want the host agent to author a one-off inline workflow for investigation/review.

## Run a workflow

From inside a repo:

```text
/workflow code-review
/workflow code-review HEAD~3
/refactor --review-only src/
/workflow diagnose "typecheck fails after the schema change"
/workflow perf-review "workflow startup latency"
/workflow research "Compare the current Node.js and Bun test-runner watch modes; prefer official docs"
```

[`/refactor`](#simplify-a-diff) edits the working tree by default. Add `--review-only` for a read-only review. Saved or inline workflows can opt individual agents into disposable git worktrees when they need reviewable patches.

Useful flags:

```text
/workflow code-review --inspect          # show the live inspector while the run is active
/workflow:inspector                      # open the current or last workflow inspector
/workflow code-review --result-viewer    # explicitly open the findings viewer
/workflow code-review --review-viewer    # alias for --result-viewer
/workflow:results                        # reopen the latest code-review findings without rerunning
/workflow code-review --concurrency=4    # cap concurrent subagents
/workflow code-review --max-agents=20    # cap total live agent calls in the run
/workflow code-review --agent-timeout-ms=600000 # abort one live agent after 10 minutes
/workflow code-review --agent-retries=2  # restart agents whose in-session retries are exhausted
/workflow code-review --budget=50000     # output-token ceiling for subagents
/workflow code-review --resume <run-id>  # replay matching completed agent calls
/workflow code-review --resume <run-id> --resume-edited # reuse unchanged calls after a workflow edit
/workflow code-review --refresh          # reload .ts drop-ins (saved .js scripts are always reread)
/workflow:runs                           # browse recent durable project runs
/workflow:inspector <run-id>             # inspect one run: live while it runs in this session, else its record
/workflow:models                         # inspect small/medium/big model routes
/workflow:size                           # show or set the workflow size guideline
```

## Workflow model profiles

Workflow authors can route a stage through `profile: "small"`, `"medium"`, or
`"big"` without hard-coding a provider. Inspect the effective routes with:

```text
/workflow:models
/workflow:models set small openai/gpt-5-mini low
/workflow:models set medium anthropic/claude-sonnet-4-5 medium --project
/workflow:models clear medium --project
```

`set` and `clear` use the user scope unless `--project` is present. User profiles
live at `~/.pi/agent/workflow-models.json`; project profiles live at
`<project>/.pi/workflow-models.json` and override the user file one profile at a
time. A minimal file is:

```json
{
  "profiles": {
    "small": {
      "model": "openai/gpt-5-mini",
      "thinkingLevel": "low"
    },
    "big": {
      "model": "anthropic/claude-opus-4-5"
    }
  }
}
```

Models must be exact `provider/model` identities already available to pi. The
file accepts only `model` and optional `thinkingLevel`; provider credentials and
secrets stay in pi's provider configuration. The engine never ranks models by
price, model-name substrings, or assumed capability.

Routing is resolved per field: an agent's explicit `model` or `thinkingLevel`
wins, then its requested profile, then the profile of its declared phase, then
host inheritance. A phase profile comes from `meta.phases` (`{ title, profile }`)
and applies only to an agent that passes that title as its `phase` option and
sets neither `model` nor `profile`; the global `phase()` call never selects one,
because concurrent branches share it. A configured profile
without `thinkingLevel` inherits the host effort. An entirely unconfigured tier
uses the host model and the built-in bounded effort for that tier (`low`,
`medium`, or `high` respectively); `/workflow:models` labels that route as a host
fallback. Invalid JSON, unknown fields, malformed identities, and configured
models missing from pi's registry fail with the config path and a corrective
command instead of selecting another model.

`set` and `clear` also rebuild the current session's `<workflows>` catalog once,
so its [capacity line](#workflow-capacity-line) names the new route; showing the
routes changes nothing.

## Built-in workflows

| Name | Purpose |
| --- | --- |
| `code-review` | Reviews a PR, branch diff, ref range, or focus area. |
| `refactor` | Reviews the current diff and applies cleanup edits unless you pass `--review-only`. |
| `diagnose` | Investigates a bug, failing command, or regression. |
| `perf-review` | Reviews a slow path or performance concern. |
| `research` | Gathers current external evidence, independently verifies claims, and returns a cited synthesis. |

`code-review` auto-detects a diff when you do not pass args. If there is an open GitHub PR for the current branch, it uses the cumulative PR diff; otherwise it falls back to branch-vs-main/master or `HEAD~1`. Per-commit `gh pr diff --patch` input is rejected because it can surface superseded code. If diff capture fails, the review fails instead of returning an empty report or "no findings."

### Simplify a diff

**`/refactor` edits the working tree by default.** Add `--review-only` to
receive findings without edits. The same workflow is available as
`/workflow refactor` and through the `workflow` tool with `name: "refactor"`.

```text
/refactor
/refactor --review-only
/refactor src/parser.ts
/refactor --review-only main
/refactor --review-only 123
```

The workflow compares HEAD with its upstream, falling back to `main...HEAD` and
then the last commit. It includes staged and unstaged changes from
`git diff HEAD`. Stage new files to include them. A path narrows both diffs.
A branch supplies the comparison base. A PR number selects the cumulative
GitHub diff. To apply fixes to a PR, check out its head first.

Four reviewers inspect the same diff independently. They look for existing
helpers to reuse, simpler equivalents, wasted work and fixes at the wrong
level of abstraction (altitude). Use `code-review` for correctness bugs.

- **Default** — One editor merges overlapping findings, applies behaviour-preserving
  fixes and summarises the edits and skips. A failed reviewer stops the run
  before editing. Review the unstaged changes with `git diff` and run the
  relevant tests.
- **`--review-only`** — The workflow returns each proposed change with its
  file, line and concrete cost. Reviewers can read and search files. No editor
  runs. The engine still records the run under `.pi/.workflow-runs/`.

All agents use the [`big` profile](#workflow-model-profiles). To select
GPT-6.3 Astra when your provider offers it, run
`/workflow:models set big openai/gpt-6.3-astra high --project`.
This setting also affects other workflows that use `big`.

If the remaining agent limit cannot fit five calls (four in review-only mode),
one agent covers all four angles and the summary identifies the single pass.
`--review-only` still prevents edits. `--concurrency` alone limits how many
reviewers run at once.

### External research capabilities

`research` requires at least one installed pi tool whose metadata identifies it
as external web search, browsing, or HTTP(S) page extraction. Local grep/find
tools do not satisfy this check. The workflow does not bundle a scraper or a
paid API; install or enable the web capability you prefer, then restart or
reload pi so subagent sessions can see it. An MCP web search server also
qualifies when the host agent runs `research` through the `workflow` tool,
because only those runs can reach the host's MCP tools.

The workflow bounds decomposition to four lanes and verification to twelve
claims, while the engine's concurrency, total-agent, timeout, cancellation, and
token-budget limits still apply. When gatherers find more than twelve distinct
claims, the most important are verified, and both the run log and the report's
limitations say how many lower-priority claims the cap left unverified. Gatherers retain direct page
titles and URLs; search-results URLs are rejected, sources are canonicalized and
deduplicated, and separate verifier agents classify claims as supported,
conflicting, uncertain, inferred, or rejected before synthesis. External
research calls use `resume: "off"` because live web evidence, time, and service
state are outside the journal's deterministic replay surface.

## Use Dynamax for custom workflows

Use `dynamax` when the built-in workflows are not specific enough and you want the main pi agent to author a temporary workflow for the current question. It is the fastest path from "this needs multiple angles" to a live fan-out, verifier pass, and synthesized result.

Interactive shortcut: run `/workflow` with no arguments, choose `+ author a one-off workflow` (the last row, below the registered workflows), and type a brief. Escape closes the picker without running anything. pi will send that brief back to the host agent as a `dynamax` request so it can author and run an inline workflow with the `workflow` tool's `script` argument.

That inline workflow should investigate, fan out, verify, and summarize. It is **not** where code edits happen. If you want changes made, use the workflow result as evidence and then ask pi to edit separately.

One-off examples:

```text
dynamax author an inline workflow to investigate why typecheck is failing
dynamax create a one-off workflow to compare the parser and tests before we change code
dynamax use parallel agents to review this design and report the risks
```

Sticky mode and inspector shortcut:

```text
/workflow:dynamax          # toggle sticky mode
/workflow:dynamax on
/workflow:dynamax off
/workflow:dynamax status
```

The workflow inspector and code-review results viewer are also registered as first-class shortcuts shown by `/hotkeys`. The defaults are `ctrl+shift+m` for the inspector and `ctrl+shift+r` for the latest review results. `ctrl+o` is intentionally not used because pi already uses it for tool-output expansion and tree filtering.

When only the literal `dynamax` token is used, the opt-in is one-shot: the next agent run receives a `<dynamax>` system prompt section that permits the workflow tool (pi appends it as a section patch, so the cached prompt head is kept), stays visibly active for that run, then clears after the run ends. When `/workflow:dynamax on` (or `/workflow:dynamax` while sticky mode is off) is used, the opt-in is sticky for the current pi session until `/workflow:dynamax off` (or `/workflow:dynamax` again). Sticky mode is a standing default rather than a one-request permission: its `<dynamax>` section tells the host agent to orchestrate every substantive task with the workflow tool, scouting inline first and then running one single-phase workflow per phase (understand, design, implement, review), reading each result before choosing the next, and to work without a workflow only for conversational turns and trivial or already-verified edits. It also lets the host agent run an independent long-running phase in the background, since its completion wakes the agent. It applies to every run in the session, including runs that a custom message starts, such as a background workflow waking the agent; a one-shot is consumed only by the user prompt that carried it. The footer status states the mode compactly: `◆ dynamax` while sticky, `◆ dynamax · next prompt` while a one-shot waits for its prompt, and `◆ dynamax · this turn` while that run is active; off mode clears it. A running workflow names itself in its own status next to it.

### Prompt editor cue

In TUI mode, every standalone `dynamax` token receives one bounded
moving-shine sweep, then remains as a static multi-colour cue. Longer identifiers
such as `notdynamax`, `dynamaxing`, and `dynamax_mode` are deliberately left
alone. The cue affects rendering only; one-shot and sticky activation semantics
are unchanged.

The default effect is `shine`. Set `PI_DYNAMAX_EFFECT=static` for a motionless
cue or `PI_DYNAMAX_EFFECT=off` to disable it. A non-empty `NO_COLOR` also
disables the default cue; an explicit `PI_DYNAMAX_EFFECT` value takes precedence.

The implementation follows pi's [official `CustomEditor`
pattern](https://pi.dev/docs/latest/extensions#custom-editor): it decorates only
the editor's rendered lines, retaining the wrapped editor's input, cursor,
deletion, paste, multiline, undo, completion, IME, and app-keybinding behavior.

If an editor extension is already registered, pi-workflow-engine composes its
factory and adds only the Dynamax render hook. If that editor cannot be
composed, an explicit warning is shown and pi's stock-compatible `CustomEditor`
is used so highlighting is never silently disabled. Pi editor registration is
still last-writer-wins; the previous editor is restored on shutdown only while
the Dynamax decorator still owns the registration.

When the host agent calls the `workflow` tool, the inspector stays closed so the agent's reply remains in view; the compact workflow widget shows the moving status above the editor. Press the inspector shortcut or run `/workflow:inspector` for the richer view of phases, agents, findings, and logs, live or after the run.

Configure either shortcut by creating `~/.pi/agent/extensions/pi-workflow-engine.json`:

```json
{
  "shortcuts": {
    "inspector": "ctrl+shift+x",
    "results": "ctrl+shift+y"
  }
}
```

Set either shortcut to `null` to disable it while keeping `/workflow:inspector` and `/workflow:results` available.

With Dynamax enabled, the host agent usually calls the `workflow` tool with `script`: a one-off inline workflow tailored to your prompt. It can still call a saved workflow by `name` when one already fits.

Every run that can call the `workflow` tool also carries a `<workflows>` system prompt section: the catalog of registered workflows, one line each with its name, `description`, and `whenToUse`, sorted by name. It is built once per pi session from workflow discovery and reused, so its text is identical on every turn and keeps the provider's prompt cache; start a new session or `/reload` to list workflows added since.

### Workflow capacity line

After the workflows, the catalog states what a run can do in this session, so the host agent sizes and routes a script before writing it:

```text
Workflow capacity: per run, at most 64 agents in all (maxAgents) and 8 at once (concurrency), each stopped after 30m; profiles small = openai/gpt-5-mini (low effort), medium = host model (medium effort), big = host model (high effort); api.classify available (openrouter/jev); worktree isolation available (git work tree); an agent() with no tools, toolHints or isolation gets pi's default tools, edit and write included, in the shared checkout.
```

The limits are the run defaults, environment overrides included. When `PI_WORKFLOW_GLOBAL_CONCURRENCY` is set below the run's concurrency, the line also names that process-wide cap (`8 at once (concurrency), but at most 3 at once across every workflow run in this pi process (PI_WORKFLOW_GLOBAL_CONCURRENCY)`), because only that many of a run's agents then run at once. A profile routed to the host model reads `host model`, never the model `/model` selected, so switching models leaves the cached text alone; `/workflow:models set` and `clear` rebuild it. Profile config that does not load is stated instead of the routes, because every run fails until it is fixed. The classifier and git work tree are checked when the catalog is built, and a check that cannot answer is left out rather than guessed. MCP tools connect lazily, so they are not listed here: a `validateOnly` call (see [Check a script without running it](#check-a-script-without-running-it)) reports which installed tools each `toolHints` category matches.

### Workflow size guideline

The catalog ends with one line telling the host agent how large to make each workflow it authors:

```text
/workflow:size                    # show the current guideline and where it comes from
/workflow:size small              # keep each authored workflow under 5 agents
/workflow:size medium             # under 10 agents (the default)
/workflow:size large --project    # under 25 agents, for this project only
/workflow:size off                # leave the line out
```

The line reads, for example, `Workflow size guideline: medium — keep each workflow script you author under 10 agents unless the user asks for more; registered workflows size their own stages, so run them without maxAgents unless the user sets a cap. The user changes this with /workflow:size.` The setting is stored like the model profiles: `~/.pi/agent/workflow-settings.json` for the user, overridden by `<project>/.pi/workflow-settings.json`; setting a size writes the user file unless `--project` is given. A minimal file is `{ "size": "small" }`. Changing it rebuilds the current session's catalog once.

The guideline only shapes what the host agent writes. The `maxAgents` run limit (default `64`, see [Runtime knobs](#runtime-knobs)) stays the separate hard cap: once a run has started that many live agents, further `agent()` calls fail with `WorkflowAgentLimitError`, whatever the guideline says.

### Adaptive multi-pass authoring

A single fan-out is still the default when it can answer the question. When the first pass may reveal gaps, conflicts, weak claims, or missing evidence, an inline workflow can inspect those intermediate results and commission only the follow-up work the LLM says is needed:

```ts
const firstPass = (await api.parallel(initialTasks)).filter((result) => result !== null);

const MAX_FOLLOW_UPS = 4;
const GapAnalysis = Type.Object({
  items: Type.Array(
    Type.Object({ question: Type.String(), reason: Type.String() }),
    { maxItems: MAX_FOLLOW_UPS },
  ),
});
const gaps = await api.agent(
  `Identify only material gaps that require another agent:\n${JSON.stringify(firstPass)}`,
  { schema: GapAnalysis, profile: "small", tools: [] },
);

const followUpItems = gaps?.items.slice(0, MAX_FOLLOW_UPS) ?? [];
const followUps = followUpItems.length
  ? (await api.parallel(
      followUpItems.map((item) => () =>
        api.agent(`Resolve this gap and cite evidence: ${JSON.stringify(item)}`, {
          profile: "small",
          tools: ["read", "grep", "find", "ls"],
        }),
      ),
    )).filter((result) => result !== null)
  : [];

return api.agent(
  `Synthesize the first pass and any follow-ups:\n${JSON.stringify({ firstPass, followUps })}`,
  { profile: "medium", tools: [] },
);
```

The structured gap-analysis result lets ordinary TypeScript decide whether a second pass exists. Put a hard `maxItems` bound on LLM-authored task lists and defensively slice before fan-out. Prefer conditionals and bounded loops over new iteration, quorum, graph, reduction, or retry primitives, and do not generate follow-up agents when the first pass is already sufficient.

## Workflow results

Workflow results are rendered in pi with:

- summary;
- ranked findings;
- locations and evidence;
- recommendations;
- next steps;
- run stats when available;
- workflow-level fresh-input, cache-read, cache-write, output, and cost totals gathered from subagent sessions when provider usage is available.

A synchronous `workflow` call reports subagent usage on its tool result. On pi 1.8 and newer, background and slash-command runs also contribute to `/session` when they settle, even if they fail. They record usage once per provider and model in the originating session. A model without pricing can show nonzero tokens and `$0.000` cost. The `--perf` flag measures internal timings separately.

Results, the inspector overview, the runs browser and the live widget header show usage in the compact form `↑34k ↓1.2k · $0.02` (input including cache, output, and cost when known); the footer status line carries no usage. The result text handed to the host agent keeps the full breakdown: providers with a complete breakdown show `fresh`, `cache read`, `cache write`, and `output` separately. Zero cache components are omitted. If a provider reports only some components, the summary labels mixed-run component totals with `≥` and preserves the provider's aggregate `total`; if it reports no components, the summary falls back to aggregate `tokens`. Costs are summed from provider session totals and are never inferred from local pricing. The host agent's `Usage:` line, in a result, a woken background delivery and `workflow_runs status`, also names the model mix, most-used first, and how many agents fell back to the host model because no `model`, `profile` or phase profile routed them: `... · agents 14 · models openai/gpt-5-mini ×12, anthropic/claude-opus-4-5 ×2 · 2 fell back to the host model (no model or profile)`.

During a run, a widget above the editor shows the workflow's progress bar, finished/total agents, elapsed time and usage; phases in chronological order, with finished phases collapsed to one line and the active phase listing its running, failed and done agents; the declared phases not reached yet; the workflow's counters; and the inspector shortcut. The footer status line reads `◆ review · Find 6/10 · 12s`. Use `--inspect` if you want a larger live view while the workflow is active, then `/workflow:inspector` if you want to bring the last completed inspector back up afterward.

The inspector has Overview, Agents, Findings, and Logs sections, plus Result for a retained run opened from `/workflow:runs`. Switch sections with `tab`/`shift+tab`, `←`/`→`, or `1`–`5`; move with `↑`/`↓` or `j`/`k`, jump with `g`/`G`, expand an agent or finding with `enter`, and close with `q` or `esc`. Expanded agents show the full error, last tool, model, and token usage.

While a run is live, `s` on the Agents tab skips the selected running agent: press it twice on the same agent (like stopping a run in the runs browser); the key is listed in the footer only while the selection can take it. Skipping aborts only that agent's session; the run and its sibling agents carry on. The skipped `agent()` call rejects with a recoverable `WorkflowAgentSkippedError` (code `WORKFLOW_AGENT_SKIPPED`), so `parallel()` and `pipeline()` turn it into a `null` slot while a direct `await` sees the error. A skipped agent is never restarted by `agentRetries` and never written to the replay journal, so a resumed run asks it again; the tokens it already spent still count toward usage and the budget. The widget, inspector and run record show the agent as `skipped`. Skipping works for a background run too when you open its live inspector with `/workflow:inspector` or the shortcut; a retained run opened from `/workflow:runs` is read-only. To show which agent to skip, a running agent whose session has done nothing for 2 minutes, or a tenth of its time limit if that is longer, reads `idle 6m` in the widget and the inspector (whose expanded view says how to skip it), and the widget footer then reads `inspect, s skips an idle agent`; `workflow_runs status` lists idle agents for the host agent. A running agent that waits outside its session reads what it waits for instead, because it is waiting, not stalled: `waiting for codemode slot` on pi versions before 1.4, and between whole-agent retries `waiting for retry backoff`, `waiting for provider cooldown`, or `waiting for agent slot`. Activity is tracked in memory only, never in the run record. Every run in the session stays live at once: `/workflow:inspector` and the shortcut open the newest run still going (else the last to finish), and `/workflow:inspector <run-id>` opens any run that is live in this session, synchronous or background, before falling back to its record.

### Run health

Every result the host agent reads opens with a Health block: a synchronous result, a failed run's error, and a background delivery. Its first line names every non-zero outcome, so a run that returned normally but lost coverage never reads as clean; a clean run reads `Health: 30/30 agents ok`.

```text
Health: 27/30 agents ok · 2 failed (WORKFLOW_AGENT_TIMEOUT ×1, WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE ×1) · 4 refused (budget) · 3 script errors · 5 null slots
- verify:db [Verify] WORKFLOW_AGENT_TIMEOUT: Workflow agent "verify:db" exceeded its 1800000ms duration limit.
- pipeline item index 3 stage 2 threw TypeError: Cannot read properties of undefined (reading 'map')
  at script line 41: const ids = found.findings.map((finding) => finding.id);
Replayable: 12 of 27 completed agent calls journaled (15 more with resumeTrust)
Warnings: schema_reprompt ×2, provider_retry ×1
Authoring warnings:
- default_tools ×12 (find:#): no tools and no isolation, so it got pi's default tools (edit and write included) in the shared checkout; pass tools, or isolation: "worktree" for an agent that edits
Time: 4m 12s wall · 38m agent-time · peak 8/8 concurrent · queue wait p95 2m 10s · slowest: synth 3m 2s
```

- **Outcomes.** Agents ok out of all agent rows; failed agents grouped by error code; skipped, stopped (cut off when the run stopped or paused), unfinished, agents the output budget stopped (`stopped at budget`: running agents that took another tool turn after they were asked to finish), and refused agents (`refused (budget|limit|usage limit|allotment)`: the run's output budget or live-agent limit, a provider usage window, or a sub-workflow's own `budget` or `maxAgents` allotment, which only its script can raise; each logged once per run rather than once per call); script errors; `null` and `undefined` fan-out slots; failed `classify()` calls; and failed `workflow()` sub-steps. Any of these but `undefined` slots makes the run degraded; `undefined` slots are only a hint, because a thunk run for its side effects returns nothing.
- **Failures.** Up to five failed agents as `label [phase] code: message`.
- **Script errors.** `parallel()` and `pipeline()` still turn a recoverable failure into a `null` slot, but never silently. An agent failure fails its row with a code. An error the script's own code throws inside a thunk or stage (a misnamed schema field, a `TypeError`) is counted as a script error and logged with its slot, pipeline stage, and script line when the fan-out settles, identical errors once with every slot that threw them (`pipeline item indexes 0, 1, 2 stage 2`). Slot and item numbers are 0-based: a thunk's position in the `parallel()` array, or the `index` a pipeline stage receives; pipeline stages count from 1. The Health block quotes the first few with their source line. A sub-workflow's script errors are prefixed with its name and quote its own script (`at child script line 5`). An error that escapes the script and fails the run counts as a script error too, unless the engine already reported it (a failed agent, a refusal, a failed sub-workflow). A thunk or pipeline item that resolves to `undefined`, usually a missing `return`, is counted and logged with a hint.
- **Runaway loops.** A call can end without starting an agent: `agent()` refused by the agent limit, the budget or a usage window, any call rejected as a script error (a bad schema, a missing pipeline stage, an unknown sub-workflow), or a `parallel()` or `pipeline()` that had nothing to run. Such a call yields to the event loop before it settles, so a script that retries it in a loop can always be stopped. Once a script has made 10,000 of them in a row, with no agent started live between them, the engine stops the run with `WORKFLOW_RUNAWAY_LOOP` and counts the `runaway_loop` warning, and the recovery hint asks for a round cap that does not depend on agent results instead of a higher `maxAgents`, budget or allotment. A `parallel()`, `pipeline()` or `workflow()` call counts once however many of its calls ended that way, and each slot counts its own calls from zero, so fan-outs over more items than the run admits complete with `null` slots, round after round; calls in fan-outs nested more than 100 deep count together. A run with 100,000 such calls in all is stopped however they are spread. Two kinds count only toward that total, since a script may make one for each item of a long list: a failed `classify()` call, and a fan-out or sub-workflow that made no call (nothing to run, or only work of its own such as file reads). Replayed calls neither count nor reset the count. The first 100 calls that fail before they are queued get a failed row each, and later ones only when their error is new; the rest are counted as `not listed`. Agents a runaway stop cuts off are `stopped`, as for any stop.
- **Stopping.** When a run is stopped, or paused by its session ending or by a usage window hit inside `parallel()` or `pipeline()`, the calls its script is waiting for reject, and so does every call it makes after that, so its `catch` and `finally` blocks run. The run waits up to two seconds for the script to end and for its agents to stop, then finishes without them; what the script does later is not part of the run or its record. A script that swallows the stop is parked after 10,000 further calls, or a minute after the run ended: its next call never settles, so it cannot go on for hours. The same goes for a sub-workflow still running when the script that called it returned. A usage window hit by an agent a background script awaits directly rejects only that call: the script goes on, and the run pauses when it ends with that error.
- **Unawaited failures.** A promise a script builds itself and does not await in time (an `async` helper awaited later, `forEach(async ...)`) can reject with nothing listening, which would end the pi process on Node. The engine catches these: one that carries an agent's failure changes nothing, since that agent's row already shows it, and any other is logged (`rejected with nothing awaiting it: ...`) and counted as a script error. Rejections that come from no workflow script behave as they do without the extension.
- **Replay.** `Replayable: X of N completed agent calls journaled (Y more with resumeTrust)` says what a resume from this run replays: X journaled calls, plus Y calls journaled unverified (shared agents with no resume policy, and `read-only` ones whose check did not hold), which only a resume with `resumeTrust` replays. Y counts them only when the run kept its end-of-run workspace fingerprint; when it could not (outside a Git work tree, or in one with tracked symbolic links or submodules), a line under it says `resumeTrust cannot replay N unverified calls` and, in the transcript, why. A run that completed no agent call has no such line. When X is 0, a line names up to five label patterns of the calls that had no resume policy and the fix: `tools: []` on synthesis, judge and gap-analysis agents, `resume: "read-only"` on advisory agents whose inputs are Git-visible.
- **Resume.** A resumed run adds how each of its agent calls used the journal it resumed: `Resume: 18 of 24 agent calls replayed; 6 ran live (live-no-entry ×3, invalidated:system-prompt-changed ×2, ambiguous ×1)`. `live-no-entry` means the resumed run journaled no call with the same prompt and options (often because a call it builds on ran live and answered differently); `ambiguous` that several journaled calls match one call (give them distinct `cacheKey` values); `unverified-skipped` that it was journaled unverified and the run did not trust the workspace (with a note when the workflow source changed too, which `resumeEditedWorkflow` must also allow; a run that asked for `resumeTrust` points at its `Resume trust` line instead); `invalidated:<class>` that a journaled result was rejected; and `disabled:<class>` that the call could not use the journal. The classes are a fixed set (`repository-changed`, `workflow-changed`, `runtime-changed`, `system-prompt-changed`, `model-changed`, `thinking-level-changed`, `tools-changed`, `skills-changed`, `result-invalid`, `legacy-entry`, `policy-off`, `invalid-policy`, `unsupported-repository`, `unverifiable`), so the record keeps the counts but never the engine's reason text, which can name a path or quote git output; the transcript adds the first call and full reason behind each outcome, and a fix where there is one.
- **Budget, providers and salvage.** A run that reserved budget says so (`Budget: 20k of 100k output tokens reserved for reserve: true agents`). A provider that throttled the run names how often and how long new agents waited for its cooldown (`Provider cooldown: anthropic throttled 2× (new agents waited 45s)`), and a synchronous run that hit a usage window says it started no new agents after it, with the reset time (`Provider usage limit: anthropic reached a usage window, ...`); see [Provider limits and retries](#provider-limits-and-retries). Failed isolated agents whose worktree changes were kept are named with their patch files (`Salvaged patches: 1 failed isolated agent's worktree changes were kept (.pi/.workflow-runs/<run-id>.fix-auth.patch); review one and git apply it to keep its work`); see [Mutating agents in worktrees](#mutating-agents-in-worktrees).
- **Warnings.** Engine warnings otherwise seen only in the log, on stderr, or in `--perf` counters, as counts: `schema_reprompt`, `schema_exhausted`, `turn_retry`, `provider_retry`, `classify_retry`, `output_wrap_up` (an agent was asked to finish because the budget or its `maxOutputTokens` ran out), `agent_wrap_up` (asked to finish near its time limit, after its `maxTurns`, or after repeating one tool call three times), `structured_salvaged` (a schema agent's answer was taken from its text), `empty_result` (a text agent returned `""` after being asked again), `orphaned_call` (a call still running when its script returned, usually a missing `await` such as `forEach(async ...)`, which was stopped), `runaway_loop` (the engine stopped a script looping on calls that started no agent; see Runaway loops), `global_slot_wait` (an agent waited for the process-wide agent cap), `auto_retry_disabled`, `classifier_unavailable` (a `classify()` call found no classifier model with working credentials, which never degrades a run: workflows probe for one and fall back), `replay_disabled`, `replay_invalidated`, `replay_unrecorded`, `journal_write_failed`, `worktree_cleanup_failed`, `record_write_failed`, `script_persist_failed`, `args_persist_failed`, and `seal_failed`. Then the authoring warnings (see [Author an inline workflow](#author-an-inline-workflow)), each with up to three examples and its fix.
- **Time.** Wall time, summed agent time, peak concurrency against the cap, the 95th-percentile wait for a concurrency slot, and the three slowest agents. When the run's concurrency cap was below the default (`PI_WORKFLOW_CONCURRENCY` when set) and agents spent over a quarter of their time waiting for a slot, it ends with `concurrency 2 throttled this run (40% of agent time waiting for a slot)`: drop the override unless a provider needs it.
- **Recent log.** A failed or degraded run adds its last eight log lines, leaving out the lines the result already shows: the run ID, and the failed agents, script errors and authoring warnings the Health block lists.

An agent row's error code is the engine's own code: `WORKFLOW_AGENT_TIMEOUT`, `WORKFLOW_AGENT_LIMIT_EXCEEDED`, `WORKFLOW_AGENT_SKIPPED`, `WORKFLOW_BUDGET_EXCEEDED`, `WORKFLOW_AGENT_OUTPUT_CAP` (an agent stopped at its own `maxOutputTokens`), `WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE`, `WORKFLOW_CLASSIFIER_UNAVAILABLE`, `WORKFLOW_CLASSIFIER_FAILED`, `WORKFLOW_PROVIDER_ERROR`, `WORKFLOW_PROVIDER_USAGE_LIMIT`, `WORKFLOW_HOST_TOOL_UNAVAILABLE`, or `WORKFLOW_TOOL_HINT_UNAVAILABLE`; `script` for a script bug such as a non-string prompt or a `schema` whose root can only be a list or scalar; `stopped` for an agent cut off because its run stopped or paused, which is counted apart from failures; otherwise `error`. A thrown value's own `name` or `code` never becomes a row code. The inspector shows the code beside each failed agent, and `/workflow:runs inspect` lists it per agent.

Errors point at the script's own lines. A script that does not compile names the line (`inline workflow syntax error at script line 12: ...`, an unclosed or extra bracket included, or a lint error), and a run that throws quotes the line it escaped from (`at script line 41: <source line>`), a nested `scriptPath` child's line included. The quoted source line appears only in text handed to the host agent, never in an error message or a run record: a background delivery made after a restart quotes it from the run's sealed `<run-id>.script.js`, and only while the seal and the script's fingerprint still match.

A failed run, or one that completed with lost coverage, also ends with the exact call that recovers it and what to do first:

```text
Next: fix the script errors in .pi/.workflow-runs/<run-id>.script.js (or the sub-workflow script they name), then call workflow { scriptPath: ".pi/.workflow-runs/<run-id>.script.js", resumeFromRunId: "<run-id>" } to resume this run.
Leave out args: the resume reuses the args this run kept.
```

A `workflow` tool call with `resumeFromRunId` and no `args` reuses the args the resumed run kept, and its result's run line says `args reused from run <run-id>`; `args` the call passes always win. The engine reuses them only from the run's sealed args file (see [Durable run records](#durable-run-records)); if that run had args it cannot verify, the call is refused with the reason instead of running without them. A recovery call leaves out `args` only once they verify the same way; otherwise it names `args: <the same args>` with `Pass the same args again: ...`, saying why when the record claims args it kept (`this run kept them, but this pi install did not seal them`).

A `workflow` tool resume runs only for a run this pi install can vouch for: one whose record carries this install's seal, which every run with a verifiable source gets, or whose result reached this session. Because a cloned repository can ship a record, script and journal of its own, any other run ID is refused (`unrecorded_resume_run`) before a script runs or a journal is read. A paused, failed or stopped run that a paused or completed run already resumed, or a queued or running one still executing in this pi process, is refused too (`run_already_resumed`, naming that run), since a second resume would replay its journal again; a completed run, such as one being iterated on with `scriptPath`, can be resumed again. A queued or running resume that no pi process is executing any more, because its process ended mid-run, blocks nothing.

Upgrading: earlier versions sealed only inline runs and runs with args. A registered or saved workflow's run recorded before this version without args, like any run whose seal could not be written (`seal_failed`), has no seal, so the `workflow` tool resumes it only from the session that received its result, and `/workflow:runs` offers neither resume nor restart for it; run the workflow again instead.

The lines before it name what the call must get past. A run that left agent calls running when its script returned (`orphaned_call`) is asked to await every call first, one whose sub-workflow allotment refused calls to raise the `budget` or `maxAgents` the script passes to `api.workflow()`, and one the engine stopped as a runaway loop (`runaway_loop`) to give its loops a round cap: all are edits to the script, so the `Next:` line asks for them before the call, and a runaway loop's refusals ask for no higher `maxAgents`, budget or allotment. A run's own refusals ask for a larger `+N` budget or a higher `maxAgents`, and a usage window that stopped a synchronous run delays the call until its reset, in `/workflow:runs` and `workflow_runs status` too.

The call names `resumeFromRunId` only when a resume would save work: when the `Replayable:` line counts a journaled call. When only unverified calls would replay, it adds `resumeTrust: "unchanged-workspace"` and a line saying to set it only if the user accepts reusing results the engine cannot verify; without it, the call leaves out `resumeFromRunId` too, or, for a run that kept its args, only `resumeTrust`, so the args are still reused. When journaled and unverified calls both would, a line says what adding `resumeTrust` would also replay, under the same consent. When nothing would replay, it runs the workflow again instead (`... to run it again; a resume would replay nothing.`). A registered workflow's call is `workflow { name, resumeFromRunId }`. The `Next:` line follows the cause: it asks for a script fix only after a script error, adds `maxAgents` after agent-limit refusals and a line asking the user for a larger budget after budget refusals, and after a provider usage-limit pause names the ISO time the limit lifts. A run you stopped gets no resume call, nor does a paused run whose automatic resume is already scheduled, nor a workflow whose source cannot be verified (a resume could replay nothing).

### Durable run records

Every workflow run writes a versioned project-local record to `.pi/.workflow-runs/<run-id>.run.json`; its agent replay journal remains `.pi/.workflow-runs/<run-id>.jsonl`. The same run ID appears in execution metadata, progress snapshots, result details, and both filenames. Records distinguish `queued`, `running`, `completed`, `failed`, `stopped`, and `paused` lifecycle states and retain resolved scalar options, timestamps, compact progress with each agent's status and error code, summary usage, the run's health (the Health block's counts, engine and authoring warning counts, journaled, unjournaled and unverified call counts, a resumed run's outcome counts by fixed class, timing, the slots and script lines of the first few script errors and of the run's failure, without their messages, and the file names of up to five salvaged patches), a hash of the Git-visible workspace when a run that journaled unverified calls settled (`workspaceFingerprintAtEnd`, see [Resume a run](#resume-a-run)), and the final result or error. A record a later version wrote still loads: an agent error code, script error site or resume outcome this version does not know is dropped.

Record replacement is atomic, corrupt or unsupported-version files are ignored independently, and the newest 50 run records are retained. Journal retention remains 50 files. Both record and journal files are excluded from repository resume fingerprints, so checkpoint writes do not invalidate replay.

Persistence is intentionally bounded and private by default. Raw workflow args (except in their own file, below), prompts, subagent transcripts, progress logs, lane details, agent error messages, script errors and their source lines, environment data, credentials, and tool-output-shaped fields are not stored; agent failures keep only their fixed-vocabulary error code. Final results are limited to bounded plain JSON; credential- and transcript-shaped fields are redacted, and unsupported or cyclic results are marked unavailable instead of executing accessors or breaking the workflow. Loading history only parses these data files and never imports or executes workflow code.

An inline run (a tool `script` or `scriptPath`) also saves its script to `.pi/.workflow-runs/<run-id>.script.js`, a separate file the record only references, because the record never holds prompts. The script holds nothing new: pi's session transcript already contains it as the tool call's arguments. A run with args likewise saves them, as JSON, to `.pi/.workflow-runs/<run-id>.args.json`, and its record keeps only their SHA-256 digest, which the run's seal covers; pi's session transcript already holds them as the command line or the tool call's arguments. A failed isolated agent's salvaged worktree changes go to `.pi/.workflow-runs/<run-id>.<label>.patch` (see [Mutating agents in worktrees](#mutating-agents-in-worktrees)). A pruned record takes its script, args and patches with it. Whenever the engine creates `.pi/.workflow-runs/`, it adds a `.gitignore` containing `*` so run files stay out of the project's git history; an existing `.gitignore` there is never replaced.

The result handed to the host agent names the run's files after the run ID: `Record:` (which holds the full result when the text is truncated, and each agent's status and error code; a truncated result also names the `inputFromRun` call that hands the full value to another workflow, see [Chain runs](#chain-runs)), `Script:` for an inline run, and `Journal:`, then a line telling the host to read the Health block first, that only the record lists every agent's status and error code, and that the journal holds only the results a resume can replay. Each journal line also names its call's label and phase. A failed run lists the same lines after its error, a background start names the script too, and a background delivery names the same files (see [Background workflows](#background-workflows)). A review result also lists the verified candidates that no reported finding draws on, with their verdicts and candidate IDs, so the host can resolve the IDs a synthesis summary cites when it explains what it left out. To iterate, edit the script and rerun it with `scriptPath` (see [Author an inline workflow](#author-an-inline-workflow)).

### Background workflows

The host-facing `workflow` tool accepts `background: true`. It returns as soon as the run ID and origin metadata are durably recorded, while the normal workflow engine continues in-process with the same concurrency, budget, worktree, progress, usage, and resume rules. Synchronous execution remains the default, and the `/workflow` slash command remains synchronous.

Background runs are detached from the initiating tool-call signal, so the host agent can finish that turn and continue the conversation. While one runs, it shows a single line above the editor (`◆ background · code-review 56b57550 · Find 6/10 · 12s`) instead of the full live widget. When the run completes or fails, the extension waits for the originating session to become idle and inserts one concise `workflow-result` message containing the run ID, terminal state, the run's Health block, and summary, followed by the run's files (`Record:`, `Script:` for an inline run, and `Journal:` with the diagnosis line) and, for a failed, paused, or degraded run, the resume call, so a later turn knows where the retained result lives. A delivery from the process that ran the workflow carries its full Health block and the script line a failure escaped from; after a restart, the Health block is rebuilt from the counts and codes the record kept. Delivery state is stored with the run record; on reload, the extension checks both that state and the session message history before retrying, which suppresses duplicates even if persistence failed immediately after message insertion.

If Dynamax was active when the host agent started the run (sticky mode, or the turn a `dynamax` one-shot covered), the delivery also starts a new agent turn, so the agent wakes to read the result and choose its next step without waiting for you; with sticky mode on, that turn carries the sticky `<dynamax>` section. pi gives the model only a message's text, so a waking delivery carries the full result in place of the summary, rendered and bounded as a synchronous `workflow` call renders it (a review's findings, every other result field, and the usage line) but from the record's copy, so keys the record redacts, such as `message` and `prompt` (see [Chain runs](#chain-runs)), read `"[redacted]"`, or the full retained message of a failed, stopped, or paused run, before the same file lines. The run record keeps this as `background.origin.wakeOnComplete`, so a delivery after a restart, including the notice for a run paused by shutdown, still wakes the agent, and a resume, restart, or provider-limit auto-resume of that run wakes it too. A run you stopped does not wake the agent, nor does a provider-limit pause whose automatic resume is scheduled: that resume's own delivery wakes it. Other background runs keep the silent delivery above. There is no separate flag: Dynamax being active is the signal that the agent is orchestrating.

The woken turn continues the Dynamax request that started the run, so a one-shot `dynamax` request is not cut off by its own background work: the turn gets a `<dynamax>` section saying so (a constant text, so the cached prompt is kept), and any `+N` pool carries over: the woken turn draws on the request's own pool, so every turn of one request together stays within it, and the waking delivery ends with the pool's `Turn budget:` line (see [Turn budget directive](#turn-budget-directive)). The record keeps this as `background.origin.dynamaxContinuation`, and the pool as `turnPool`, so it survives a restart, when the pool is rebuilt from the records of every run that drew on it; and a background run the woken turn starts wakes it again. `/workflow:dynamax off` ends the request: a run started before it still delivers, but no longer continues the request. An automatic provider-limit resume continues its original run's request; a resume or restart from `/workflow:runs` is the user's own request and continues none. A delivery the host already read, because a `workflow_runs` `status` or `wait` in its own turn showed the settled run's outcome (a failed, stopped or paused run's too), lands silently with its summary instead of waking the agent to read it again. So does the delivery of a run the host already resumed, while that resume is queued, running, paused or completed: it names the resume (`Resumed as: <runId>`) in place of a resume call.

A waking delivery and every background start receipt end with `Still running in this session:` lines naming the session's other live runs, synchronous ones included (run ID, workflow, phase, finished/total agents, failures, elapsed time), so the agent can wait for them before it acts on a partial picture; a waking delivery that continues a `+N` pool then closes with that pool's `Turn budget:` line. To be woken once for a batch, the agent gives its background runs the same `wakeGroup` label (letters, digits, `.`, `_`, `:` or `-`, at most 64 characters). Each member's completion then arrives silently as a short notice (its state, `Health:` line, summary and record), saying how many members are still to settle and that `workflow_runs status` shows the rest now, and the last member to settle delivers one message that carries every member's full result, Health block and next steps, oldest first, and wakes the agent if the runs were started under Dynamax. A member that fails is still a member. The group is kept on each record (`background.origin.wakeGroup`), so a restart mid-group keeps it, and a resume or restart of a member, a provider-limit auto-resume included, stays in it; a paused member whose automatic resume is scheduled holds the group until that resume settles, or until the user stops it or the resume cannot start (its workflow is gone, or its script no longer matches), which delivers the group's message, and a member started after the group's message starts a new round.

The host agent tracks its runs with the `workflow_runs` tool instead of reading run files. `list` names this session's active runs (synchronous and background) and the project's five newest retained runs, one line each with state, phase, finished/total agents, failures (then any stopped and refused agents, classified as the run's `Health:` line classifies them, so `2 refused (budget)` is not counted as failed), elapsed time and, for retained runs, whether a resume call applies (`resumable yes`, `yes, with resumeTrust` when only unverified calls would replay, `no (nothing journaled)` when its recovery call runs the workflow again, or `no (no seal from this install)` for a run this pi install holds no seal for, because it was recorded before every run was sealed or came with the repository, and whose result never reached this session: its `status` names no call that would resume it, and for an inline run the script to read). `status <runId>` gives a live run's Health block so far, phase, running agents with their elapsed time, and last 10 log lines, built from memory and never written to the record; a run not live in this session reads from its record, with its outcome (a failed run's with the script line it failed at, quoted from the run's sealed script), files and resume call, plus a completed run's full result (bounded as a workflow result is, from the record's redacted copy) when that run's result or receipt reached this session. A live run's phase is the newest phase its agents were queued in, unless the script named a later one with `api.phase()`, so `until: "phase"` also follows a script that passes `phase` only to `agent()`; the recent log leaves out the run ID, authoring warning and agent failure lines the digest already shows. A run chained with `inputFromRun` from runs whose results reached another session lists as `resumable only from the session that started it` and names no resume call, because its resume passes the same `inputFromRun`. `wait <runId>` blocks until the run settles, or with `until: "phase"` until its phase changes, for at most `waitMs` (default 60 s, at most 10 minutes), ends early if the agent's turn is interrupted, and then returns the same digest. `stop <runId>` stops a background run this session started, the rule `/workflow:runs stop` applies to an active run; a synchronous run cannot be stopped from there, and a paused run's scheduled resume is cancelled with `/workflow:runs stop`. Subagents never get the tool unless an agent's `tools` names it.

Provider usage-window continuation is a separate, explicit background option:

```json
{
  "name": "code-review",
  "background": true,
  "autoResumeOnUsageLimit": true,
  "usageLimitMaxAttempts": 3,
  "usageLimitMaxDelayMs": 21600000
}
```

It is off by default and schedules only registered file workflows and inline runs whose script was persisted, and only when the invocation's arguments, if any, were kept in its sealed args file, and it had no `inputFromRun`; the resume passes those arguments again. A run whose arguments were not kept still pauses safely, and its pause message names why no automatic resume was scheduled. A recognized provider usage or quota failure aborts the current fan-out before queued agents can open new sessions, preserves the replay journal, and records a sanitized provider message, provider identity, reset hint, total attempt number, and next eligible time. Transport failures, ordinary provider errors and throttles (short rate limits, see [Provider limits and retries](#provider-limits-and-retries)) keep the existing per-agent `agentRetries` behavior and do not create a provider-limit pause.

Reset parsing accepts provider duration hints such as `retry-after: 60` and `x-ratelimit-reset-tokens: 6m0s`, plus future RFC3339 timestamps. Missing, past, or malformed hints use a 60-second fallback; delays are clamped to at least 5 seconds and at most `usageLimitMaxDelayMs`. The default maximum is three total run attempts, including the initial run. When the eligible time arrives, the extension starts a new background run with `resumeFromRunId`; after a process restart, it re-arms only the remaining delay. `/workflow:runs resume` and `/workflow:runs stop` cancel any pending timer, and the attempt cap prevents an infinite resume loop.

The equivalent environment defaults are `PI_WORKFLOW_USAGE_LIMIT_AUTO_RESUME=1`, `PI_WORKFLOW_USAGE_LIMIT_MAX_ATTEMPTS`, and `PI_WORKFLOW_USAGE_LIMIT_MAX_DELAY_MS`. Per-tool-call values take precedence.

A graceful pi session shutdown aborts active background work and records it as `paused` instead of successful. Reopening the same session after an ungraceful process exit also reconciles a retained `queued` or `running` background record to `paused`. Resuming the originating pi session delivers that interruption once. If the originating session no longer exists, the record remains in `.pi/.workflow-runs/`, delivery is marked unavailable, and a fallback is written to stderr. Background mode is supported in long-lived TUI and RPC sessions; `print` and `json` modes reject it because those processes exit after the prompt. This feature is in-process rather than a daemon: a hard process kill cannot keep model work running, but the last atomic run checkpoint remains available.

### Recent runs and lifecycle actions

`/workflow:runs` opens a runs browser in the TUI: one aligned row per recent project run (state glyph and word, workflow, tagged `inline` when the run was an inline script, duration, age, cost when known, short run ID) above a details pane for the selected run with its wall-clock times, phases, agent and token counts, resume lineage, the runs it chained from, pause details, outcome, how many of its completed agent calls a resume replays (`Replay  3 of 5 agent calls journaled`), and why a relaunch is unavailable when it is. Keys act on the selected run: `enter` or `i` inspect, `r` resume, `s` stop (press twice), `R` restart; only the actions currently valid for that run are listed in the footer, and the others explain why they are unavailable. The browser refreshes while a run is active and reopens on the same run after an action. RPC sessions keep pi's native two-step selection (run, then action). The background activity line is present only while this session owns active background work. A background run that failed, stopped or paused delivers a result message whose footer names the `/workflow:runs` actions it offered when delivered (`resume or restart`), or `run history` when it offered none.

The same operations are available without the selection UI:

```text
/workflow:runs inspect <run-id>
/workflow:runs stop <run-id>
/workflow:runs resume <run-id>
/workflow:runs restart <run-id>
/workflow:inspector <run-id>
```

Inspect is always safe. Stop is available for a background run active in the current session and for a retained paused run with a pending resume timer. Resume is offered for paused, failed, and stopped runs whose source fingerprint is unchanged and whose arguments, if any, were kept; it starts a new background run ID with `resumeFromRunId` journal replay, so the calls the run journaled replay and the rest run live. Every run creates its journal before it reads the one it resumes, so a run that failed because that journal was missing still resumes; a run whose own journal was pruned is refused with a hint to restart it. The details pane's `Replay` line (`Replay:` in `inspect`) counts them; this resume never passes `resumeTrust`, so calls journaled unverified run live. A paused run's resume carries on its provider-limit attempt count, while a failed or stopped run's resume starts from zero; like a restart, it delivers the way the original run would have and continues no Dynamax request. A run already resumed by a queued, running, paused, or completed run is listed as `resumed as <run-id>` and offers no second resume; once every resume of it has failed or been stopped, manual resume is offered again (a failed resume also offers its own), while automatic provider-limit resume never fires twice for the same paused run. Restart is limited to completed, failed, or stopped runs whose arguments, if any, were kept and also creates a new background run ID, running every call live. Both pass the run's arguments again from `<run-id>.args.json`, only after checking that this install's seal covers the file's digest and that the file still matches it; an edited or foreign file is refused. A registered workflow relaunches by name; an inline run relaunches from its persisted `<run-id>.script.js`, so it is relaunchable only while that script is retained, and fails with a clear message if the file was deleted. Because `.pi/.workflow-runs/` sits in the project, a cloned repository could ship a record and script of its own (the `*` ignore file does not untrack committed files), so the engine seals every run whose source it can verify: its record holds an HMAC of the run ID and script fingerprint (and of the arguments file's digest, when there is one) under a key that pi creates once per install at `~/.pi/agent/workflow-run-seal.key` (inside `PI_CODING_AGENT_DIR` when set). Before reading the script, a resume or restart checks the seal against this install's key, then requires the script's fingerprint to match the record; a record from elsewhere, or a script edited in place since the run, is refused with a hint to rerun it with the `workflow` tool's `scriptPath`. A run of a registered workflow, or of a saved `.pi/workflows` or user script, is sealed the same way, without a copy, and a relaunch verifies that seal before it reads the run's journal or args, since a repository could ship a record and journal for a workflow the user has installed; a saved script's run relaunches by name only while the script still matches the content that ran, since a repository could also ship a record naming a script of its own; otherwise run it again by name. A record without a seal offers neither action: one that came with a repository, one whose seal could not be written, and one written before this install sealed its kind of run (inline runs before sealing existed, registered and saved workflows' runs without args before every run was sealed). Inline runs are listed as `<name> (inline)` and tagged `inline` in the browser, so such a record cannot pass for a registered workflow's run. Runs whose arguments were not kept are not relaunched, and neither are runs that read earlier runs' results through `inputFromRun`: a relaunch would have to take the record's word for which results to read. Resume those with the `workflow` tool call their recovery hint names. In `print` and `json` modes, list and inspect return formatted text without opening TUI components, while resume/restart report that background execution requires TUI or RPC mode.

Code-review findings are rendered as a formatted result message by default. pi no longer asks whether to open the findings viewer. Use `--result-viewer` or `--review-viewer` when you want to inspect findings interactively. The viewer lists findings most severe first with the selected finding's full detail beside the list (below it in narrow terminals); `space` or `enter` selects a finding, `a` toggles all, `f` generates patch previews and `c` posts PR comments for the selection, and `pgup`/`pgdn` scroll a long detail. The viewer is sized to its content and shows scroll hints only when something is clipped. `/workflow:results` or `ctrl+shift+r` reopens the most recent validated code-review report in the current pi session without rerunning the workflow; selections reset when it reopens.

The Fix action revalidates the exact reviewed PR/ref/index/working-tree snapshot, then runs each selected finding through its own worktree-isolated agent and returns the finding ID, validation summary, patch, and changed status. Failed attempts do not discard successful previews, no patch is applied to your active tree automatically, and a moved or unverifiable review target is rejected rather than patched against the wrong code. The original review and all Fix previews retained in that pi session share one output-token budget. Reopening the viewer does not reset it, finalized preview usage is always deducted, and only one preview can run at a time.

Inline GitHub comments are available only for findings captured from a verified PR target. Before posting, the engine revalidates the reviewed snapshot and requires the current PR head to match; identical comments on that head are skipped.

### Resume a run

Every workflow result includes a run id. Resume with:

```text
/workflow code-review --resume <run-id> HEAD~3
/workflow code-review --resume <run-id> --resume-edited HEAD~3
/workflow code-review --resume <run-id> --resume-trust HEAD~3
```

The `workflow` tool exposes the same features as `resumeFromRunId` and the opt-ins `resumeEditedWorkflow: true` and `resumeTrust: "unchanged-workspace"` (see below). A tool call with `resumeFromRunId` and no `args` reuses the args the resumed run kept (see [Run health](#run-health)); the `/workflow` command passes the args you type. `/workflow:runs` resumes paused, failed, and stopped runs too (see [Recent runs and lifecycle actions](#recent-runs-and-lifecycle-actions)). By default, any workflow source change invalidates every prior call. Edited-workflow resume waives only that source-fingerprint mismatch: repository state, runtime, model, system prompt, thinking level, prompt, schema, ordered skills, tools, isolation, and all other replay checks must still match.

With edited-workflow resume enabled, unchanged calls are reused while changed or newly added calls run live. Matching uses a stable behavioral hash, not call or completion order. Repeated identical calls are deliberately ambiguous and run live unless each logical call has a stable, distinct `cacheKey`. The new run record retains the opt-in policy, and like every resumed run its Health block reports how each call used the journal (the `Resume:` line in [Run health](#run-health)). The engine only inspects the prior run's JSON journal; it never loads or executes the prior workflow source.

This option can return a result produced before an orchestration edit when that call's explicit identity did not change. Use it only when the unchanged call is still semantically valid in the edited workflow, and prefer stable `cacheKey` values for repeated logical calls. Omit `--resume-edited` or `resumeEditedWorkflow` for the fail-closed default.

A tool call with `scriptPath` and `resumeFromRunId` implies `resumeEditedWorkflow: true`, because rerunning an edited script file is what `scriptPath` is for. Only the whole-script fingerprint check is relaxed; each call's own replay identity still decides whether its cached result is reused.

Replay is automatic for agents that cannot observe the workspace and for isolated patch-producing agents, and explicit for other agents that share the workflow directory:

| Agent call | Default during resume | Override |
| --- | --- | --- |
| Tool-free shared agent (`tools: []`, no `toolHints` or skills) | Replays when identity matches | `resume: "off"` forces a live run |
| Other shared workspace agent | Journaled unverified; replays only with `resumeTrust` and an unchanged workspace | `resume: "read-only"` opts into repository-wide Git-visible replay; `resumeInputs` adds ignored paths under the workflow cwd; `resume: "off"` journals nothing |
| `isolation: "worktree"` | Replays when identity matches | `resume: "off"` forces a live run |

A tool-free agent's result depends only on its prompt and session, so it replays on a capability identity with no Git capture: give synthesis, judge, and gap-analysis agents `tools: []` and a resume reuses them at no cost. A `read`, `grep`, `find`, or `ls` allowlist still observes the workspace, ignored files included, so such an agent is not tool-free: give it `resume: "read-only"` when its inputs are Git-visible.

Every other shared agent with no `resume` policy is journaled unverified: the entry holds its call key and its workflow, effective-session, and skills identity, but no repository capture. A plain resume ignores these entries. With `resumeTrust: "unchanged-workspace"` (and `resumeFromRunId`), or `--resume-trust` with `--resume`, they replay when the Git-visible workspace hashes the same as when the resumed run ended; a run in a Git work tree that journaled unverified calls keeps that hash on its record as `workspaceFingerprintAtEnd`, and whatever those calls did is already in that workspace. A shared `read-only` agent whose replay check did not hold (the workspace changed while it ran) or whose repository could not be captured is journaled unverified the same way. A run that could not take the hash, outside a Git work tree or in one with tracked symbolic links or submodules, does not offer `resumeTrust` for its unverified calls. The resumed run's Health block says whether trust applied (`Resume trust applied: ...`, or `Resume trust not applied:` because the workspace changed, the resumed run kept no fingerprint, or the workspace could not be fingerprinted). Trust reuses results the engine cannot verify, so the host agent sets it only when the user accepts that, as with `resumeEditedWorkflow`; it is refused without `resumeFromRunId`, and a `/workflow:runs` resume never sets it.

Use `resume: "read-only"` only when the shared agent is advisory. In Git repositories the engine resolves the repository root and binds replay to HEAD, staged and unstaged tracked changes, index modes, and bounded non-ignored untracked contents across that whole worktree, even when pi starts in a subdirectory. Add ignored or generated files under the workflow cwd with cwd-relative `resumeInputs`; explicitly named ignored paths are fingerprinted directly and cannot escape that cwd. The complete identity is checked before accepting a hit, after execution, and again after cleanup. A changed surface turns a hit into a live run and prevents unsafe recording. Tracked symlinks, submodules, and unsupported index states fail closed. Use `resume: "off"` when the call may inspect undeclared ignored files, external paths, services, environment, or clock state.

Journals use replay contract v2. A hit requires the same prompt/options and execution identity: repository-wide Git-visible state plus explicitly declared ignored inputs, workflow source provenance, coding-agent runtime version, effective system prompt/provider/model/thinking level, ordered selected skill contents, and ordered executable tool definitions plus source fingerprints. Unverifiable, cyclic, oversized, symlinked, submodule-backed, or mutable identity surfaces fail closed and run live. A tool-free structured agent uses a capability identity instead of hashing a workspace it cannot observe; an isolated agent binds replay to both the commit and tree objects of its exact prepared worktree baseline, including deterministic normalized snapshots for repositories with no commits. Each resumed run writes a fresh journal under its new run id, and cached results do not add usage or budget spend.

Cached values are revalidated before use: text must still be text, structured output must satisfy the current typebox schema, and an isolated patch must have consistent metadata and pass `git apply --check --binary` against its fresh baseline worktree. A malformed or stale value runs live.

Invalidations appear in progress output with a concise reason. Legacy v1 journals and early v2 entries without effective-session identity are parsed for compatibility but always miss. Journals written by pi-workflow-engine 1.1.0 or earlier miss once with `effective system prompt changed`, because later versions append the return-value instruction to every subagent's system prompt; the resumed run records fresh entries. Git repositories with no commits and non-Git directories remain supported. Git control data and engine-owned workflow journals cannot be declared as inputs; if a Git-visible or explicit surface exceeds safety bounds, that call runs live.

Statically loaded built-ins fingerprint and revalidate their bounded extension source tree so imported helper changes invalidate replay, while inline workflows and saved `.js` scripts use the compiler-provided script fingerprint. Dynamically discovered `.ts` and programmatic modules are intentionally non-replayable because their transitive runtime imports or captured closures cannot be bound to an immutable source snapshot.

Resume only caches completed `agent()` calls. It does not snapshot arbitrary workflow local variables, in-flight tool work, environment or clock state, external services, or generated inputs outside the captured repository/workflow/skill/tool surfaces. Use `resume: "off"` for calls that depend on those values, and keep prompts and options deterministic when you want cache hits.

### Chain runs

Multi-phase work runs one workflow per phase. To hand a phase's result to the next without the host agent copying it into `args` or the script, the `workflow` tool takes `inputFromRun`: a run ID, or a list of them. The script reads each run's result as `api.fromRuns[runId]`, the value the run's record keeps: uncut even when the text the host agent saw was truncated, but with the record's sensitive keys redacted. Every key, at any depth and in any case, named `message(s)`, `prompt(s)`, `transcript(s)`, `env`, `environment`, `secret`, `password`, `cookie`, `authorization`, `credential(s)`, `api_key`, `private_key`, `tool_output(s)` or `tool_result(s)` (with `_`, `-` or nothing between the words) reads `"[redacted]"`, even where the synchronous result showed it, so give the fields a later phase reads other names (`detail`, not `message`). `api.fromRuns` is `{}` when the call named none, and in a sub-workflow.

```json
{ "scriptPath": "scripts/verify-findings.js", "inputFromRun": "3cfb22c2-5434-4359-ad9f-67ed0af1dabb" }
```

The tool accepts only runs whose result reached this session (a synchronous result, a background start receipt or delivery, or a `/workflow` result), and refuses before reading anything else: `.pi/.workflow-runs/` sits in the project, so a run ID taken from anywhere else could name a record a cloned repository shipped. Each run must have completed with a retained result; a running one asks you to `wait` for it with `workflow_runs` first. The new run's record keeps only the run IDs, as `chainedFrom`, never the values; `/workflow:runs` shows them in the details pane and the inspector header shows them after the run's own ID. Completed records never change, so a resume that passes the same `inputFromRun` gets the same values, and the calls built from them replay; the recovery hint names it.

### Run ledger after compaction

When pi compacts the conversation, the summary can drop the run IDs the host agent needs for `inputFromRun`, `resumeFromRunId` or `workflow_runs`. After each compaction the extension sends one hidden `workflow-ledger` message, built from the session's own workflow results (failed synchronous runs included) and deliveries and the project's run records: one line per run with its ID, workflow, state, the run that resumed it (`resumed as <runId>`, when that resume did not fail or stop) and a short outcome, oldest runs dropped first to stay under about 1,500 characters. It is a message rather than a system-prompt section, so the cached prompt is kept, and it starts no turn; when pi retries the turn that overflowed, the ledger waits for the next turn instead of racing that retry.

## Author a saved workflow

Saved workflows are TypeScript modules with `meta` plus a default async function:

```ts
import { Type } from "typebox";
import { compactResults } from "../src/concurrency.ts";
import type { WorkflowApi, WorkflowMeta } from "../src/types.ts";

export const meta: WorkflowMeta = {
  name: "my-workflow",
  description: "Find and summarize something important.",
  whenToUse: "Use when the user wants the important thing found and summarized; args name the target.",
  phases: [
    { title: "Find", profile: "small" },
    { title: "Synthesize", profile: "medium" },
  ],
};

const Finding = Type.Object({
  summary: Type.String(),
});
const SEARCH_TOOLS = ["read", "bash", "grep", "find", "ls"];
const SEARCH_TOOL_HINTS = ["search"] as const;

export default async function run({ agent, parallel, phase, args }: WorkflowApi) {
  phase("Find");
  const findings = compactResults(
    await parallel([
      () => agent(`Find correctness issues: ${args}`, {
        schema: Finding,
        tools: SEARCH_TOOLS,
        toolHints: SEARCH_TOOL_HINTS,
        profile: "small",
        resume: "read-only",
      }),
      () => agent(`Find edge cases: ${args}`, {
        schema: Finding,
        tools: SEARCH_TOOLS,
        toolHints: SEARCH_TOOL_HINTS,
        profile: "small",
        resume: "read-only",
      }),
    ]),
  );

  phase("Synthesize");
  // Tool-free, so a resume replays it without a resume policy.
  return agent(`Summarize: ${JSON.stringify(findings)}`, {
    profile: "medium",
    tools: [],
  });
}
```

`meta.name` is required. `description` and `whenToUse` describe the workflow in the picker and in the host's workflow catalog, so write `whenToUse` as the situation that should make a model choose it and what `args` it expects. `phases` declares the progress phases up front; each may add a default `profile` for agents that pass that phase title as their `phase` option.

Core primitives:

| Primitive | What it does |
| --- | --- |
| `agent(prompt, opts)` | Runs one isolated subagent. With `schema`, returns validated structured data; the schema's root must be `Type.Object(...)`, and a root that can only be a list or scalar (a list, string, literal or enum, or a union of only those), a bare property map, or a `required` key that `properties` lacks when the root declares keys nowhere else fails the call with code `script` before the agent starts. An option set to `null` is unset, as is a `false` schema, so `schema: wantJson ? Findings : null` asks for text and `tools: null` keeps the default tools. |
| `parallel(thunks)` | Runs thunks concurrently and waits for all; recoverable failures become `null` slots, each reported in the [Health block](#run-health). Every entry must be a function: an entry that is not (a promise from `items.map((x) => api.agent(...))`, whose agent already started outside the submission limit) or an argument that is not an array rejects the call before anything runs, as a script error the Health block reports even when the script never awaited it, and the compiler rejects the `parallel(items.map((x) => agent(...)))` form outright. |
| `parallel(thunks, { settled: true })` | Retains each success or recoverable failure as a serialisable discriminated result. |
| `pipeline(items, ...stages)` | Runs each item through stages independently; a failed item becomes `null`. `items` that is not an array, or a stage that is not a function, rejects the call before any stage runs, reported the same way. |
| `phase(title)` / `log(message)` | Updates workflow progress UI. |
| `progress(event)` | Emits counters, summaries, and lane items. |
| `workflow(ref, args?, { maxAgents?, budget? }?)` | Runs another workflow inline as a sub-step and returns its result, optionally within an allotment of the parent's agents and budget. |

Every subagent's system prompt states that its return value goes to the workflow program as data, not to a person: a text agent's final message is returned verbatim, so it replies with only the output its task asks for (no greeting, preamble, narration, or offer of further help), and a schema agent is told the same about its `final_answer` arguments. The instruction is appended after any `APPEND_SYSTEM.md` pi discovers, which subagents keep loading.

`args` holds the invocation's arguments as text and `input` holds them verbatim. A slash command passes a string, so both are that string. The `workflow` tool's `args` field and `workflow(ref, args)` also accept any JSON value: `input` is the value and `args` its JSON text, so workflows written for string arguments keep working. Omitted arguments are `""` in both. Like string arguments, JSON arguments are never written to the run record; they are kept in the run's sealed `<run-id>.args.json`, from which `/workflow:runs` resume and restart, and a `workflow` tool resume that passes no `args`, take them again.

Schema agents use the terminating `final_answer` tool. The engine asks pi to constrain its arguments to the schema at generation time when the provider and schema support it. Local validation still applies. If the agent ends a turn normally with a single schema-valid JSON object or array as its entire answer, plain or in a `json` fence, the engine accepts it immediately and records `structured_salvaged`. This saves up to two extra model calls.

Other missing answers get at most **two repair attempts**. Repair prompts expose only `final_answer` when the session supports tool restriction. After repairs, the engine also checks for schema-valid JSON embedded in earlier assistant text, newest first. A recovered answer counts as `structured_salvaged`. If recovery fails, `WorkflowStructuredOutputError` has code `WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE` and includes up to 500 characters of the last answer in `details.excerpt`. Provider errors and cancellation propagate unchanged.

A text agent whose final message is empty is asked once more, in the same session, for the output its task asks for. If it is still empty, `agent()` returns `""` and the run counts an `empty_result` warning rather than failing the call.

Use settled mode when the workflow must distinguish a successful `null` from a failed branch. It preserves input order and returns `{ ok: true, value }` or `{ ok: false, error: { name?, message, code?, details? } }` for every thunk. Default parallel mode still turns recoverable structured-output exhaustion into a `null` slot, while settled mode retains the typed code and attempt details. Genuine workflow cancellation still rejects the whole `parallel()` call and cancels siblings.

Direct schema calls can catch the typed failure instead of receiving an unexplained `null`:

```ts
try {
  return await agent("Return the result.", { schema: ResultSchema });
} catch (error) {
  if (error instanceof Error && "code" in error && error.code === "WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE") {
    log("The agent did not produce compliant structured output.");
    return undefined;
  }
  throw error;
}
```

Set a model `profile` on each stage so users can tune workflow routing centrally.
Use explicit `model` or `thinkingLevel` only when that one call intentionally
overrides its profile.

`tools` is a strict allowlist; with no `tools`, `toolHints`, or isolation, a subagent gets pi's default tools, `edit` and `write` included, in the shared checkout, and the run warns (`default_tools`). If you set `tools: ["read", "bash"]`, extension tools such as `ast-grep`, `mgrep`, `fffind`, or `ffgrep` are hidden from that subagent. Add `toolHints: ["search"]` to dynamically expose installed grep/find/search-like tools while keeping the concrete base allowlist portable. Use `toolHints: ["external-search"]` for installed web search, browsing, and URL-extraction tools; `requireToolHints: true` fails before prompting unless each requested capability matched. The built-in advisory workflows use `tools: ["read", "bash", "grep", "find", "ls"]` plus `toolHints: ["search"]`.

Subagents are SDK sessions, so pi's built-in codemode and MCP extensions do not load in them. Two opt-ins cover that:

- **Codemode.** Add `"codemode"` to an agent's `tools` to let it batch or filter many tool calls in one script, for example `tools: ["read", "grep", "codemode"]`. Scripts can call only that agent's other allowed tools, and never `final_answer`. Classifier calls a script makes count toward the run's usage and budget. On pi 1.4 and newer, independent calls can run in parallel within a script. Pi queues scripts across the host and its agents, with two workers by default. Set `PI_CODEMODE_MAX_WORKERS` to change that limit. Older versions use the extension's two slots and sequential tool calls. For host MCP tools that expose structured results, scripts on current pi receive the MCP result object, including `content` and any `structuredContent`. Scripts written for the old text-only bridge should read those fields.
- **Host MCP tools.** In runs started by the `workflow` tool, subagents reach the host's MCP tools over its existing connections and through its permission handlers. Name a tool in `tools` (for example `"mcp__linear__create_issue"`), or use `toolHints: ["external-search"]` to pick up MCP web research tools; servers that declare a tool not read-only or closed-world are excluded from that hint. Bridged tools act in the host session, so the local `search` hint never bridges them, and an isolated worktree agent that names a local MCP tool sees the main checkout through it, not its worktree. `/workflow` commands and background runs outlive the host tool call that makes this possible: an agent there that names an MCP tool fails before prompting rather than running without it. On pi 1.10 and newer, an agent waits for its named servers before taking a concurrency slot. An agent using `external-search` or the shared MCP resource tools waits for all connecting MCP servers. Local agents can start immediately. After at most one minute the usual tool availability checks apply. Validation waits up front to report all matching tools. On pi 1.2–1.9, synchronous runs wait up front for the servers named in an inline script, or all servers for a named workflow, `scriptPath`, `external-search` or a nested workflow. Only the call itself reads a `scriptPath` file, which must be a regular file of at most 1 MiB.

Subagents receive no skills by default. Opt in per agent with `skills: ["skill-name"]`; if `tools` is also restricted, the engine automatically keeps `read` available so the subagent can load the selected `SKILL.md`. When `skills` is omitted, clear prompt text such as `/skill:name`, `include skill name`, or `use the name skill` is also treated as an opt-in. Pass `skills: []` to suppress that inference.

Set `model` only when a subagent should use a specific model. Bare ids keep the Anthropic shorthand; `provider/id` targets built-in, custom, or local providers. Explicit models override a requested profile; calls with neither inherit the host/session default. Malformed or unknown explicit refs fail fast.

### Agent limits and salvage

Four `agent()` options bound a single call. They are limits, not part of the call's replay identity, so changing one never makes a resume miss.

| Option | Effect |
| --- | --- |
| `maxOutputTokens` | Output tokens this agent may spend. Once a tool turn reaches it, the agent is asked to finish now; a tool turn after that rejects with `WorkflowBudgetExceededError` (`scope: "agent"`, code `WORKFLOW_AGENT_OUTPUT_CAP`). The agent can end over its cap by the turn that reached it and its answer. |
| `reserve: true` | Lets the agent use the headroom `budget.reserve()` set aside (see [Turn budget directive](#turn-budget-directive)). |
| `timeoutMs` | This agent's time limit, clamped to between 1 second and the run's agent timeout, which is the default. At 80% of it the agent is asked to finish; at the limit it rejects with `WorkflowAgentTimeoutError`. |
| `maxTurns` | Tool turns, clamped to `1`–`1000`, after which the agent is asked to finish. Its time limit still bounds it. |

Asking an agent to finish steers its session once, after the tool calls it is making: it is told why and to return its best answer now, and a schema agent can then only call `final_answer` (its tool set is restored before the answer is checked). The run's output budget or the agent's `maxOutputTokens` running out counts an `output_wrap_up` warning, and another tool turn then stops the agent. Nearing the time limit, reaching `maxTurns`, or calling the same tool with the same arguments three times in a row logs `<label>: asked to wrap up (soft deadline|max turns|repeated tool call)` and counts an `agent_wrap_up` warning; only the time limit then stops the agent.

A failed agent keeps what it can in its error's `details`, which `parallel(thunks, { settled: true })` returns and a `try`/`catch` sees:

- `partialText`: for an agent that timed out or was skipped, up to 500 characters of its last message;
- `patchPath`: for an isolated agent, its salvaged worktree changes (see below);
- `excerpt`: for a schema agent that never answered, its last text (see above).

These texts reach only the script and the transcript: the run record never keeps them. A run that is stopped, and an attempt that `agentRetries` will restart, salvages nothing.

### Mutating agents in worktrees

Use `isolation: "worktree"` only for agents that should edit files. The agent runs in a detached git worktree, the engine captures its net patch, then the worktree is removed. The user's working tree is not changed.

```ts
const edit = await agent("Rename this helper and update its call sites.", {
  tools: ["read", "bash", "edit", "grep", "find", "ls"],
  isolation: "worktree",
  profile: "medium",
});

if (edit.changed) {
  return { summary: "Patch ready for review.", patch: edit.patch };
}
return { summary: edit.result };
```

Isolated agents require the workflow `cwd` to be inside a git work tree. Outside git, the agent fails fast rather than silently mutating the shared directory. The return value is `{ result, patch, changed }`, where `result` is the normal text or structured `agent()` result and `patch` is a `git diff HEAD` patch. Worktree results are replayable by default; add `resume: "off"` when their inputs are not fully captured. Worktree setup costs disk and git process time, so keep it opt-in for mutating/parallel-edit stages.

When an isolated agent fails (a timeout, a skip, an exhausted schema contract, a provider error that will not be retried), the engine captures its patch before removing the worktree, under its own 10-second limit because the agent's signal is already aborted. A non-empty patch of at most 16 MiB is written to `.pi/.workflow-runs/<run-id>.<label>.patch`, its label reduced to letters, digits, `-` and `_` and numbered when it repeats; the path goes into the error's `details.patchPath`, and the Health block's `Salvaged patches:` line names it. The file is pruned with the run's record. Review a salvaged patch before applying it with `git apply`: the agent did not finish.

Cleanup is a required finalizer. The engine attempts every registered worktree removal, retains failed paths for another cleanup attempt, and fails the workflow with the aggregated cleanup error if any worktree still cannot be removed. Advisory finalizers such as UI snapshots and journal pruning do not replace an otherwise valid workflow result.

### Compose workflows

`workflow(ref, args?)` runs a registered workflow by name, or an inline-format script file via `{ scriptPath }`, as a sub-step, returning its result. `args` is a string or any JSON value, which the child reads as `input` and, as text, `args`. The child shares the parent run's concurrency cap, total-agent limit, budget, per-agent timeout, abort signal, and perf timing, and its phases nest under `<name> ▸ <phase>` in the live UI.

A third argument gives the child an allotment of the parent's capacity, `{ maxAgents?, budget? }`. Its `api.agents` and `api.budget` show that slice: it may start at most `maxAgents` live agents, or what the parent has left if that is fewer, and its budget total is the smaller of `budget` and what the parent's ordinary agents have left when it starts. Every call it makes still counts against the parent. Give sub-workflows run side by side explicit allotments, so the first to start cannot spend what the others planned on.

```ts
export default async function run({ workflow }: WorkflowApi) {
  const review = await workflow("code-review", "HEAD~3", { maxAgents: 24, budget: 300_000 });
  const audit = await workflow({ scriptPath: "scripts/audit.js" }, { paths: ["src/"], strict: true });
  return { review, audit };
}
```

A `scriptPath` is resolved against the workflow cwd and must name a regular file of at most 1 MiB; the file follows the [inline workflow rules](#author-an-inline-workflow) and is fingerprinted by content like an inline script. Nesting is one level only: calling `workflow()` from inside a sub-workflow rejects. Resolution throws on an unknown name, an unreadable `scriptPath`, or a script that does not compile. Inside `parallel()` or `pipeline()`, recoverable branch errors become `null` results, so filter nulls before synthesis; a genuine run abort still rejects. A failed sub-step is logged as `workflow <name> failed: ...` and counted as a sub-workflow failure, not as a script error of the parent.

### Classify between stages

`classify(context, opts?)` answers typed `choice`, `score`, or `bool` questions about JSON `state` with one of pi's classifier models (for example TypeSafe Jev or Cloudflare Clef), using the host's credentials and no chat session. It suits cheap gates between stages, such as deduplicating findings or deciding which items need a follow-up agent.

```ts
const answers = await api.classify(
  {
    state: { finding },
    questions: {
      followUp: { type: "bool", instructions: "Does this finding need verification?", criteria: { true: "Plausible but unproven", false: "Clearly settled" } },
    },
  },
  { label: `triage:${finding.id}` },
);
if (answers.followUp?.type === "bool" && answers.followUp.probability > 0.5) { /* verify it */ }
```

Without `opts.model` ("provider/id"), the first classifier with working credentials is used. Calls share the run's concurrency cap, count toward usage and the budget, and are not journaled, so a resumed run classifies again. When no classifier is configured the call rejects with a recoverable error, so guard it or let `parallel()` turn it into `null`.

### Where workflows live

Guaranteed built-ins are statically registered:

1. Add `.pi/extensions/pi-workflow-engine/workflows/<name>.ts`.
2. Import it in `.pi/extensions/pi-workflow-engine/src/workflows.ts`.
3. Add a `defineBuiltinWorkflow(mod, "<name>.ts")` entry to `BUILTIN_WORKFLOW_DEFINITIONS`.

Saved scripts are workflows in the [inline script format](#author-an-inline-workflow) kept as `*.js` files:

- `<project>/.pi/workflows/*.js`: project workflows, shared through the repository.
- `~/.pi/agent/workflows/*.js` (pi's configured agent directory): user workflows, next to the `.ts` drop-ins.

They compile like an inline `script`, with the injected `Type` and no imports, so they share pi's typebox, unlike `.ts` drop-ins, and they are fingerprinted by content, so `--resume` and `/workflow:runs` resume and restart them like built-ins. Project scripts load only when pi reports the project as trusted (`ctx.isProjectTrusted()`). pi itself does not ask for trust because of `.pi/workflows` alone, so a folder with no other protected project resources counts as trusted; review a repository's `.pi/workflows` before running them. Files starting with `_` or `.` and scripts that do not compile, lint errors included, are skipped with a stderr note.

Drop-in workflows are also discovered best-effort from:

- `~/.pi/agent/workflows/*.ts`: the user-level drop-in directory, which survives `pi update`.
- The extension's own `workflows/*.ts` directory: `.pi/extensions/pi-workflow-engine/workflows/` in a working copy or a project-vendored copy. Files added to an installed package are replaced by `pi update`.

When two sources define the same name, the first wins: built-ins, project scripts, the extension's `.ts` drop-ins, user scripts, then user `.ts` drop-ins. Saved scripts are read again on every lookup, so a script added or edited mid-session runs by name (tool `name`, `/workflow <name>`, `workflow("<name>")`, `/workflow:runs`) with its current content at once. The `<workflows>` catalog stays as it was built for the session, to keep the provider's prompt cache, so a new script joins it from the next session. `.ts` drop-ins are loaded once per process: use `/workflow <name> --refresh` after adding or editing one.

## Author an inline workflow

Inline workflows are passed to the `workflow` tool as a script string. They are useful for one-off dynamax orchestration.

```ts
export const meta = {
  name: "inline-review",
  description: "One-off focused review.",
};

export default async function run({ agent, parallel, phase, args }) {
  phase("Find");
  const Finding = Type.Object({ summary: Type.String() });
  const tools = ["read", "grep", "find", "ls"];
  const findings = await parallel([
    () => agent(`Find correctness issues: ${args}`, { schema: Finding, profile: "small", tools }),
    () => agent(`Find edge cases: ${args}`, { schema: Finding, profile: "small", tools }),
  ]);
  return { summary: JSON.stringify(findings) };
}
```

Inline rules:

- start with `export const meta = { ... }`;
- default-export an async workflow function;
- write plain JavaScript: the script compiles in-process, so TypeScript annotations do not parse;
- no imports or dynamic `import()`;
- use the injected `Type` object for schemas;
- request `profile: "small"`, `"medium"`, or `"big"` instead of hard-coding provider models when the stage is portable;
- add `skills: ["skill-name"]` per `agent()` call when a subagent should use a pi skill; no skills are exposed by default;
- no extra exports or code after the default export;
- fan out with `parallel()` or `pipeline()`, never `Promise.all`, `Promise.allSettled`, or `Promise.race` over `agent()` or `workflow()` calls;
- await every `agent()`, `classify()` and `workflow()` call. `items.forEach(async (item) => ...)` returns before its calls finish; when the script returns, calls still running are stopped (the run's outcome is unchanged), logged as `N agent calls were still running when the workflow returned (missing await, e.g. forEach(async ...)?)`, and counted as `orphaned_call`, and their results are lost.

The compiler lints the script's code (not its strings or comments). It rejects `Promise.all`, `Promise.allSettled`, or `Promise.race` whose argument calls `agent(` or `workflow(`, with the line and the `parallel()`/`pipeline()` call to use instead: those combinators discard sibling results on the first failure, bypass the submission limit, or leave losing agents running. Calls inside a nested `parallel(` or `pipeline(` do not count, so running two fan-outs at once with `Promise.all` compiles. It warns, without rejecting, about `phase(` inside a `parallel(`, `pipeline(`, or `.map(` callback, where concurrent branches race on the one shared phase (`phase_in_fan_out`). The lint applies to every compiled script: a tool `script` or `scriptPath`, a saved `.js` workflow, a `workflow({ scriptPath })` child, and a `/workflow:runs` relaunch.

Every run, saved TypeScript workflows included, also checks each `agent()` call's options and reports three authoring warnings, each logged once per label pattern (digits as `#`, at most three per kind) and summarized in the Health block:

- `default_tools`: no `tools`, `toolHints`, or isolation, so the agent got pi's default tools, `edit` and `write` included, in the shared checkout;
- `no_model_route`: no `model`, `profile`, or phase profile, so the agent ran on the host model;
- `undeclared_phase`: a `phase` option that is not a `meta.phases` title (checked only when `meta.phases` is declared), so no phase profile applied.

Inline workflows run in-process with extension permissions, so treat them as trusted task automation.

The host agent's reference for writing these scripts is the bundled `workflow-authoring` skill (`skills/workflow-authoring/SKILL.md`). The `workflow` tool's guidelines stay short (the opt-in rule, the target and `Type` rules, profiles, the worktree return shape, host MCP reach, and the run-mode flags) and tell the model to read the skill before it writes or edits a script. The skill covers the full API, why fan-out uses `api.parallel` rather than `Promise.all` and defaults to `api.pipeline`, verification and completeness patterns, budget loops and reservations, agent limits and salvage, provider limits, worktree edits, resume, and saving a reusable workflow.

The tool also takes `scriptPath` in place of `script`: a regular file of at most 1 MiB holding an inline script, relative to the working directory. Each tool call gives exactly one of `name`, `script`, or `scriptPath`. Every inline run saves its script as `.pi/.workflow-runs/<run-id>.script.js` and names it in the result, so iterating does not need the script pasted again: edit that file in place, then call the tool with `scriptPath` set to it and `resumeFromRunId` set to the previous run. Replayable agent calls (see [Resume a run](#resume-a-run)) that the edit left unchanged are reused; edited and new calls run live. Edit the persisted file rather than a copy: `.pi/.workflow-runs/` is excluded from the repository state that shared `resume: "read-only"` calls are bound to, while editing any other copy inside the repository, or a saved `.pi/workflows/*.js` script, changes that state, so every shared read-only call misses and runs live, and `resumeTrust` no longer applies.

### Check a script without running it

`validateOnly: true` checks a `script`, a `scriptPath`, or a registered `name` without starting a run: no run record, agent, or budget is used, and every other option is ignored.

```text
Validated workflow script auth-audit without running it: no run record, agent or budget was used.
Meta: name "auth-audit" · phases Find (small), Verify · description "Audit the auth middleware."
agent() call sites: 3 (a static count: a call inside a loop or map runs once per item)
Lint: 1 warning
- warning at script line 14: phase_in_fan_out: phase() inside a parallel/pipeline/map callback races across the concurrent branches; pass phase in each agent()'s options instead
Workflow capacity: per run, at most 64 agents in all (maxAgents) and 8 at once (concurrency), ...
Tool hints: search → grep, find; external-search → mcp__tavily__search (its MCP tools reach agents only in synchronous workflow tool runs)
```

A script is compiled and linted exactly as a run would, but lint errors are listed with their lines instead of thrown; the call is still marked failed when it has any, since a run would reject the script. A syntax error is a failed call as usual. A registered workflow reports its meta, and a saved `.js` script the lint warnings it compiled with; its `agent(` calls are not counted. The tool hint line lists the installed tools each `toolHints` category would add now; host MCP tools count for `external-search` only, and only a synchronous run can use them. A `validateOnly` call waits for every MCP server that connects, so that list is complete.

## Runtime knobs

Only tune these when a workflow is too slow, too expensive, or too noisy. The host agent leaves `concurrency`, `parallelSubmissionLimit` and `perf` unset on a `workflow` tool call unless you ask or a provider rate-limits: a lower cap only makes agents wait for a slot, and the Time line already reports timing.

| Knob | Meaning |
| --- | --- |
| `--concurrency=N` / `PI_WORKFLOW_CONCURRENCY=N` | Cap concurrent subagents. Default is `min(8, max(2, CPU count))`. The `workflow` tool's `concurrency` overrides it per call, and a run's Time line calls a cap below it a throttle. |
| `--parallel-limit=N` / `PI_WORKFLOW_PARALLEL_SUBMISSION_LIMIT=N` | Limit eager `parallel()` submission and the `pipeline()` item chains in flight at once, so an early item's later stages never queue behind every item's first stage. Default twice the concurrency; the concurrency cap already bounds running agents. |
| `PI_WORKFLOW_GLOBAL_CONCURRENCY=N` | Cap agents running at once across every workflow run in the pi process, so a synchronous run beside background runs does not multiply the load on one provider. Default the larger of `8` and the run's own concurrency, so a run alone is never held below its cap; values are clamped to `1`–`256`. A run takes this slot after its own, and work an agent starts inside its slot (a nested run through an allowlisted `workflow` tool) runs within it. Waits count as `global_slot_wait`. |
| `--max-agents=N` / `PI_WORKFLOW_MAX_AGENTS=N` | Cap live model calls across the complete run, including sub-workflows. Default `64`; values are clamped to `1`–`10000`. Replay hits do not consume the cap. The `workflow` tool field is `maxAgents`. This is independent of the `/workflow:size` prompt guideline. |
| `--agent-timeout-ms=N` / `PI_WORKFLOW_AGENT_TIMEOUT_MS=N` | Abort one live agent after this duration. Default `1800000` (30 minutes); values are clamped to `1000`–`86400000`. At 80% of it the agent is asked to finish; at the limit the session is aborted, its partial text and any isolated patch are salvaged, and its worktree is cleaned up. An agent's `timeoutMs` can only shorten it (see [Agent limits and salvage](#agent-limits-and-salvage)). The `workflow` tool field is `agentTimeoutMs`. |
| `--agent-retries=N` / `PI_WORKFLOW_AGENT_RETRIES=N` | Restart the whole agent after a transient provider or transport failure that pi's in-session turn retry could not recover. Default `0`; values are clamped to `0`–`10`. The delay is drawn at random up to a ceiling that starts at one second, doubles, and caps at 30 seconds (full jitter), and is waited out outside the agent's concurrency slot. The `workflow` tool field is `agentRetries`. |
| `--budget=N` / `PI_WORKFLOW_BUDGET=N` | Set an output-token ceiling across subagent attempts, failed provider attempts and running agents' finished turns included. It is checked between turns: `agent()` throws `WorkflowBudgetExceededError` once it is spent, and a running agent whose tool turn reaches it is asked to finish and stopped if it takes another tool turn, so a run can end over it by what its running agents spend on that turn and their answers. The `workflow` tool has no budget field; see [Turn budget directive](#turn-budget-directive). |
| `--perf` / `PI_WORKFLOW_PERF=1` | Include internal timing aggregates, for profiling the engine itself. Every result's Time line already reports wall time, queue wait, and the slowest agents. Usage/cost totals are reported separately from perf. |
| `PI_WORKFLOW_LANE_ITEM_LIMIT=N` | Cap retained progress lane items. |

These controls bound different dimensions: concurrency limits how many agents
are active together, `max-agents` limits how many live model calls the run may
start in total, `agent-timeout-ms` bounds one active call (including retry
backoff), and `budget` limits output tokens, running agents' included. Every agent restart consumes
another live-agent admission and remains inside the original timeout, budget,
and abort scope. Usage from failed attempts is retained, so it can exhaust the
budget before the next retry begins. Host cancellation takes precedence over
limit and timeout failures.

### Turn budget directive

Put a standalone `+N` token in a prompt to give that turn's workflow runs one
shared output-token pool:

```text
dynamax +500k review this branch and verify every finding
+1.5m map every caller of the old API, then propose the migration
```

The token takes `k` or `m` suffixes in either case (`+500k`, `+1.5m`, `+2M`) or
a plain count (`+250000`). It must follow the start of the prompt or whitespace
and end at whitespace, punctuation, or the end, so `C++`, `a+500k`, or `+500kb`
do not count, and values under 1,000 tokens are ignored so a `+1` in ordinary
prose never caps a run. The first such token in a typed prompt wins; prompts
that extensions send are not read.

While the pool is active, every `workflow` tool call draws on it, synchronous or
background: the run's budget is what the pool has left as it starts (clamped to
the run budget range), and the run counts its output tokens against the pool
live, as each of its agents' turns ends. Runs that overlap (several `workflow`
calls in one assistant message, a wake group of background runs, or a
synchronous run beside background ones) run at once, each seeing what the
others have spent so far; an agent starts only while the pool has room, so
together they stop where the pool does. A run settles its spend into the pool
once as it ends, completed, failed, stopped or paused alike. When less than one
token remains, the tool refuses the call and tells the agent the turn's budget
is spent. Every `workflow` and `workflow_runs` result, a refusal included, and
a background delivery that wakes the request's next turn, ends with the pool's
state as of that moment, so the host sizes its next run from the pool rather
than from the run budgets it saw:

```text
Turn budget: 312k of 500k output tokens left; 2 running workflow runs are still spending from it
```

The pool clears when the run that received the prompt settles, so it still
covers the run after pi retries a provider error or compacts an overflowing
context within that run.

The `workflow` tool has no `budget` field, so the host agent cannot choose a
ceiling: one it guesses can run out before a run's final stage. Without a pool,
a tool run takes `PI_WORKFLOW_BUDGET` if it is set and is otherwise unbudgeted.

A turn a background run's delivery wakes draws on the same pool while this
process holds it, and that delivery ends with the pool's `Turn budget:` line, so
the woken turn knows what is left before it starts another run. Each run's record keeps the pool's id and total (`turnPool`),
so after a restart the woken turn, and an automatic provider-limit resume, draw
on the pool rebuilt from the records of every run that drew on it, each counted
by its own output tokens: runs that overlapped are neither missed nor counted
twice.

Inside a run, the budget is checked between turns, not inside one: spend
counts each running agent's turns as they end, a running agent whose tool turn
reaches the budget or the pool's end is asked to finish now and stopped if it
takes another tool turn, and `agent()` rejects with `WorkflowBudgetExceededError`
once nothing is left. A run, and a turn's pool across all its runs, can
therefore end over budget by what each agent running at that moment, in any of
those runs, spends on the turn that crossed it and on its answer; the engine
sends no re-prompt (a schema repair or an empty-answer retry) once the budget or
the agent's own cap is spent. `reserve` headroom is kept from the run's own
ordinary agents, not from that overshoot, nor from the pool's other runs. A
script can keep part of the budget for its final stage: `api.budget.reserve(n)`
sets `n` tokens aside inside the total that only `agent({ reserve: true })`
calls may use, so a fan-out that spends the rest still leaves room for the
synthesis. Ordinary agents see `budget.remaining()` net of the reservation,
refusals name it, and the Health block shows it (`Budget: 40k of 300k output
tokens reserved for reserve: true agents`). `maxOutputTokens` caps one agent
within the budget, and a sub-workflow's `budget` allotment caps its slice (see
[Compose workflows](#compose-workflows)).

### Provider limits and retries

Transient provider failures are retried in two layers. First, each subagent
inherits pi's session-level automatic retry from your pi `retry` settings, with
its retry count raised to 6 for subagents only (pi's default is 3; the change
lives in the subagent's own in-memory settings and is never saved). Retry you
turned off stays off, and a higher count you set is kept. It retries the failed
turn in place with pi's own backoff, keeping the agent's earlier tool work; each
attempt is logged in the workflow progress log (`turn_retry` in the Health
block), and usage from failed attempts is still recorded. Only when those
retries are exhausted does `--agent-retries` restart the agent from scratch,
after a fully jittered backoff that it waits out without holding a concurrency
slot. A `classify()` call that fails on a retryable provider error is asked once
more after a jittered delay (`classify_retry`). Invalid models, schema-contract
failures, exhausted budgets, agent limits, worktree failures, timeouts, and host
aborts are never provider-retried.

Rate limits and usage windows are told apart. A usage window is a quota or
usage-window message, a failure pi does not class as retryable, or a reset more
than 5 minutes off; any other rate limit is a throttle.

- **Throttle.** The provider cools down for the reset the message names, or for
  a backoff that starts at 10 seconds, doubles with each consecutive episode up
  to 2 minutes, and is jittered so runs throttled together do not restart
  together. Agents not yet started on that provider wait for the cooldown
  before taking a slot; running agents carry on and pi retries their turn.
  The log names each cooldown (`anthropic throttled: cooldown 30s`) and the
  Health block's `Provider cooldown:` line says how long new agents waited.
- **Usage window in a synchronous run.** The first agent to meet it stops pi's
  retries of its turn and the run admits no new live agent: later `agent()`
  calls reject at once with the recoverable `WORKFLOW_PROVIDER_USAGE_LIMIT`
  (a `null` slot inside `parallel()`), while agents already running finish.
  The Health block's `Provider usage limit:` line names the reset time, and the
  `Next:` line the resume call to make after it. A synchronous run is never
  resumed in the background on its own.
- **Usage window in a background run.** The run pauses, as described under
  [Background workflows](#background-workflows), and resumes automatically only
  with `autoResumeOnUsageLimit`.

pi-workflow-engine 0.12.0 and 0.13.0 wrote `"retry": {"enabled": false}` into
`~/.pi/agent/settings.json` whenever a workflow ran, which disables automatic
retry for the host session and every subagent. Workflow runs log a warning while
that setting is in effect; remove it unless you disabled retry on purpose.

## Common fixes

- **Unknown workflow**: confirm the extension is loaded with `pi list`; use `--refresh` for new drop-ins.
- **Inline compile error**: the message names the script line and the tool result quotes it; check the inline rules above.
- **Null slots or script errors in the Health block**: fix the script line it names, then make the `Next:` call it ends with to resume the run.
- **Slow run**: lower fan-out or set `thinkingLevel`. A Time line that says `throttled` means a concurrency override held agents back; drop it unless a provider rate-limits.
- **Budget exhausted**: narrow the target, raise `--budget`, reduce fan-out/concurrency, or guard custom loops with `api.budget.remaining()`. When a fan-out leaves its synthesis nothing, `api.budget.reserve()` the synthesis's share first and give that agent `reserve: true`.
- **Idle agent**: an agent marked `idle` has done nothing for a while; skip it with `s` twice in the inspector, or give its `agent()` call a `timeoutMs` or `maxTurns` next time. Its error keeps its partial text, and an isolated agent's changes are kept as a patch.
- **Provider usage limit**: wait until the reset the Health block names, then make its `Next:` call to resume the run.
- **Duplicate command/tool warnings while developing**: avoid loading both the global package and the working copy.

### Advisory evidence and coverage

`code-review`, `diagnose`, and `perf-review` retain candidate IDs
from discovery through verification and synthesis. Findings contain
`sourceCandidateIds`; merged findings retain all contributing IDs, locations, and
evidence. Code review uses `reviewAnchor` for the changed line that caused the
finding. Other `locations` can identify unchanged callers or related files.

These results include `status` (`complete` or `incomplete`), `coverage` with
expected/completed/failed branch counts and failure reasons, `gaps`, and the
`verification` records. Failed verification is not a refutation. Verifiers use
`NOT_SUBSTANTIATED` when evidence is insufficient and `REFUTED` for concrete
disproof. A failed finder or verifier prevents a clean conclusion. If synthesis
fails, the result retains verified records and reports incomplete coverage.
Synthesis selects or merges IDs; the workflow reconstructs evidence-bearing
fields from those records.

Each lens verifies at most the per-lens candidate count its finder prompt
states (six per `code-review` angle, four or five for the other workflows).
When a finder returns more, the workflow logs how many it cut from that lens.
`stats.candidates` counts everything the finders returned, and `stats.dropped`
counts the candidates never verified: those over a lens cap, duplicates, and
out-of-scope candidates.

### Duplicate candidates

Lenses often report the same defect in different words. When a TypeSafe Jev
classifier is reachable (TypeSafe directly, OpenRouter, Cloudflare Workers AI,
Vercel AI Gateway, or OpenCode Zen), these three workflows ask it whether
each pair of candidates in the same file describes one defect. Before
verification, a candidate joins a group only when the classifier is at least 80%
sure it matches every member, so each defect gets one verifier. Merged
candidates keep all of their source IDs, locations, impacts, and evidence, and
the verifier sees the other wordings as "Also reported as" evidence. If the
first comparison fails (no Jev credentials, a bad key, a rate limit), the merge
is skipped.

Measured on GPT-6.1 Sol code reviews with planted bugs, the merge cut verifier
agents and cost by about 40% (e.g. 29 → 18 agents, $0.60 → $0.37 list price on
a small diff; 22 → 14 agents, $1.74 → $0.89 on a 160 KB diff). In every
instrumented run, each planted bug that a finder proposed reached the final
report, with or without merging.

### Selective adversarial challenges

Add `--challenge` to `code-review`, `diagnose`, or `perf-review` to challenge up to three uncertain or
high-risk findings. `--challenge=N` requires a non-negative integer and sets the
limit, capped at ten; zero disables it. Invalid values stop the workflow before
agents start. Ordinary confirmed, low-risk findings bypass this stage.

```text
/workflow code-review --challenge=2
/workflow diagnose --challenge failing retry test
```

The challenger tries to disprove the finding or identify an alternative cause.
A separate adjudicator receives both sides. Unresolved disagreement remains
`NOT_SUBSTANTIATED`; finding no counterexample does not upgrade confidence.
Custom workflows can use the `challengeFindings` recipe with `maxChallenges`
and a `shouldChallenge` predicate, including selection based on domain-specific
severity. It uses the existing `agent` and settled `parallel` calls.

### Independently validated repair candidates

The results viewer's fix action produces candidate patches in disposable
worktrees. Each candidate retains the implementer's report separately from its
`validation` record: reviewed baseline fingerprint, baseline commit, patch
SHA-256, evaluator decision, executed commands, output, and process results.

A fresh evaluator receives the exact reviewed baseline plus captured patch.
The engine reconstructs another workspace and executes the evaluator's focused
checks. Where applicable, a test-only patch and expected failure text let it
check that a regression fails on the original baseline and passes after repair.
Outcomes are `verified`, `rejected`, `blocked`, or `no-patch`. Missing required
validation blocks verification. An empty patch does not prove that a finding
needs no repair. Rejected and blocked candidates retain their patch and failure
evidence for inspection. Cleanup failures also retain the validation evidence and
record a `cleanupError`; a passed candidate becomes `blocked` if cleanup fails,
while a rejected candidate remains `rejected`.

Isolated agent results now include `baselineOid`. For independent evaluation,
`agent()` accepts `candidatePatch: { baselineOid, patch }` with
`isolation: "worktree"`; the engine checks the fresh baseline before applying
it. Worktree isolation separates filesystem state; it is not a security sandbox.
