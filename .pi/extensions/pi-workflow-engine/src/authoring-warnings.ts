import { truncateText } from "./text.ts";
import type { AgentOptions, WorkflowMeta } from "./types.ts";

/**
 * Authoring mistakes a run reports in its Health block: `phase_in_fan_out` from the compiler's static lint,
 * the rest as each `agent()` call is made, from the options it passed. A fixed vocabulary, so a run record
 * can keep their counts.
 */
export const AUTHORING_WARNING_KINDS = [
  /** No `tools`, `toolHints` or isolation: pi's default tools, edit and write included, in the shared checkout. */
  "default_tools",
  /** No `model`, no `profile` and no phase profile: the call ran on the host model. */
  "no_model_route",
  /** A `phase` option that names no `meta.phases` title, so no phase profile could apply. */
  "undeclared_phase",
  /** `phase()` called inside a `parallel`/`pipeline`/`.map` callback, where concurrent branches race on it. */
  "phase_in_fan_out",
] as const;

export type AuthoringWarningKind = (typeof AUTHORING_WARNING_KINDS)[number];

/** What each kind cost the run and how to fix it: static text, safe beside a record's counts. */
export const AUTHORING_WARNING_FIXES: Readonly<Record<AuthoringWarningKind, string>> = {
  default_tools:
    "no tools and no isolation, so it got pi's default tools (edit and write included) in the shared checkout; pass tools, or isolation: \"worktree\" for an agent that edits",
  no_model_route: "no model, profile or phase profile, so it ran on the host model; set profile",
  undeclared_phase: "its phase is not a meta.phases title, so no phase profile applied; use a declared title",
  phase_in_fan_out: "phase() inside a parallel/pipeline/map callback races across the concurrent branches; pass phase in each agent()'s options instead",
};

/** A warning the compiler's lint found in a script, reported once the script runs. */
export interface ScriptLintWarning {
  readonly kind: "phase_in_fan_out";
  /** 1-based line in the original script. */
  readonly line: number;
}

export interface AgentAuthoringWarning {
  readonly kind: AuthoringWarningKind;
  /** The agent's label with digit runs as `#`, so one fan-out's calls share an example. */
  readonly example: string;
}

const MAX_LABEL_PATTERN_LENGTH = 80;

/**
 * The authoring warnings one `agent()` call earns, judged from exactly what the engine will do with its
 * options: `requested` as the script passed them, `routed` after the phase profile applied.
 */
export function agentAuthoringWarnings(
  meta: WorkflowMeta,
  requested: AgentOptions | undefined,
  routed: AgentOptions | undefined,
): AgentAuthoringWarning[] {
  const pattern = labelPattern(requested?.label ?? "agent");
  const warnings: AgentAuthoringWarning[] = [];
  // Any tool hint swaps pi's defaults for a read-only base set.
  if (requested?.tools === undefined && (requested?.toolHints?.length ?? 0) === 0 && requested?.isolation === undefined) {
    warnings.push({ kind: "default_tools", example: pattern });
  }
  if (routed?.model === undefined && routed?.profile === undefined) warnings.push({ kind: "no_model_route", example: pattern });
  const phase = requested?.phase;
  if (phase !== undefined && meta.phases !== undefined && !meta.phases.some((declared) => declared.title === phase)) {
    warnings.push({ kind: "undeclared_phase", example: `${pattern} phase ${JSON.stringify(truncateText(String(phase), MAX_LABEL_PATTERN_LENGTH))}` });
  }
  return warnings;
}

/** `verify:auth:3` → `verify:auth:#`. */
export function labelPattern(label: string): string {
  return truncateText(String(label).replace(/\d+/g, "#"), MAX_LABEL_PATTERN_LENGTH);
}
