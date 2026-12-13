import assert from "node:assert/strict";
import { test } from "bun:test";
import { AMBIGUOUS_JOURNAL_MATCH_REASON } from "../.pi/extensions/pi-workflow-engine/src/journal.ts";
import {
  classifyResumeReason,
  isResumeOutcomeKey,
  RESUME_OUTCOME_FIXES,
  RESUME_OUTCOME_KEYS,
  RESUME_POLICY_OFF_REASON,
  resumeOutcomeKey,
  type ResumeReasonClass,
} from "../.pi/extensions/pi-workflow-engine/src/resume-accounting.ts";

test("every reason the engine gives for a miss buckets into its fixed class", () => {
  const known: Readonly<Record<string, ResumeReasonClass>> = {
    "repository state changed": "repository-changed",
    "repository HEAD changed": "repository-changed",
    "isolated baseline changed": "repository-changed",
    "working tree contents changed": "repository-changed",
    "main workspace changed outside the isolated worktree": "repository-changed",
    "workflow name changed": "workflow-changed",
    "workflow source changed": "workflow-changed",
    "coding-agent runtime changed": "runtime-changed",
    "effective system prompt changed": "system-prompt-changed",
    "effective model changed": "model-changed",
    "effective thinking level changed": "thinking-level-changed",
    "effective tools or session state changed": "tools-changed",
    "resolved skills changed": "skills-changed",
    "effective session state could not be verified": "unverifiable",
    "resolved skills could not be verified": "unverifiable",
    "journal entry predates effective replay identity": "legacy-entry",
    "journal entry predates replay contract v2": "legacy-entry",
    "cached structured result does not match the current schema": "result-invalid",
    "cached isolated patch does not apply to the current baseline (error: patch failed: src/a.ts:3)": "result-invalid",
    [RESUME_POLICY_OFF_REASON]: "policy-off",
    "resume policy must be read-only or off": "invalid-policy",
    "read-only resume accepts at most 128 repository inputs": "invalid-policy",
    "repository replay does not support tracked symbolic links: secrets/link.env": "unsupported-repository",
    "repository replay encountered unsupported tracked mode 100600: private/notes.md": "unsupported-repository",
    "git-visible repository state contains unmerged paths": "unsupported-repository",
    "isolated mutation guard requires a Git worktree": "unsupported-repository",
    // Git failures quote command output, and the class keeps none of it.
    "git unstaged diff capture failed (exit 128: fatal: bad object deadbeef in /home/me/project)": "unverifiable",
    "skill review could not be fingerprinted: ENOENT /home/me/.pi/skills/review/SKILL.md": "unverifiable",
  };
  for (const [reason, expected] of Object.entries(known)) assert.equal(classifyResumeReason(reason), expected, reason);
});

test("a call's outcome counts under a key from the fixed vocabulary, with several matches as ambiguous", () => {
  assert.equal(resumeOutcomeKey({ kind: "replayed" }), "replayed");
  assert.equal(resumeOutcomeKey({ kind: "live-no-entry" }), "live-no-entry");
  assert.equal(resumeOutcomeKey({ kind: "unverified-skipped" }), "unverified-skipped");
  assert.equal(resumeOutcomeKey({ kind: "invalidated", reason: AMBIGUOUS_JOURNAL_MATCH_REASON }), "ambiguous");
  assert.equal(resumeOutcomeKey({ kind: "invalidated", reason: "effective system prompt changed" }), "invalidated:system-prompt-changed");
  assert.equal(
    resumeOutcomeKey({ kind: "disabled", reason: "repository replay does not support tracked submodules: vendor/lib" }),
    "disabled:unsupported-repository",
  );
  assert.equal(resumeOutcomeKey({ kind: "disabled", reason: RESUME_POLICY_OFF_REASON }), "disabled:policy-off");

  // Keys and fixes are fixed text: no key can carry a path.
  assert.ok(RESUME_OUTCOME_KEYS.every((key) => /^[a-z:-]+$/.test(key)));
  assert.ok(Object.keys(RESUME_OUTCOME_FIXES).every(isResumeOutcomeKey));
  assert.equal(isResumeOutcomeKey("invalidated:secrets/link.env"), false);
});
