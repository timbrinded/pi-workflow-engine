import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createCodemodeExtension,
  defineTool,
  SessionManager,
  VERSION,
  type CreateAgentSessionOptions,
  type CreateAgentSessionServicesOptions,
  type ModelRegistry,
  type SettingsManager,
  type Skill,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { prepareAgentSkillResources } from "./agent-skills.ts";
import { createCodemodeSlotExtension, runToolCallsSequentially } from "./codemode-slots.ts";
import { piQueuesCodemodeWorkers } from "./pi-compat.ts";
import type {
  AgentExecutionOptions,
  AgentProgress,
  AgentRunnerSession,
  RunContext,
} from "./agent-runner-types.ts";
import { raceWithAbort, throwIfAborted } from "./cancellation.ts";
import {
  MAX_SCHEMA_REPAIR_ATTEMPTS,
  WorkflowStructuredOutputError,
} from "./structured-output.ts";
import { providerErrorFromMessages, retryClockNow } from "./agent-retry.ts";
import { throttleProvider } from "./provider-cooldown.ts";
import {
  classifyProviderLimit,
  lastAssistantError,
  providerLimitFromMessages,
  WorkflowProviderUsageLimitError,
  WorkflowUsageLimitReachedError,
  type ProviderUsageLimitDetails,
  type UsageLimitBreaker,
} from "./provider-usage-limit.ts";
import { AgentOutputLimit, wrapUpMessage, type AgentTurnVerdict } from "./agent-output-limit.ts";
import { agentMaxOutputTokens, AgentTurnWatch, type AgentLifecycle, type AgentLifecycleWrapUpReason } from "./agent-lifecycle.ts";
import { completeStructuredAnswer, lastAssistantTextExcerpt, salvageStructuredAnswer } from "./agent-salvage.ts";
import { synchronizeWorkflowModelRuntime } from "./agent-session-providers.ts";
import { hostToolProxy, isMcpToolName, WorkflowHostToolUnavailableError, type HostToolBridge } from "./host-tools.ts";
import { matchesAgentToolHint, WorkflowToolHintUnavailableError } from "./tool-capabilities.ts";
import { parseAgentModelRef } from "./model-ref.ts";
import { truncateText } from "./text.ts";
import { WORKFLOW_RUNS_TOOL_NAME, WORKFLOW_TOOL_NAME, type AgentToolHint } from "./types.ts";

export const FINAL_TOOL = "final_answer";
/** pi's codemode tool; SDK sessions only have it when their resource loader registers the extension. */
export const CODEMODE_TOOL = "codemode";
const needsCodemodeSlots = !piQueuesCodemodeWorkers(VERSION);

/** pi's stock prompt frames a chat with a person; a subagent's last message is program data instead. */
const RETURN_VALUE_FRAMING =
  "Your final message is returned verbatim to the workflow program that started you, as data. " +
  "It is not shown to a person as a chat reply. Make it exactly the output your task asks for, in the format it asks for, " +
  "with no greeting, preamble, narration of your process, or offer of further help.";
/** A schema agent returns its final_answer arguments, not its last message. */
const STRUCTURED_RETURN_VALUE_FRAMING =
  `Your ${FINAL_TOOL} arguments are returned to the workflow program that started you, as data. ` +
  "They are not shown to a person as a chat reply. Fill each field with exactly the content it asks for, " +
  "with no greeting, preamble, narration of your process, or offer of further help.";
const SCHEMA_REPROMPT =
  `You ended your turn without calling the ${FINAL_TOOL} tool, so no result was recorded. ` +
  `Call ${FINAL_TOOL} now with your final answer as its arguments. Do not reply with plain text.`;
const EMPTY_REPROMPT = "Your final message was empty, so no result was recorded. Reply now with the output your task asks for.";
const DEFAULT_SEARCH_BASE_TOOLS = ["read", "bash", "grep", "find", "ls"];
const RETRY_REASON_CHARS = 160;
/**
 * pi's in-session turn retries for a subagent when the user's settings allow fewer: pi's default 3 (2s, 4s, 8s)
 * lasts ~14s, too short for a rate limit, and an unattended fan-out has no one to press retry. Six reach ~2 minutes.
 */
export const SUBAGENT_TURN_RETRIES = 6;
const RETRY_DISABLED_WARNING =
  "pi auto-retry is disabled (retry.enabled: false in pi settings), so subagents will not retry failed provider turns. " +
  "pi-workflow-engine 0.12.0 and 0.13.0 wrote that setting into ~/.pi/agent/settings.json; remove it unless you disabled retry on purpose.";
/** Runs (keyed by their shared progress sink) already warned about disabled pi auto-retry. */
const retryDisabledWarnedRuns = new WeakSet<AgentProgress>();

export interface AgentSessionHandle {
  readonly session: AgentRunnerSession;
  readonly selectedSkills: readonly Skill[];
  hasStructuredResult(): boolean;
  structuredResult(): unknown;
}

/** Resolve an explicit `agent({ model })` ref; unknown refs fail instead of falling back to another model. */
export function resolveAgentModel(modelRef: string, modelRegistry: Pick<ModelRegistry, "find">): Model<Api> {
  const parsed = parseAgentModelRef(modelRef);
  const found = modelRegistry.find(parsed.provider, parsed.id);
  if (!found) {
    throw new Error(`Agent model "${modelRef}" not found (resolved as ${parsed.provider}/${parsed.id}).`);
  }
  return found;
}

export async function openAgentSession(input: {
  readonly rc: RunContext;
  readonly prompt: string;
  readonly opts: AgentExecutionOptions;
  readonly cwd: string;
  readonly model: Model<Api> | undefined;
  readonly label: string;
  /** The agent's progress row, which says when its codemode calls wait for a slot. */
  readonly rowId?: number;
}): Promise<AgentSessionHandle> {
  const { rc, prompt, opts, cwd, model, label, rowId } = input;
  let captured = false;
  let structuredResult: unknown;
  const customTools: ToolDefinition[] = opts.schema
    ? [
        defineTool({
          name: FINAL_TOOL,
          label: "Final Answer",
          description:
            "Return your final structured answer. This MUST be your last action — do not write a normal reply after calling it.",
          parameters: opts.schema,
          // Pi falls back to ordinary tool validation for unsupported providers and schemas.
          constrainedSampling: { type: "json_schema", strict: "prefer" },
          // The agent's own terminal action: a codemode script must not answer on its behalf.
          exposure: "model-only",
          async execute(_toolCallId, params) {
            captured = true;
            structuredResult = params;
            return { content: [{ type: "text", text: "Recorded." }], details: params, terminate: true };
          },
        }),
      ]
    : [];
  customTools.push(...requestedHostTools(opts, rc.hostTools));
  let session: AgentRunnerSession | undefined;
  try {
    throwIfAborted(rc.signal);
    const resources = await rc.perf.time(
      "agent.session_resources_ms",
      () => prepareAgentSessionResources({ rc, prompt, opts, cwd, model, customTools, label, rowId }),
    );
    const toolSelection = buildToolSelection(opts, resources.selectedSkills.length > 0);
    session = (
      await rc.perf.time(
        "agent.create_session_ms",
        () => resources.createSession(toolSelection.sessionOptions),
      )
    ).session;
    const matchedToolHints = toolSelection.toolHints.length === 0
      ? new Set<AgentToolHint>()
      : applyDynamicToolHints(session, toolSelection);
    // A nested run would get its own concurrency cap and budget, so subagents may start one only when allowlisted;
    // the host's run control tool is withheld the same way.
    withholdHostTools(session, opts.tools);
    if (opts.requireToolHints) {
      const missing = toolSelection.toolHints.filter((hint) => !matchedToolHints.has(hint));
      if (missing.length > 0) throw new WorkflowToolHintUnavailableError(missing, { hostToolsReachable: rc.hostTools !== undefined });
    }
    throwIfAborted(rc.signal);
    return {
      session,
      selectedSkills: resources.selectedSkills,
      hasStructuredResult: () => captured,
      structuredResult: () => structuredResult,
    };
  } catch (error) {
    const created = session;
    if (created) rc.perf.timeSync("agent.dispose_ms", () => created.dispose());
    throw error;
  }
}

export async function promptAgentSession(input: {
  readonly rc: RunContext;
  readonly handle: AgentSessionHandle;
  readonly prompt: string;
  readonly opts: AgentExecutionOptions;
  readonly label: string;
  readonly rowId: number;
  readonly phase: string;
  /** The agent's soft deadline and turn limit; unset, only its output is watched. */
  readonly lifecycle?: AgentLifecycle;
}): Promise<unknown> {
  const { rc, handle, prompt, opts, label, rowId, phase, lifecycle } = input;
  const { session } = handle;
  throwIfAborted(rc.signal);
  // pi drops a retried turn's failed message from session.messages; keep it so usage covers every attempt.
  const retriedFailures: AssistantMessage[] = [];
  let lastFailure: AssistantMessage | undefined;
  // Each message counts toward the budget as it ends; the session's usage record below replaces these counts.
  const live = rc.usage.openAgent();
  const outputLimit = new AgentOutputLimit(rc.budget, {
    reserve: opts.reserve === true,
    maxOutputTokens: agentMaxOutputTokens(opts.maxOutputTokens),
    output: () => live.output(),
  });
  // The tools a schema agent had before it was narrowed to final_answer, restored before replay validation.
  let narrowedFrom: readonly string[] | undefined;
  const narrowToFinalAnswer = () => {
    narrowedFrom ??= session.getActiveToolNames();
    session.setActiveToolsByName([FINAL_TOOL]);
  };
  let overrun: Error | undefined;
  // The usage window a turn hit, when the run acts on one: pi would retry a turn whose limit resets hours away.
  let usageWindow: ProviderUsageLimitDetails | undefined;
  const actOnTurn = (verdict: AgentTurnVerdict) => {
    if (verdict.kind === "wrap-up") {
      rc.progress.log(`${label}: asked to wrap up (${verdict.reason})`);
      rc.diagnostics.warn("output_wrap_up");
      // Narrowing takes effect at the next turn, after this turn's tool calls ran with the full set.
      if (opts.schema) narrowToFinalAnswer();
      // Sent as an extension's input, so this extension's own input hook ignores it in the subagent session. A
      // request pi did not queue never reaches the model, so the agent's next tool turn stops it instead.
      void session.steer(wrapUpMessage(verdict.reason, opts.schema !== undefined), undefined, { source: "extension" }).then(
        (disposition) => {
          if (disposition !== "queued") outputLimit.messageDelivered();
        },
        () => outputLimit.messageDelivered(),
      );
    } else if (verdict.kind === "stop" && overrun === undefined) {
      overrun = verdict.error;
      rc.progress.log(`${label}: kept calling tools after it was asked to wrap up; stopping it`);
      void session.abort().catch(() => undefined);
    }
  };
  // The agent's time and turns ask it to wrap up once, and never stop it: its time limit does.
  const turns = new AgentTurnWatch(lifecycle?.maxTurns, FINAL_TOOL);
  let lifecycleAsked = false;
  const askToWrapUp = (reason: AgentLifecycleWrapUpReason) => {
    if (lifecycleAsked || overrun !== undefined) return;
    lifecycleAsked = true;
    rc.progress.log(`${label}: asked to wrap up (${reason})`);
    rc.diagnostics.warn("agent_wrap_up");
    if (opts.schema) narrowToFinalAnswer();
    void session.steer(wrapUpMessage(reason, opts.schema !== undefined), undefined, { source: "extension" }).catch(() => undefined);
  };
  // pi reads a steer when a turn's tool calls have run, and again only once the next turn is prepared; one that
  // misses both reaches the agent after its next turn, and when that turn was its answer, pi runs one more to read
  // it. So the soft deadline is put to the agent only while it runs a turn's tool calls, which end before pi reads:
  // at once, or after its next turn that calls tools.
  let actingOnTools = false;
  let deadlinePassed = false;
  const onSoftDeadline = () => {
    if (actingOnTools) askToWrapUp("soft deadline");
    else deadlinePassed = true;
  };
  if (lifecycle?.softDeadline.aborted) deadlinePassed = true;
  else lifecycle?.softDeadline.addEventListener("abort", onSoftDeadline, { once: true });
  const unsubscribe = session.subscribe((event) => {
    // Any event is a sign of life; the row shows it at the next redraw, without an update per event.
    rc.progress.agentActivity(rowId);
    if (event.type === "turn_end") {
      // pi awaits this event's listeners before it reads steering for the next turn.
      actingOnTools = false;
    } else if (event.type === "tool_execution_start" && event.toolName !== FINAL_TOOL) {
      rc.progress.agentTool(rowId, event.toolName);
    } else if (event.type === "message_end") {
      live.record(event.message);
      if (event.message.role === "user") outputLimit.messageDelivered();
      else if (event.message.role === "assistant" && event.message.stopReason === "error") {
        lastFailure = event.message;
        const window = noteProviderLimit(rc, event.message);
        if (window !== undefined && usageWindow === undefined) {
          usageWindow = window;
          // Stop the session's own retries: pi also drops a retried turn from its messages, so it is kept here.
          void session.abort().catch(() => undefined);
        }
      } else if (event.message.role === "assistant" && callsToolsBesidesFinalAnswer(event.message)) {
        actingOnTools = true;
        actOnTurn(outputLimit.afterToolTurn());
        const reason = turns.afterToolTurn(event.message) ?? (deadlinePassed ? "soft deadline" : undefined);
        if (reason !== undefined) askToWrapUp(reason);
      }
    } else if (event.type === "auto_retry_start") {
      if (lastFailure) retriedFailures.push(lastFailure);
      lastFailure = undefined;
      const reason = truncateText(event.errorMessage, RETRY_REASON_CHARS);
      rc.progress.log(
        `${label}: transient provider failure (${reason}); retrying turn ${event.attempt}/${event.maxAttempts} in ${event.delayMs}ms`,
      );
      rc.perf.counter("agent.turn_retry");
      rc.diagnostics.warn("turn_retry");
    }
  });
  const unlinkPromptAbort = linkSessionAbort(rc.signal, session);
  const promptSession = async (text: string) => {
    // An agent stopped for overrunning its output reports that, however its aborted prompt ended.
    await rc.perf.time("agent.prompt_ms", () => raceWithAbort(() => session.prompt(text), rc.signal)).catch((error: unknown) => {
      throw overrun ?? usageWindowError(rc, usageWindow) ?? error;
    });
    if (overrun) throw overrun;
    // One classification for both modes, unless a turn's end already noted the window.
    const limit = usageWindow !== undefined || rc.usageLimit === undefined
      ? undefined
      : providerLimitFromMessages(session.messages, retryClockNow(rc.retryScheduler));
    const window = usageWindowError(rc, usageWindow ?? (limit?.kind === "usage-window" ? limit.details : undefined));
    if (window) throw window;
    const failure = providerErrorFromMessages(session.messages);
    if (failure) throw failure;
  };

  // A re-prompt is a model turn no output limit judges, so none is sent once the budget or the agent's cap is spent.
  const mayPromptAgain = (why: string): boolean => {
    const spent = outputLimit.spentReason();
    if (spent === undefined) return true;
    rc.progress.log(`${label}: ${why}; not re-prompting (${spent})`);
    return false;
  };

  try {
    await promptSession(
      opts.schema ? `${prompt}\n\nWhen finished, return your result by calling the ${FINAL_TOOL} tool.` : prompt,
    );
    let repairs = 0;
    let complete: ReturnType<typeof completeStructuredAnswer>;
    while (opts.schema && !handle.hasStructuredResult() && repairs < MAX_SCHEMA_REPAIR_ATTEMPTS) {
      throwIfAborted(rc.signal);
      complete = completeStructuredAnswer(session.messages, opts.schema);
      if (complete || !mayPromptAgain("no final answer")) break;
      repairs++;
      narrowToFinalAnswer();
      rc.progress.log(`${label}: no final answer; re-prompting (${repairs}/${MAX_SCHEMA_REPAIR_ATTEMPTS})`);
      rc.perf.counter("agent.structured_reprompt");
      rc.diagnostics.warn("schema_reprompt");
      await promptSession(SCHEMA_REPROMPT);
    }
    // An empty final message is asked for once more in the same session, which keeps what the agent found.
    if (!opts.schema && !session.getLastAssistantText()) {
      throwIfAborted(rc.signal);
      if (mayPromptAgain("empty final message")) {
        rc.progress.log(`${label}: empty final message; re-prompting`);
        rc.perf.counter("agent.empty_reprompt");
        await promptSession(EMPTY_REPROMPT);
      }
    }
    // Narrowing also rebuilds pi's system prompt; restore both so replay validation sees the captured identity.
    if (narrowedFrom !== undefined) session.setActiveToolsByName([...narrowedFrom]);

    throwIfAborted(rc.signal);
    return rc.perf.timeSync(
      "agent.extract_result_ms",
      () => {
        if (!opts.schema) {
          const text = session.getLastAssistantText() ?? "";
          if (text === "") {
            rc.progress.log(`${label}: returned an empty result`);
            rc.diagnostics.warn("empty_result");
          }
          return text;
        }
        if (handle.hasStructuredResult()) return handle.structuredResult();
        // An answer the agent wrote as text instead counts if it passes the schema, as a final_answer call would.
        const salvaged = complete ?? salvageStructuredAnswer(session.messages, opts.schema);
        if (salvaged.found) {
          rc.progress.log(`${label}: no final_answer call; used the schema-valid answer in its text`);
          rc.perf.counter("agent.structured_salvaged");
          rc.diagnostics.warn("structured_salvaged");
          return salvaged.value;
        }
        rc.progress.log(`${label}: no structured answer returned`);
        rc.perf.counter("agent.structured_missing");
        rc.diagnostics.warn("schema_exhausted");
        throw new WorkflowStructuredOutputError(label, repairs, lastAssistantTextExcerpt(session.messages));
      },
    );
  } finally {
    // Detach first: recording publishes usage to the UI and must not be able to skip listener cleanup.
    lifecycle?.softDeadline.removeEventListener("abort", onSoftDeadline);
    unlinkPromptAbort();
    unsubscribe();
    rc.usage.recordAgentSession({
      label,
      phase,
      messages: [...retriedFailures, ...session.messages],
      // Options arrive with the phase profile applied, so neither field means nothing routed the agent.
      hostFallback: opts.model === undefined && opts.profile === undefined,
      live,
    });
  }
}


/**
 * A turn failed on a provider limit, which pi may still retry: a throttle cools the provider down for new agents,
 * and in a synchronous run a usage window stops the run admitting any, from the first turn that meets it. Returns
 * the usage window when the run acts on one, by pausing or by no longer admitting agents.
 */
function noteProviderLimit(rc: RunContext, message: AssistantMessage): ProviderUsageLimitDetails | undefined {
  const failure = lastAssistantError([message]);
  if (failure === undefined) return undefined;
  const limit = classifyProviderLimit(failure, retryClockNow(rc.retryScheduler));
  if (limit?.kind === "throttle") throttleProvider(rc, limit);
  if (limit?.kind !== "usage-window") return undefined;
  if (rc.usageLimit?.kind === "breaker") usageLimitReached(rc, rc.usageLimit.breaker, limit.details);
  return rc.usageLimit === undefined ? undefined : limit.details;
}

/** The error an agent that hit a usage window throws: a refusal-class error in a synchronous run, a pause in a background one. */
function usageWindowError(rc: RunContext, window: ProviderUsageLimitDetails | undefined): Error | undefined {
  if (window === undefined || rc.usageLimit === undefined) return undefined;
  return rc.usageLimit.kind === "breaker"
    ? usageLimitReached(rc, rc.usageLimit.breaker, window)
    : new WorkflowProviderUsageLimitError(window);
}

/** Stop the synchronous run admitting agents, once, and return the recoverable error the agent that hit it throws. */
function usageLimitReached(
  rc: RunContext,
  breaker: UsageLimitBreaker,
  details: ProviderUsageLimitDetails,
): WorkflowUsageLimitReachedError {
  if (breaker.trip(details)) rc.diagnostics.recordUsageLimit(details, rc.progress);
  return new WorkflowUsageLimitReachedError(breaker.reached() ?? details, false);
}

/**
 * Raise pi's in-session turn retries to {@link SUBAGENT_TURN_RETRIES} for one subagent. The override lives only in
 * the subagent's own settings manager, a fresh one per session that `applyOverrides` never writes to disk (unlike
 * `setRetryEnabled`, which saves the user's global settings). Retry the user turned off stays off.
 */
export function raiseSubagentTurnRetries(settings: Pick<SettingsManager, "getRetrySettings" | "applyOverrides">): void {
  const retry = settings.getRetrySettings();
  if (!retry.enabled || retry.maxRetries <= 0 || retry.maxRetries >= SUBAGENT_TURN_RETRIES) return;
  settings.applyOverrides({ retry: { maxRetries: SUBAGENT_TURN_RETRIES } });
}

/** The agent will act on this turn's tool calls: it called a tool other than the terminating final_answer. */
function callsToolsBesidesFinalAnswer(message: AssistantMessage): boolean {
  return message.content.some((part) => part.type === "toolCall" && part.name !== FINAL_TOOL);
}

interface AgentSessionResources {
  readonly selectedSkills: readonly Skill[];
  createSession(sessionOptions: ToolSessionOptions): Promise<{ session: AgentRunnerSession }>;
}

async function prepareAgentSessionResources(input: {
  readonly rc: RunContext;
  readonly prompt: string;
  readonly opts: AgentExecutionOptions;
  readonly cwd: string;
  readonly model: Model<Api> | undefined;
  readonly customTools: ToolDefinition[];
  readonly label: string;
  readonly rowId: number | undefined;
}): Promise<AgentSessionResources> {
  const { rc, prompt, opts, cwd, model, customTools, label, rowId } = input;
  const commonSessionOptions = (sessionOptions: ToolSessionOptions) => ({
    model,
    thinkingLevel: opts.thinkingLevel,
    noTools: sessionOptions.noTools,
    tools: sessionOptions.tools,
    customTools,
    sessionManager: SessionManager.inMemory(cwd),
  });
  const createSession = rc.createSession;
  // Injected test sessions build no resource loader, so they get neither skills nor the return-value framing.
  if (createSession) {
    return {
      selectedSkills: [],
      createSession: (sessionOptions) =>
        createSession({
          cwd,
          ...commonSessionOptions(sessionOptions),
        }),
    };
  }

  const skillOptions = {
    prompt,
    skills: opts.skills,
    log: (message: string) => rc.progress.log(`${label}: ${message}`),
  };
  const preparedSkills = prepareAgentSkillResources(skillOptions);
  const codemode = opts.tools?.includes(CODEMODE_TOOL) ?? false;
  const services = await createAgentSessionServices({
    cwd,
    modelRuntimeSignal: rc.signal,
    resourceLoaderOptions: {
      ...preparedSkills.resourceLoaderOptions,
      ...(codemode
        ? codemodeExtensions(rowId === undefined ? undefined : (waiting) => rc.progress.agentWaiting(rowId, waiting ? "codemode slot" : undefined))
        : {}),
      // An override, not `appendSystemPrompt`: passing that replaces pi's discovery of the user's APPEND_SYSTEM.md.
      appendSystemPromptOverride: (base) => [...base, opts.schema ? STRUCTURED_RETURN_VALUE_FRAMING : RETURN_VALUE_FRAMING],
    },
  });
  await synchronizeWorkflowModelRuntime({
    host: rc.modelRegistry,
    child: services.modelRuntime,
    selectedModel: model,
    // Shared-cwd sessions mirror live removals; isolated cwd sessions retain target-only providers.
    removeChildOnlyProviders: cwd === rc.cwd,
  });
  for (const diagnostic of services.diagnostics) {
    rc.progress.log(`${label}: session ${diagnostic.type}: ${diagnostic.message}`);
  }
  if (!services.settingsManager.getRetryEnabled() && !retryDisabledWarnedRuns.has(rc.progress)) {
    retryDisabledWarnedRuns.add(rc.progress);
    rc.progress.log(RETRY_DISABLED_WARNING);
    rc.diagnostics.warn("auto_retry_disabled");
  }
  raiseSubagentTurnRetries(services.settingsManager);
  const selectedSkills = preparedSkills.resolve(services.resourceLoader);
  return {
    selectedSkills,
    createSession: async (sessionOptions) => {
      const created = await createAgentSessionFromServices({
        services,
        ...commonSessionOptions(sessionOptions),
      });
      if (codemode && needsCodemodeSlots) runToolCallsSequentially(created.session);
      return created;
    },
  };
}

/**
 * SDK sessions load none of pi's built-in extensions, so codemode is registered only for agents whose
 * allowlist names it. Scripts can call just the agent's other allowed tools. Mode "on" keeps those
 * tools declared whatever the user's `codemode.mode`, so the author's allowlist stays what the model sees.
 * Let Pi queue workers across the host and agents. Only older hosts need a separate queue and
 * sequential execution to avoid deadlocking in the tool_call hooks.
 */
function codemodeExtensions(onWait: ((waiting: boolean) => void) | undefined): Pick<SessionResourceLoaderOptions, "extensionFactories"> {
  return {
    extensionFactories: [
      { name: CODEMODE_TOOL, factory: createCodemodeExtension({ mode: "on" }), replaceable: true },
      ...(needsCodemodeSlots
        ? [{ name: "workflow-codemode-slots", factory: createCodemodeSlotExtension(CODEMODE_TOOL, undefined, onWait), hidden: true }]
        : []),
    ],
  };
}

type SessionResourceLoaderOptions = NonNullable<CreateAgentSessionServicesOptions["resourceLoaderOptions"]>;

/**
 * Proxies for the host MCP tools this agent asked for: those named in its allowlist, and open-world
 * research tools when it hints `external-search`. Local `search` hints never bridge, because host tools
 * run in the host session's working directory, not the agent's (an isolated worktree, for example).
 * A named tool the run cannot reach fails the agent, like `requireToolHints`, rather than letting it
 * work without a tool its prompt may rely on.
 */
function requestedHostTools(opts: AgentExecutionOptions, bridge: HostToolBridge | undefined): ToolDefinition[] {
  const named = new Set((opts.tools ?? []).filter(isMcpToolName));
  const externalSearch = opts.toolHints?.includes("external-search") ?? false;
  if (named.size === 0 && !externalSearch) return [];
  const available = bridge?.tools() ?? [];
  const selected = available.filter((tool) => named.has(tool.name) || (externalSearch && matchesAgentToolHint(tool, "external-search")));
  const missing = [...named].filter((name) => !selected.some((tool) => tool.name === name));
  if (missing.length > 0) throw new WorkflowHostToolUnavailableError(missing, bridge !== undefined);
  return bridge ? selected.map((tool) => hostToolProxy(tool, bridge)) : [];
}

function linkSessionAbort(signal: AbortSignal | undefined, session: AgentRunnerSession): () => void {
  if (!signal) return () => {};
  const onAbort = () => {
    void session.abort().catch(() => undefined);
  };
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

type ToolSessionOptions = Pick<CreateAgentSessionOptions, "tools" | "noTools">;

interface ToolSelection {
  readonly sessionOptions: ToolSessionOptions;
  readonly activeTools?: readonly string[];
  readonly toolHints: NonNullable<AgentExecutionOptions["toolHints"]>;
}

function buildToolSelection(opts: AgentExecutionOptions, skillsEnabled: boolean): ToolSelection {
  const toolHints = opts.toolHints ?? [];
  const fallback = toolHints.includes("search")
    ? DEFAULT_SEARCH_BASE_TOOLS
    : toolHints.includes("external-search")
      ? ["read"]
      : undefined;
  const activeTools = buildToolList(opts, skillsEnabled, fallback);
  return {
    sessionOptions: toolHints.length === 0 ? { tools: activeTools } : { noTools: "builtin" },
    activeTools,
    toolHints,
  };
}

function buildToolList(
  opts: AgentExecutionOptions,
  skillsEnabled: boolean,
  fallback?: readonly string[],
): string[] | undefined {
  const configured = opts.tools ?? fallback;
  const allow = configured ? [...configured] : undefined;
  if (!allow) return undefined;
  if (skillsEnabled && !allow.includes("read")) allow.push("read");
  if (opts.schema && !allow.includes(FINAL_TOOL)) allow.push(FINAL_TOOL);
  return allow;
}

/** Host-facing tools this extension registers; subagents load extensions too, so each is withheld unless allowlisted. */
const HOST_TOOL_NAMES: readonly string[] = [WORKFLOW_TOOL_NAME, WORKFLOW_RUNS_TOOL_NAME];

function withholdHostTools(session: AgentRunnerSession, allowlist: readonly string[] | undefined): void {
  const withheld = HOST_TOOL_NAMES.filter((name) => !allowlist?.includes(name));
  const active = session.getActiveToolNames();
  if (active.some((name) => withheld.includes(name))) session.setActiveToolsByName(active.filter((name) => !withheld.includes(name)));
}

function applyDynamicToolHints(
  session: AgentRunnerSession,
  selection: ToolSelection,
): ReadonlySet<AgentToolHint> {
  const active = new Set(selection.activeTools);
  const matched = new Set<AgentToolHint>();
  for (const tool of session.getAllTools()) {
    for (const hint of selection.toolHints) {
      if (!matchesAgentToolHint(tool, hint)) continue;
      matched.add(hint);
      active.add(tool.name);
    }
  }
  session.setActiveToolsByName([...active]);
  return matched;
}
