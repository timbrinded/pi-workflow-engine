import { CustomEditor, type BeforeAgentStartEvent, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import type { EditorComponent } from "@earendil-works/pi-tui";
import { createSharedBudgetPool, type SharedBudgetPool } from "./budget.ts";
import { completeCurrentArgument } from "./command-completions.ts";
import type { DynamaxShortcuts } from "./dynamax-shortcuts.ts";
import { appendSectionToForcedPrompt } from "./prompt-sections.ts";
import { sessionKey } from "./session-identity.ts";
import { formatCount } from "./text.ts";
import { WORKFLOW_TOOL_NAME } from "./types.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import { dot, GLYPH } from "./ui/kit.ts";
import { setWorkflowInspectorShortcut } from "./ui/workflow-widget.ts";
import {
  decorateDynamaxEditor,
  resolveDynamaxEffect,
  type DynamaxAnimationScheduler,
  type DynamaxEditorDecoration,
  type DynamaxEffect,
} from "./ui/dynamax-editor-decoration.ts";

export interface DynamaxState {
  sticky: boolean;
  oneShotPending: boolean;
  turnActive: boolean;
  /**
   * Waking deliveries of background runs started under Dynamax, oldest first. pi starts one turn per delivery, in
   * the order they were sent, and each such turn continues its run's request on that request's turn pool.
   */
  continuations: DynamaxPendingContinuation[];
  /** When the user last switched Dynamax off: a run requested before then continues nothing when it wakes the agent. */
  switchedOffAt?: number;
}

/** A woken turn still to start that continues a Dynamax request. */
export interface DynamaxPendingContinuation {
  /**
   * The request's own pool, which the woken turn's runs draw on: the live one while this process holds it, else
   * one rebuilt from the records of every run that drew on it. Absent when the request set no pool.
   */
  readonly pool?: DynamaxTurnBudget;
}

/**
 * The output-token pool a `+500k`-style directive in the user's prompt sets for that request's workflow runs: one
 * live account every run of the request draws on at once, synchronous and background, so together they never
 * start an agent once it is spent (see {@link SharedBudgetPool}).
 */
export type DynamaxTurnBudget = SharedBudgetPool;

export interface DynamaxRuntime {
  state: DynamaxState;
  /** Set by a budget directive in a user prompt, cleared when that run settles. */
  turnBudget?: DynamaxTurnBudget;
}

export type DynamaxRuntimeStore = Map<string, DynamaxRuntime>;

export interface DynamaxRegistrationOptions {
  openInspector: (ctx: ExtensionContext) => Promise<void> | void;
  effect?: DynamaxEffect;
  animationScheduler?: DynamaxAnimationScheduler;
}

export interface DynamaxHandle {
  /** Opt the next agent run in. The `input` hook ignores prompts this extension sends (pi tags them `source: "extension"`). */
  markOneShot(ctx: ExtensionContext): void;
  /** The current turn's output-token pool, when the user's prompt set one. */
  turnBudget(ctx: ExtensionContext): DynamaxTurnBudget | undefined;
  /** Whether Dynamax covers this session now: sticky, a pending one-shot or continuation, or such a turn in progress. */
  isActive(ctx: ExtensionContext): boolean;
  /**
   * Opt in the turn a background run's waking delivery starts, which continues the Dynamax request the run
   * started under (made at `requestedAt`), and give that turn the request's turn pool. A request the user
   * switched Dynamax off after continues nothing.
   */
  armContinuation(
    ctx: ExtensionContext,
    continuation: { readonly pool?: DynamaxTurnBudget; readonly requestedAt: number },
  ): void;
}

export const DYNAMAX_TOKEN_PATTERN = /(^|[^A-Za-z0-9_])dynamax([^A-Za-z0-9_]|$)/i;
/** `+500k`, `+1.5m`, `+2M`, `+250000`: after the start or whitespace, before the end, whitespace, or punctuation. */
export const BUDGET_DIRECTIVE_PATTERN = /(?:^|\s)\+(\d+(?:\.\d+)?)([km]?)(?=$|\s|[.,;:!?)\]}"'])/i;
/** Smaller values are ignored, so a `+1` or `+2` in ordinary prose never caps a run at a few tokens. */
export const BUDGET_DIRECTIVE_MIN_TOKENS = 1_000;
const BUDGET_DIRECTIVE_MULTIPLIERS: Readonly<Record<string, number>> = { "": 1, k: 1_000, m: 1_000_000 };
export const DYNAMAX_STATUS_KEY = "dynamax";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;

interface DynamaxEditorInstallation {
  factory: EditorFactory;
  previousFactory: EditorFactory | undefined;
  decorations: Set<DynamaxEditorDecoration>;
}

function disposeDynamaxDecorations(decorations: Set<DynamaxEditorDecoration>): void {
  for (const decoration of decorations) decoration.dispose();
  decorations.clear();
}

/** With no argument the command toggles sticky mode, so these name only the explicit forms. */
const DYNAMAX_ACTION_COMPLETIONS = [
  { value: "on", description: "Make workflow orchestration the default for this session" },
  { value: "off", description: "Disable sticky and pending Dynamax modes" },
  { value: "status", description: "Show the current Dynamax state" },
] as const;

/** System prompt section pi wraps as `<dynamax>`; adding or dropping it appends a section patch instead of rewriting the prompt. */
export const DYNAMAX_SECTION = "dynamax";

/**
 * Only the opt-in itself: the workflow tool's guidelines send the model to the workflow-authoring
 * skill, which carries the authoring rules and patterns.
 */
export const DYNAMAX_REMINDER =
  "The user opted into dynamax multi-agent orchestration for this request, so the workflow tool is permitted. " +
  "Run a registered workflow by name, or author an inline workflow script when none fits, following the workflow tool's guidelines.";

/** Sticky mode is a standing default for the session, not a one-request permission. */
export const DYNAMAX_STICKY_REMINDER =
  "Dynamax is on for this session. Orchestrate every substantive task with the workflow tool by default: " +
  "scout inline first to find the work list, then run one single-phase workflow per phase (understand, design, implement, review) " +
  "and read each result before choosing the next. Lean toward adversarial verification of findings. " +
  "You may run an independent long-running phase with background: true; its completion wakes you, " +
  "and runs that share a wakeGroup wake you once, when the last of them settles. " +
  "Work without a workflow only for conversational turns and trivial or already-verified edits.";

/** The turn a background run's completion starts, when the run began under a one-request opt-in. */
export const DYNAMAX_CONTINUATION_REMINDER =
  "This turn continues the dynamax request whose background workflow just finished, so the workflow tool is still permitted: " +
  "keep orchestrating that request with it, within what is left of any output-token budget the user set.";

export function createDynamaxState(): DynamaxState {
  return { sticky: false, oneShotPending: false, turnActive: false, continuations: [] };
}

export function createDynamaxRuntime(): DynamaxRuntime {
  return { state: createDynamaxState() };
}

export function getDynamaxRuntime(store: DynamaxRuntimeStore, ctx: Pick<ExtensionContext, "sessionManager">): DynamaxRuntime {
  const key = sessionKey(ctx);
  const existing = store.get(key);
  if (existing) return existing;
  const runtime = createDynamaxRuntime();
  store.set(key, runtime);
  return runtime;
}

export function hasDynamaxToken(text: string): boolean {
  return DYNAMAX_TOKEN_PATTERN.test(text);
}

/** The output tokens the first budget directive in `text` asks for, if any. */
export function parseBudgetDirective(text: string): number | undefined {
  const match = BUDGET_DIRECTIVE_PATTERN.exec(text);
  if (!match) return undefined;
  const multiplier = BUDGET_DIRECTIVE_MULTIPLIERS[(match[2] ?? "").toLowerCase()] ?? 1;
  // Round, not floor: 2.3 * 1000 is 2299.999... in floating point.
  const tokens = Math.round(Number(match[1]) * multiplier);
  return Number.isSafeInteger(tokens) && tokens >= BUDGET_DIRECTIVE_MIN_TOKENS ? tokens : undefined;
}

/** The pool a `+N` directive sets: a fresh account of `total` output tokens shared by every run of the request. */
export function createDynamaxTurnBudget(total: number): DynamaxTurnBudget {
  return createSharedBudgetPool(total);
}

/** `Turn budget: 312k of 500k output tokens left`, naming the running runs whose spend can still lower it. */
export function formatTurnBudgetLine(pool: DynamaxTurnBudget): string {
  const running = pool.running();
  const line = `Turn budget: ${formatCount(pool.remaining())} of ${formatCount(pool.total)} output tokens left`;
  if (running === 0) return line;
  return `${line}; ${running} running workflow ${running === 1 ? "run is" : "runs are"} still spending from it`;
}

/** Why a run cannot start: the user's turn pool has less than a run's minimum left, `running` runs still drawing on it. */
export function turnBudgetSpentMessage(total: number, running: number): string {
  const spentBy = running > 0
    ? `its workflow runs, ${running} of them still running, spent it`
    : "its earlier workflow runs spent it";
  return `The user's +${total} output-token budget for this turn is spent: ${spentBy}. Do not start another workflow this turn unless the user raises the budget.`;
}

export type DynamaxTurnBudgetResolution =
  | { readonly kind: "budget"; readonly budget: number | undefined }
  /** Less than a run's minimum is left; `running` runs still draw on the pool. */
  | { readonly kind: "spent"; readonly total: number; readonly running: number };

/**
 * A tool run's budget. Only the user sets one: without a turn pool this adds none. Under a pool the run's own
 * budget is what the pool has left as it starts, clamped to the run budget range, and the run draws on the pool
 * live beside every other run of the turn, so its agents also stop once the pool is spent. A pool with less than
 * `min` left is spent.
 */
export function resolveTurnBudget(
  pool: DynamaxTurnBudget | undefined,
  range: { readonly min: number; readonly max: number },
): DynamaxTurnBudgetResolution {
  if (pool === undefined) return { kind: "budget", budget: undefined };
  const remaining = pool.remaining();
  if (remaining < range.min) return { kind: "spent", total: pool.total, running: pool.running() };
  return { kind: "budget", budget: Math.min(range.max, Math.floor(remaining)) };
}

export function markDynamaxOneShot(state: DynamaxState): void {
  state.oneShotPending = true;
}

export function enableDynamaxSticky(state: DynamaxState): void {
  state.sticky = true;
}

/** The user switched Dynamax off at `at`, so a background run requested before then no longer continues its request. */
export function clearDynamax(state: DynamaxState, at = Date.now()): void {
  state.sticky = false;
  state.oneShotPending = false;
  state.turnActive = false;
  state.continuations = [];
  state.switchedOffAt = at;
}

export function isDynamaxActive(state: DynamaxState): boolean {
  return state.sticky || state.oneShotPending || state.turnActive || state.continuations.length > 0;
}

export function describeDynamaxState(state: DynamaxState): string {
  const sticky = state.sticky ? "on" : "off";
  const oneShot = state.oneShotPending ? "pending" : "clear";
  const turn = state.turnActive ? "; active for current turn" : state.continuations.length > 0 ? "; continuing after a background run" : "";
  return `sticky ${sticky}; one-shot ${oneShot}${turn}`;
}

/**
 * Footer status: `◆ dynamax` while sticky, `◆ dynamax · next prompt` while a one-shot waits for its
 * prompt, `◆ dynamax · this turn` while that turn runs. A running workflow names itself in its own
 * status (`◆ repo-scan · Scan 2/3 · 4s`), so this one only states the mode.
 */
export function dynamaxStatusText(state: DynamaxState, theme: Theme): string {
  const mode = state.sticky
    ? undefined
    : state.oneShotPending ? "next prompt" : state.turnActive || state.continuations.length > 0 ? "this turn" : undefined;
  const label = `${theme.fg("accent", GLYPH.workflow)} ${theme.fg("accent", "dynamax")}`;
  return mode ? `${label}${dot(theme)}${theme.fg("muted", mode)}` : label;
}

/**
 * Add the opt-in section for this run and consume a pending one-shot. pi rebuilds `sections` for every
 * run, so an inactive run simply leaves it out and pi records the removal as a patch.
 *
 * Sticky mode covers every run, including one a custom message started (`sendMessage` with
 * `triggerTurn`, such as a background completion). Only a user prompt consumes the one-shot: the
 * opt-in belongs to the request the user typed it in. `continuing` covers the run a waking delivery
 * started, which took up a continuation ({@link takeDynamaxContinuation}).
 */
export function applyDynamaxPromptSection(
  sections: Record<string, string>,
  state: DynamaxState,
  messageType: BeforeAgentStartEvent["messageType"] = "user",
  continuing = false,
): boolean {
  const oneShot = messageType === "user" && state.oneShotPending;
  if (!state.sticky && !oneShot && !continuing) return false;
  if (oneShot) state.oneShotPending = false;
  state.turnActive = true;
  // Each text is constant, so the section stays cache-stable for as long as it applies.
  sections[DYNAMAX_SECTION] = state.sticky ? DYNAMAX_STICKY_REMINDER : oneShot ? DYNAMAX_REMINDER : DYNAMAX_CONTINUATION_REMINDER;
  return true;
}

/**
 * The continuation a run takes up. A run a custom message starts takes the oldest pending one: pi starts one
 * run per waking delivery, in the order they were sent. A user prompt starts a new request, so it drops them all.
 */
export function takeDynamaxContinuation(
  state: DynamaxState,
  messageType: BeforeAgentStartEvent["messageType"],
): DynamaxPendingContinuation | undefined {
  if (messageType === "custom") return state.continuations.shift();
  state.continuations = [];
  return undefined;
}

export function registerDynamax(pi: ExtensionAPI, shortcuts: DynamaxShortcuts, options: DynamaxRegistrationOptions): DynamaxHandle {
  const runtimes: DynamaxRuntimeStore = new Map();
  const effect = options.effect ?? resolveDynamaxEffect();
  setWorkflowInspectorShortcut(shortcuts.inspector);
  let editorInstallation: DynamaxEditorInstallation | undefined;
  const markOneShot = (ctx: ExtensionContext): void => {
    const runtime = getDynamaxRuntime(runtimes, ctx);
    markDynamaxOneShot(runtime.state);
    updateDynamaxSurfaces(ctx, runtime);
  };
  const armContinuation: DynamaxHandle["armContinuation"] = (ctx, { pool, requestedAt }) => {
    const runtime = getDynamaxRuntime(runtimes, ctx);
    const switchedOffAt = runtime.state.switchedOffAt;
    if (switchedOffAt !== undefined && requestedAt <= switchedOffAt) return;
    runtime.state.continuations.push(pool === undefined ? {} : { pool });
    updateDynamaxSurfaces(ctx, runtime);
  };
  const installEditor = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui" || effect === "off") return;
    const previousFactory = ctx.ui.getEditorComponent();
    if (editorInstallation && editorInstallation.factory === previousFactory) return;

    const decorations = new Set<DynamaxEditorDecoration>();
    const installation: DynamaxEditorInstallation = {
      previousFactory,
      decorations,
      factory: (tui, theme, keybindings) => {
        const decorate = (editor: EditorComponent): EditorComponent => {
          const decoration = decorateDynamaxEditor(editor, () => tui.requestRender(), {
            effect,
            scheduler: options.animationScheduler,
            isActive: () => editorInstallation === installation && ctx.ui.getEditorComponent() === installation.factory,
          });
          decorations.add(decoration);
          return decoration.editor;
        };
        if (!previousFactory) return decorate(new CustomEditor(tui, theme, keybindings));

        let editor: EditorComponent;
        try {
          editor = previousFactory(tui, theme, keybindings);
        } catch (error) {
          ctx.ui.notify(
            `Dynamax could not compose the existing custom editor (${unknownErrorMessage(error)}); using pi's stock-compatible CustomEditor so highlighting stays enabled`,
            "warning",
          );
          installation.previousFactory = undefined;
          return decorate(new CustomEditor(tui, theme, keybindings));
        }

        try {
          return decorate(editor);
        } catch (error) {
          ctx.ui.notify(
            `Dynamax could not decorate the existing custom editor (${unknownErrorMessage(error)}); using pi's stock-compatible CustomEditor so highlighting stays enabled`,
            "warning",
          );
          return decorate(new CustomEditor(tui, theme, keybindings));
        }
      },
    };

    try {
      ctx.ui.setEditorComponent(installation.factory);
    } catch (error) {
      disposeDynamaxDecorations(decorations);
      ctx.ui.notify(`Dynamax highlighting could not be installed: ${unknownErrorMessage(error)}`, "error");
      throw error;
    }
    editorInstallation = installation;
  };
  const uninstallEditor = (ctx: ExtensionContext): void => {
    const installation = editorInstallation;
    if (!installation) return;
    editorInstallation = undefined;
    disposeDynamaxDecorations(installation.decorations);
    if (ctx.mode === "tui" && ctx.ui.getEditorComponent() === installation.factory) {
      ctx.ui.setEditorComponent(installation.previousFactory);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    installEditor(ctx);
    updateDynamaxSurfaces(ctx, getDynamaxRuntime(runtimes, ctx));
  });

  pi.on("session_shutdown", (_event, ctx) => {
    uninstallEditor(ctx);
    clearDynamaxSurfaces(ctx);
  });

  pi.on("input", (event, ctx) => {
    if (event.source === "extension") return { action: "continue" };
    if (hasDynamaxToken(event.text)) markOneShot(ctx);
    const budget = parseBudgetDirective(event.text);
    if (budget !== undefined) getDynamaxRuntime(runtimes, ctx).turnBudget = createDynamaxTurnBudget(budget);
    return { action: "continue" };
  });

  pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions;
    // Subagent sessions load this extension but withhold the workflow tool, so a `dynamax` in a
    // subagent prompt must neither permit that tool nor consume the one-shot.
    if (!options.selectedTools.includes(WORKFLOW_TOOL_NAME)) return undefined;
    const runtime = getDynamaxRuntime(runtimes, ctx);
    const continuation = takeDynamaxContinuation(runtime.state, event.messageType);
    if (!applyDynamaxPromptSection(options.sections, runtime.state, event.messageType, continuation !== undefined)) return undefined;
    // A woken turn's own runs draw on the request's pool, the very account its earlier runs, some perhaps still
    // running, draw on; agent_settled clears the turn's reference as for any turn.
    if (continuation !== undefined) runtime.turnBudget = continuation.pool;
    updateDynamaxSurfaces(ctx, runtime);
    return appendSectionToForcedPrompt(options, DYNAMAX_SECTION);
  });

  // Not agent_end: pi emits that per agent loop, and one run continues in fresh loops after a
  // provider retry, overflow compaction, or queued follow-up. agent_settled fires once per run.
  pi.on("agent_settled", (_event, ctx) => {
    const runtime = getDynamaxRuntime(runtimes, ctx);
    if (!runtime.state.sticky) runtime.state.turnActive = false;
    runtime.turnBudget = undefined;
    updateDynamaxSurfaces(ctx, runtime);
  });

  if (shortcuts.inspector) {
    pi.registerShortcut(shortcuts.inspector, {
      description: "Open workflow inspector",
      handler: async (ctx) => {
        await options.openInspector(ctx);
      },
    });
  }

  pi.registerCommand("workflow:dynamax", {
    description: "Toggle sticky Dynamax orchestration for this session: /workflow:dynamax [on|off|status]",
    getArgumentCompletions: (argumentPrefix) => completeCurrentArgument(argumentPrefix, DYNAMAX_ACTION_COMPLETIONS),
    handler: async (args, ctx) => {
      const runtime = getDynamaxRuntime(runtimes, ctx);
      const typed = args.trim().toLowerCase();
      const action = typed === "" ? (runtime.state.sticky ? "off" : "on") : typed;
      if (action === "on") {
        enableDynamaxSticky(runtime.state);
        updateDynamaxSurfaces(ctx, runtime);
        ctx.ui.notify("Dynamax workflow orchestration is on for this session", "info");
        return;
      }
      if (action === "off") {
        clearDynamax(runtime.state);
        updateDynamaxSurfaces(ctx, runtime);
        ctx.ui.notify("Dynamax workflow orchestration is off", "info");
        return;
      }
      if (action === "status") {
        ctx.ui.notify(`Dynamax ${describeDynamaxState(runtime.state)}`, "info");
        return;
      }
      ctx.ui.notify("Usage: /workflow:dynamax [on|off|status] (no argument toggles sticky mode)", "warning");
    },
  });

  return {
    markOneShot,
    turnBudget: (ctx) => getDynamaxRuntime(runtimes, ctx).turnBudget,
    isActive: (ctx) => isDynamaxActive(getDynamaxRuntime(runtimes, ctx).state),
    armContinuation,
  };
}

export function updateDynamaxSurfaces(ctx: Pick<ExtensionContext, "hasUI" | "ui">, runtime: DynamaxRuntime): void {
  if (!ctx.hasUI) return;
  if (!isDynamaxActive(runtime.state)) {
    clearDynamaxSurfaces(ctx);
    return;
  }
  ctx.ui.setStatus(DYNAMAX_STATUS_KEY, dynamaxStatusText(runtime.state, ctx.ui.theme));
}

export function clearDynamaxSurfaces(ctx: Pick<ExtensionContext, "hasUI" | "ui">): void {
  if (!ctx.hasUI) return;
  ctx.ui.setStatus(DYNAMAX_STATUS_KEY, undefined);
}
