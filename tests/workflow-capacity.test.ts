import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hostWorkflowModelProfiles } from "../.pi/extensions/pi-workflow-engine/src/model-profiles.ts";
import { defaultConcurrency } from "../.pi/extensions/pi-workflow-engine/src/options.ts";
import {
  formatWorkflowCapacityLine,
  resolveWorkflowCapacity,
  type WorkflowCapacity,
  type WorkflowCapacityContext,
} from "../.pi/extensions/pi-workflow-engine/src/workflow-capacity.ts";

function model(provider: string, id: string): Model<Api> {
  return { provider, id } as Model<Api>;
}

const CAPACITY: WorkflowCapacity = {
  concurrency: 8,
  maxAgents: 64,
  agentTimeoutMs: 1_800_000,
  globalConcurrency: 8,
  profiles: hostWorkflowModelProfiles(model("anthropic", "claude-host")),
  classifier: "openrouter/jev",
  gitWorkTree: true,
};

function capacityContext(
  cwd: string,
  hostModel: Model<Api> | undefined,
  classifiers: () => Promise<readonly { provider: string; id: string }[]>,
): WorkflowCapacityContext {
  return {
    cwd,
    model: hostModel,
    modelRegistry: {
      find: (provider: string, id: string) => model(provider, id),
      getAvailableOfType: classifiers,
    } as unknown as ExtensionContext["modelRegistry"],
  };
}

test("the capacity line states the run limits, profile routes, classifier, worktree isolation and the default tool set", () => {
  assert.equal(
    formatWorkflowCapacityLine(CAPACITY),
    "Workflow capacity: per run, at most 64 agents in all (maxAgents) and 8 at once (concurrency), each stopped after 30m; "
      + "profiles small = host model (low effort), medium = host model (medium effort), big = host model (high effort); "
      + "api.classify available (openrouter/jev); worktree isolation available (git work tree); "
      + "an agent() with no tools, toolHints or isolation gets pi's default tools, edit and write included, in the shared checkout.",
  );

  assert.match(
    formatWorkflowCapacityLine({ ...CAPACITY, globalConcurrency: 3 }),
    /8 at once \(concurrency\), but at most 3 at once across every workflow run in this pi process \(PI_WORKFLOW_GLOBAL_CONCURRENCY\), each stopped/,
  );

  const limited = formatWorkflowCapacityLine({ ...CAPACITY, classifier: null, gitWorkTree: false });
  assert.match(limited, /api\.classify unavailable: no classifier model has working credentials, so classify\(\) rejects/);
  assert.match(limited, /worktree isolation unavailable: the cwd is not in a git work tree/);
  const unchecked = formatWorkflowCapacityLine({ ...CAPACITY, classifier: undefined, gitWorkTree: undefined });
  assert.doesNotMatch(unchecked, /classify|worktree isolation/);
  assert.match(
    formatWorkflowCapacityLine({ ...CAPACITY, profiles: { error: "Invalid workflow model profile config at x: bad." } }),
    /model profiles do not load, so every run fails until \/workflow:models fixes them: Invalid workflow model profile config at x: bad\./,
  );
});

test("the capacity line names configured routes and stays the same whichever host model is selected", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-workflow-capacity-"));
  try {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "workflow-models.json"), JSON.stringify({ profiles: { big: { model: "openai/gpt-5.5", thinkingLevel: "xhigh" }, medium: { model: "openai/gpt-5-mini" } } }));
    const probes = { gitWorkTree: async () => true };
    const classifiers = async () => [{ provider: "openrouter", id: "jev" }];

    const first = formatWorkflowCapacityLine(await resolveWorkflowCapacity(capacityContext(cwd, model("anthropic", "a"), classifiers), probes));
    const switched = formatWorkflowCapacityLine(await resolveWorkflowCapacity(capacityContext(cwd, model("openai", "b"), classifiers), probes));

    assert.equal(switched, first, "a /model switch must not change the cached catalog text");
    assert.match(first, new RegExp(`at most \\d+ agents in all \\(maxAgents\\) and ${defaultConcurrency()} at once`));
    assert.match(first, /profiles small = host model \(low effort\), medium = openai\/gpt-5-mini \(host effort\), big = openai\/gpt-5\.5 \(xhigh effort\);/);
    assert.match(first, /api\.classify available \(openrouter\/jev\)/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a classifier or git probe that cannot answer is left out instead of guessed", async () => {
  const capacity = await resolveWorkflowCapacity(
    capacityContext(process.cwd(), undefined, async () => {
      throw new Error("auth store locked");
    }),
    {
      gitWorkTree: async () => {
        throw new Error("git missing");
      },
    },
  );

  assert.equal(capacity.classifier, undefined);
  assert.equal(capacity.gitWorkTree, undefined);
  assert.equal(
    (await resolveWorkflowCapacity(capacityContext(process.cwd(), undefined, async () => []), { gitWorkTree: async () => false })).classifier,
    null,
  );
});

test("the git probe reads a directory outside any repository as no work tree", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-workflow-capacity-nongit-"));
  try {
    const capacity = await resolveWorkflowCapacity(capacityContext(cwd, undefined, async () => []));
    assert.equal(capacity.gitWorkTree, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
