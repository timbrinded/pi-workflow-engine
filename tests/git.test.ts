import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { parseGitTopLevel } from "../.pi/extensions/pi-workflow-engine/src/git.ts";
import { captureRepositoryResumeContext } from "../.pi/extensions/pi-workflow-engine/src/resume-context.ts";
import { gitCommit, runGit } from "./resume-fixtures.ts";

/** A repository at a canonical path, plus a symlink to the directory that holds it. */
async function symlinkedRepo(): Promise<{ readonly base: string; readonly realRoot: string; readonly linkedRoot: string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-workflow-git-symlink-")));
  await mkdir(join(base, "real"));
  await symlink(join(base, "real"), join(base, "linked"), "dir");
  const realRoot = join(base, "real", "repo");
  await mkdir(join(realRoot, "nested", "workflow"), { recursive: true });
  runGit(realRoot, ["init"]);
  await writeFile(join(realRoot, "tracked.txt"), "baseline\n", "utf8");
  await writeFile(join(realRoot, "nested", "workflow", "input.txt"), "input\n", "utf8");
  runGit(realRoot, ["add", "."]);
  gitCommit(realRoot, "baseline");
  return { base, realRoot, linkedRoot: join(base, "linked", "repo") };
}

function showTopLevel(cwd: string): string {
  return `${runGit(cwd, ["rev-parse", "--show-toplevel"])}\n`;
}

test("git top-level resolves through a symlinked directory in the cwd's spelling", async () => {
  const { base, realRoot, linkedRoot } = await symlinkedRepo();
  try {
    const cwd = join(linkedRoot, "nested", "workflow");
    const output = showTopLevel(cwd);
    assert.equal(output, `${realRoot}\n`, "git reports the symlink-free root");
    assert.equal(await parseGitTopLevel(output, cwd), linkedRoot);
    assert.equal(await parseGitTopLevel(output, linkedRoot), linkedRoot);
    assert.equal(await parseGitTopLevel(showTopLevel(realRoot), join(realRoot, "nested")), realRoot);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("git top-level falls back to Git's root when no ancestor of the cwd is that root", async () => {
  const { base, realRoot } = await symlinkedRepo();
  try {
    const cwd = join(base, "workflow-link");
    await symlink(join(realRoot, "nested", "workflow"), cwd, "dir");
    assert.equal(await parseGitTopLevel(showTopLevel(cwd), cwd), realRoot);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("git top-level rejects a root that does not contain the cwd", async () => {
  const { base, realRoot } = await symlinkedRepo();
  const outside = await mkdtemp(join(tmpdir(), "pi-workflow-git-outside-"));
  try {
    assert.equal(await parseGitTopLevel(`${realRoot}\n`, outside), undefined);
    assert.equal(await parseGitTopLevel(`${join(base, "missing")}\n`, outside), undefined);
    assert.equal(await parseGitTopLevel("\n", realRoot), undefined);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  }
});

test("repository capture through a symlinked directory matches capture at the real path", async () => {
  const { base, realRoot, linkedRoot } = await symlinkedRepo();
  try {
    const viaLink = await captureRepositoryResumeContext(join(linkedRoot, "nested", "workflow"), ["input.txt"]);
    const viaReal = await captureRepositoryResumeContext(join(realRoot, "nested", "workflow"), ["input.txt"]);
    assert.equal(viaLink.kind, "verified", viaLink.kind === "unverifiable" ? viaLink.reason : undefined);
    assert.deepEqual(viaLink, viaReal);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
