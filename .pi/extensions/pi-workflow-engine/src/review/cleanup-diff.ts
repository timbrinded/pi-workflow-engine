import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { throwIfAborted } from "../cancellation.ts";
import { runGit } from "../git.ts";
import { GIT_DIFF_MACHINE_FORMAT } from "../review-diff-target.ts";
import type { WorkflowApi } from "../types.ts";
import { captureReviewDiff, captureReviewMaterial, tryResolveCommit } from "./review-snapshot.ts";

/** Review the branch and uncommitted changes separately so the reviewers see what changed since HEAD. */
export async function captureCleanupDiff({ cwd, signal }: Pick<WorkflowApi, "cwd" | "signal">, target: string, reviewOnly = false) {
  const commit = (ref: string) => tryResolveCommit(ref, cwd, signal);
  const head = await commit("HEAD");
  throwIfAborted(signal);
  if (!head) throw new Error("Refactor scout needs a Git working tree with a committed HEAD.");

  const pullRequest = /^#?(\d+)$/.exec(target);
  const path = target && !pullRequest && existsSync(resolve(cwd, target)) ? target : undefined;

  async function diff(ref: string) {
    const result = await runGit({
      cwd, signal, label: "Refactor scout diff", timeoutMs: 30_000, maxBufferBytes: 16 << 20,
      args: ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", ...GIT_DIFF_MACHINE_FORMAT, ref, "--", ...(path ? [path] : [])],
    });
    throwIfAborted(signal);
    if (!result.ok) throw new Error(`Refactor scout diff failed: ${result.error}`);
    return result.stdout;
  }

  let committed = "";
  if (pullRequest) {
    const number = Number(pullRequest[1]);
    if (!Number.isSafeInteger(number) || number < 1) throw new Error("Expected a positive pull request number.");
    const pr = { kind: "pull-request", number } as const;
    if (reviewOnly) {
      // Reconstructing a PR snapshot can fetch missing commits. Read-only reviews only need its diff.
      const result = await captureReviewDiff(pr, cwd, signal);
      throwIfAborted(signal);
      if (!result.ok) throw new Error(`Pull request diff failed: ${result.error}`);
      const context = `## PR #${number}\nThe local checkout may differ. Use the PR diff as the source of truth.\n`;
      return { text: result.stdout && context + result.stdout };
    }
    const review = await captureReviewMaterial(pr, cwd, signal);
    if (!review.ok) throw new Error(`Pull request diff failed: ${review.error}`);
    if (review.snapshot.status !== "verified" || review.snapshot.baseline.ref !== head) {
      throw new Error(`Check out the verified head of PR #${number} before applying cleanup.`);
    }
    committed = review.diff;
  } else if (target && !path) {
    const base = await commit(target);
    if (!base) throw new Error(`Unknown refactor target "${target}". Pass a path, base branch, or PR number.`);
    committed = await diff(`${base}...${head}`);
  } else {
    const base = await commit("@{upstream}") ?? await commit("main");
    if (base) committed = await diff(`${base}...${head}`);
    else if (await commit(`${head}~1`)) committed = await diff(`${head}~1..${head}`);
  }

  const working = await diff(head);
  const text = [
    committed && `## Committed changes\n${committed}`,
    !pullRequest && working && `## Uncommitted changes relative to HEAD\n${working}`,
  ].filter(Boolean).join("\n");

  return {
    text,
    async assertCurrent() {
      if (await commit("HEAD") !== head || await diff(head) !== working) {
        throw new Error("The working tree changed during cleanup review. Rerun refactor-scout.");
      }
    },
  };
}
