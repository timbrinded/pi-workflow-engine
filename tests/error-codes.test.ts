import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { WorkflowAgentLimitError, WorkflowAgentTimeoutError, WorkflowRunawayLoopError } from "../.pi/extensions/pi-workflow-engine/src/agent-limits.ts";
import { WorkflowProviderError } from "../.pi/extensions/pi-workflow-engine/src/agent-retry.ts";
import { WorkflowBudgetExceededError } from "../.pi/extensions/pi-workflow-engine/src/budget.ts";
import { WorkflowAgentSkippedError } from "../.pi/extensions/pi-workflow-engine/src/cancellation.ts";
import { WorkflowClassifierError, WorkflowClassifierUnavailableError } from "../.pi/extensions/pi-workflow-engine/src/classify.ts";
import {
  agentErrorCode,
  WORKFLOW_ERROR_CODES,
  workflowErrorCode,
} from "../.pi/extensions/pi-workflow-engine/src/error-codes.ts";
import { WorkflowHostToolUnavailableError } from "../.pi/extensions/pi-workflow-engine/src/host-tools.ts";
import { WorkflowProviderUsageLimitError } from "../.pi/extensions/pi-workflow-engine/src/provider-usage-limit.ts";
import { WorkflowStructuredOutputError } from "../.pi/extensions/pi-workflow-engine/src/structured-output.ts";
import { WorkflowToolHintUnavailableError } from "../.pi/extensions/pi-workflow-engine/src/tool-capabilities.ts";

const EXTENSION_ROOT = fileURLToPath(new URL("../.pi/extensions/pi-workflow-engine/", import.meta.url));

test("every engine error class carries a code from the fixed vocabulary", () => {
  const errors = [
    new WorkflowAgentTimeoutError("agent", 1_000),
    new WorkflowAgentLimitError(1),
    new WorkflowAgentSkippedError("agent"),
    new WorkflowBudgetExceededError(10, 12),
    new WorkflowBudgetExceededError(10, 12, { scope: "agent" }),
    new WorkflowStructuredOutputError("agent", 2),
    new WorkflowClassifierUnavailableError("none"),
    new WorkflowClassifierError("failed"),
    new WorkflowProviderError("overloaded", { stopReason: "error", retryable: true }),
    new WorkflowProviderUsageLimitError({ stopReason: "error", providerMessage: "limit" }),
    new WorkflowHostToolUnavailableError(["mcp__server__tool"], true),
    new WorkflowToolHintUnavailableError(["search"]),
    new WorkflowRunawayLoopError(10_000),
  ];

  assert.deepEqual(errors.map(workflowErrorCode).sort(), [...WORKFLOW_ERROR_CODES].sort());
});

test("the vocabulary lists every WORKFLOW_ code literal in the extension source", () => {
  const literals = new Set<string>();
  for (const entry of readdirSync(EXTENSION_ROOT, { recursive: true, encoding: "utf8" })) {
    if (!entry.endsWith(".ts")) continue;
    for (const match of readFileSync(join(EXTENSION_ROOT, entry), "utf8").matchAll(/"(WORKFLOW_[A-Z_]+)"/g)) {
      literals.add(match[1]);
    }
  }

  assert.deepEqual([...literals].sort(), [...WORKFLOW_ERROR_CODES].sort());
});

test("a row code never comes from a thrown value's own name or unknown code", () => {
  const hostile = new Proxy({}, {
    get() {
      throw new Error("trap");
    },
  });

  assert.equal(agentErrorCode(new WorkflowAgentTimeoutError("agent", 1_000)), "WORKFLOW_AGENT_TIMEOUT");
  assert.equal(agentErrorCode(Object.assign(new Error("x"), { name: "prompt text", code: "ENOENT" })), "error");
  assert.equal(agentErrorCode("WORKFLOW_AGENT_TIMEOUT"), "error");
  assert.equal(agentErrorCode(hostile), "error");
});
