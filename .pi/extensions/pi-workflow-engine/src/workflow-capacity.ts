import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  resolveWorkflowModelProfiles,
  WORKFLOW_MODEL_PROFILE_NAMES,
  type ResolvedWorkflowModelProfile,
  type ResolvedWorkflowModelProfiles,
} from "./model-profiles.ts";
import { resolveWorkflowRunOptions } from "./options.ts";
import { formatDuration } from "./ui/workflow-format.ts";
import { unknownErrorMessage } from "./unknown-error.ts";
import { isGitWorktree } from "./worktree.ts";

/**
 * What a run can do in this session, so the host sizes a script before it writes one. Only facts that hold for
 * the whole session belong here, because the catalog caches the line: a profile routed to the host model reads
 * "host model" whatever `/model` picks, and MCP tools, which connect lazily, are left to `validateOnly`.
 */
export interface WorkflowCapacity {
  /** The defaults a run gets when the call sets none, environment overrides included. */
  readonly concurrency: number;
  readonly maxAgents: number;
  readonly agentTimeoutMs: number;
  /** Each profile's route, or why the profile config does not load. */
  readonly profiles: ResolvedWorkflowModelProfiles | { readonly error: string };
  /** The classifier `api.classify()` picks by default as `provider/id`; null when none has credentials, undefined when unchecked. */
  readonly classifier: string | null | undefined;
  /** Whether the cwd is in a git work tree, which worktree isolation needs; undefined when unchecked. */
  readonly gitWorkTree: boolean | undefined;
}

export type WorkflowCapacityContext = Pick<ExtensionContext, "cwd" | "model" | "modelRegistry">;

export interface WorkflowCapacityProbes {
  readonly gitWorkTree?: (cwd: string) => Promise<boolean | undefined>;
}

export async function resolveWorkflowCapacity(ctx: WorkflowCapacityContext, probes: WorkflowCapacityProbes = {}): Promise<WorkflowCapacity> {
  const options = resolveWorkflowRunOptions();
  const probeGit = probes.gitWorkTree ?? probeGitWorkTree;
  const [classifier, gitWorkTree] = await Promise.all([defaultClassifier(ctx), probeGit(ctx.cwd).catch(() => undefined)]);
  return {
    concurrency: options.concurrency,
    maxAgents: options.maxAgents,
    agentTimeoutMs: options.agentTimeoutMs,
    profiles: resolveProfiles(ctx),
    classifier,
    gitWorkTree,
  };
}

/**
 * `Workflow capacity: per run, at most 64 agents in all (maxAgents) and 8 at once (concurrency), each stopped after
 * 30m; profiles small = host model (low effort), …; api.classify …; worktree isolation …; an agent() with no tools …`.
 */
export function formatWorkflowCapacityLine(capacity: WorkflowCapacity): string {
  const { profiles } = capacity;
  const parts = [
    `per run, at most ${capacity.maxAgents} agents in all (maxAgents) and ${capacity.concurrency} at once (concurrency), each stopped after ${formatDuration(capacity.agentTimeoutMs)}`,
    "error" in profiles
      ? `model profiles do not load, so every run fails until /workflow:models fixes them: ${profiles.error}`
      : `profiles ${WORKFLOW_MODEL_PROFILE_NAMES.map((name) => `${name} = ${formatProfileRoute(profiles[name])}`).join(", ")}`,
  ];
  if (capacity.classifier !== undefined) {
    parts.push(capacity.classifier === null
      ? "api.classify unavailable: no classifier model has working credentials, so classify() rejects"
      : `api.classify available (${capacity.classifier})`);
  }
  if (capacity.gitWorkTree !== undefined) {
    parts.push(capacity.gitWorkTree ? "worktree isolation available (git work tree)" : "worktree isolation unavailable: the cwd is not in a git work tree");
  }
  parts.push("an agent() with no tools, toolHints or isolation gets pi's default tools, edit and write included, in the shared checkout");
  return `Workflow capacity: ${parts.join("; ")}.`;
}

/** The host model is named generically, so the text survives a `/model` switch. */
function formatProfileRoute(profile: ResolvedWorkflowModelProfile): string {
  const model = profile.source === "host" || profile.model === undefined ? "host model" : `${profile.model.provider}/${profile.model.id}`;
  return `${model} (${profile.thinkingLevel ?? "host"} effort)`;
}

function resolveProfiles(ctx: WorkflowCapacityContext): WorkflowCapacity["profiles"] {
  try {
    return resolveWorkflowModelProfiles({ cwd: ctx.cwd, modelRegistry: ctx.modelRegistry, hostModel: ctx.model });
  } catch (error) {
    return { error: unknownErrorMessage(error) };
  }
}

/** The model `api.classify()` uses when a call names none: the first classifier with working credentials. */
async function defaultClassifier(ctx: WorkflowCapacityContext): Promise<string | null | undefined> {
  try {
    const [model] = await ctx.modelRegistry.getAvailableOfType("classifier");
    return model === undefined ? null : `${model.provider}/${model.id}`;
  } catch {
    return undefined;
  }
}

/** git exits non-zero outside a repository, and isolation fails on any failed probe, so a failure reads as no. */
async function probeGitWorkTree(cwd: string): Promise<boolean> {
  const probe = await isGitWorktree({ repoCwd: cwd });
  return probe.ok && probe.inside;
}
