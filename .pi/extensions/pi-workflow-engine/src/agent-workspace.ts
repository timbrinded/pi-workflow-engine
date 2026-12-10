import type { AgentExecutionOptions, AgentProgress } from "./agent-runner-types.ts";
import type { RunDiagnostics } from "./run-diagnostics.ts";
import type { WorktreePatch, WorktreeRegistry } from "./worktree.ts";

interface AgentWorkspaceBase {
  readonly cwd: string;
  wrapResult(result: unknown): Promise<unknown>;
  dispose(): Promise<void>;
}

export interface SharedAgentWorkspace extends AgentWorkspaceBase {
  readonly kind: "shared";
}

export interface IsolatedAgentWorkspace extends AgentWorkspaceBase {
  readonly kind: "isolated";
  readonly baselineOid: string;
  /** The worktree's changes so far, under a signal of the caller's: a failed agent's are salvaged after its own aborted. */
  capturePatch(signal: AbortSignal): Promise<WorktreePatch | { readonly error: string }>;
}

export type AgentWorkspace = SharedAgentWorkspace | IsolatedAgentWorkspace;

export interface AgentWorkspaceContext {
  readonly cwd: string;
  readonly worktrees: Pick<WorktreeRegistry, "probe" | "add" | "capturePatch" | "applyPatch" | "remove">;
  readonly signal: AbortSignal | undefined;
  readonly progress: Pick<AgentProgress, "log">;
  readonly diagnostics: Pick<RunDiagnostics, "warn">;
}

export async function createAgentWorkspace(
  rc: AgentWorkspaceContext,
  opts: AgentExecutionOptions,
  label: string,
): Promise<AgentWorkspace> {
  if (opts.candidatePatch && opts.isolation !== "worktree") throw new Error("Candidate evaluation requires worktree isolation");
  if (opts.isolation !== "worktree") {
    return {
      kind: "shared",
      cwd: rc.cwd,
      async wrapResult(result) {
        return result;
      },
      async dispose() {},
    };
  }

  const probe = await rc.worktrees.probe(rc.signal);
  if (!probe.ok) {
    throw new Error(`Failed to check git worktree availability for isolated agent: ${probe.error}`);
  }
  if (!probe.inside) {
    throw new Error("Agent requested worktree isolation, but the workflow cwd is not inside a git work tree.");
  }

  const added = await rc.worktrees.add(rc.signal, opts.worktreeBaseline);
  if ("error" in added) throw new Error(`Failed to create isolated worktree: ${added.error}`);
  const worktreePath = added.path;
  if (opts.candidatePatch) {
    try {
      if (opts.candidatePatch.baselineOid !== added.baselineOid) throw new Error("Candidate baseline differs from evaluator baseline");
      if (opts.candidatePatch.patch.trim()) {
        const applied = await rc.worktrees.applyPatch(worktreePath, opts.candidatePatch.patch, rc.signal);
        if (!applied.ok) throw new Error(`Candidate patch could not be applied: ${applied.error}`);
      }
    } catch (error) {
      const removed = await rc.worktrees.remove(worktreePath);
      if (!removed.ok) {
        rc.progress.log(`${label}: evaluator setup cleanup failed: ${removed.error}`);
        rc.diagnostics.warn("worktree_cleanup_failed");
      }
      throw error;
    }
  }
  rc.progress.log(`${label}: using isolated worktree ${worktreePath}`);

  return {
    kind: "isolated",
    cwd: worktreePath,
    baselineOid: added.baselineOid,
    async capturePatch(signal) {
      return await rc.worktrees.capturePatch(worktreePath, added.baselineOid, signal);
    },
    async wrapResult(result) {
      const patch = await rc.worktrees.capturePatch(worktreePath, added.baselineOid, rc.signal);
      if ("error" in patch) throw new Error(`Failed to capture isolated worktree patch: ${patch.error}`);
      return { result, patch: patch.patch, changed: patch.changed, baselineOid: added.baselineOid };
    },
    async dispose() {
      const removed = await rc.worktrees.remove(worktreePath);
      if (!removed.ok) {
        rc.progress.log(
          `${label}: failed to remove isolated worktree (${removed.error})`,
        );
        rc.diagnostics.warn("worktree_cleanup_failed");
      }
    },
  };
}
