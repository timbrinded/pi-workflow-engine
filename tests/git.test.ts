import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { parseGitTopLevel } from "../.pi/extensions/pi-workflow-engine/src/git.ts";
import { captureRepositoryMutationGuard, captureRepositoryResumeContext } from "../.pi/extensions/pi-workflow-engine/src/resume-context.ts";
import { addWorktree, removeWorktree, type WorktreeRef } from "../.pi/extensions/pi-workflow-engine/src/worktree.ts";
import { gitCommit, runGit } from "./resume-fixtures.ts";

/**
 * A repository at `<base>/repo` with `sub/in.txt`, reachable through a symlink to the repo root
 * (`root-link`), a symlink into `sub` (`sub-link`), and a symlinked ancestor (`base-link`, the macOS
 * `/var` -> `/private/var` shape). `base` itself is physical.
 */
async function symlinkedRepo(options: { readonly commit: boolean }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-workflow-git-symlink-")));
  const repo = join(base, "repo");
  await mkdir(join(repo, "sub"), { recursive: true });
  runGit(repo, ["init"]);
  await writeFile(join(repo, "tracked.txt"), "baseline\n", "utf8");
  await writeFile(join(repo, "sub", "in.txt"), "input\n", "utf8");
  if (options.commit) {
    runGit(repo, ["add", "."]);
    gitCommit(repo, "baseline");
  }
  await symlink(repo, join(base, "root-link"), "dir");
  await symlink(join(repo, "sub"), join(base, "sub-link"), "dir");
  const baseLink = `${base}-link`;
  await symlink(base, baseLink, "dir");
  return {
    base,
    repo,
    /** Each symlinked spelling of a cwd, with the physical cwd it names and a declared input from it. */
    spellings: [
      { cwd: join(base, "root-link"), physical: repo, input: "sub/in.txt" },
      { cwd: join(base, "root-link", "sub"), physical: join(repo, "sub"), input: "in.txt" },
      { cwd: join(base, "sub-link"), physical: join(repo, "sub"), input: "in.txt" },
      { cwd: join(baseLink, "repo", "sub"), physical: join(repo, "sub"), input: "in.txt" },
    ],
    async cleanup() {
      await rm(baseLink, { force: true });
      await rm(base, { recursive: true, force: true });
    },
  };
}

test("git top-level accepts only a root that contains the physical cwd", async () => {
  const fixture = await symlinkedRepo({ commit: true });
  try {
    const output = `${runGit(join(fixture.repo, "sub"), ["rev-parse", "--show-toplevel"])}\n`;
    assert.equal(output, `${fixture.repo}\n`, "git reports the symlink-free root");
    assert.equal(parseGitTopLevel(output, join(fixture.repo, "sub")), fixture.repo);
    assert.equal(parseGitTopLevel(output, fixture.base), undefined);
    assert.equal(parseGitTopLevel("\n", fixture.repo), undefined);
  } finally {
    await fixture.cleanup();
  }
});

test("repository capture through a symlinked cwd matches capture at the physical cwd", async () => {
  const fixture = await symlinkedRepo({ commit: true });
  try {
    for (const { cwd, physical, input } of fixture.spellings) {
      const viaLink = await captureRepositoryResumeContext(cwd, [input]);
      assert.equal(viaLink.kind, "verified", `${cwd}: ${viaLink.kind === "unverifiable" ? viaLink.reason : ""}`);
      assert.deepEqual(viaLink, await captureRepositoryResumeContext(physical, [input]), cwd);

      const guard = await captureRepositoryMutationGuard(cwd);
      assert.equal(guard.kind, "verified", `${cwd}: ${guard.kind === "unverifiable" ? guard.reason : ""}`);
      assert.deepEqual(guard, await captureRepositoryMutationGuard(physical), cwd);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("repository capture through a symlinked cwd still rejects inputs outside that cwd", async () => {
  const fixture = await symlinkedRepo({ commit: true });
  try {
    const escaped = await captureRepositoryResumeContext(join(fixture.base, "sub-link"), ["../tracked.txt"]);
    assert.equal(escaped.kind, "unverifiable");
    if (escaped.kind !== "unverifiable") assert.fail("expected workflow cwd escape rejection");
    assert.match(escaped.reason, /escapes the workflow cwd/);
  } finally {
    await fixture.cleanup();
  }
});

test("unborn-repo worktree snapshot through a symlinked cwd matches the physical cwd's", async () => {
  const fixture = await symlinkedRepo({ commit: false });
  const added: WorktreeRef[] = [];
  try {
    const physical = await addWorktree({ repoCwd: fixture.repo });
    assert.ok(!("error" in physical), "error" in physical ? physical.error : undefined);
    added.push(physical);
    for (const { cwd } of fixture.spellings) {
      const viaLink = await addWorktree({ repoCwd: cwd });
      assert.ok(!("error" in viaLink), `${cwd}: ${"error" in viaLink ? viaLink.error : ""}`);
      added.push(viaLink);
      assert.equal(viaLink.snapshot, true, cwd);
      assert.equal(viaLink.baselineOid, physical.baselineOid, cwd);
      assert.equal(await readFile(join(viaLink.path, "sub", "in.txt"), "utf8"), "input\n");
    }
  } finally {
    for (const ref of added) await removeWorktree({ repoCwd: fixture.repo, path: ref.path, snapshot: ref.snapshot });
    await fixture.cleanup();
  }
});
