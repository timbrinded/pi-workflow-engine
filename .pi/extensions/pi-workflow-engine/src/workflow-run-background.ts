import { isFiniteNumber, isRecord } from "./guards.ts";
import { truncateText } from "./text.ts";
import type { WorkflowBackgroundOrigin } from "./types.ts";
import type { WorkflowRunRecord } from "./workflow-run-record.ts";

const MAX_BACKGROUND_TEXT = 2_048;
/**
 * A wake group is a short label, never free text: the record keeps it, and records never hold prompts. A
 * letter or digit, then up to 63 letters, digits, `.`, `_`, `:` or `-`.
 */
const WAKE_GROUP_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export type WorkflowRunDelivery =
  | { readonly state: "pending" }
  | { readonly state: "delivered"; readonly deliveredAt: number }
  | { readonly state: "unavailable"; readonly attemptedAt: number; readonly message: string };

export interface PersistedWorkflowBackground {
  readonly origin: WorkflowBackgroundOrigin;
  readonly delivery: WorkflowRunDelivery;
}

export function isWakeGroup(value: unknown): value is string {
  return typeof value === "string" && WAKE_GROUP_PATTERN.test(value);
}

function isTurnBudgetRemaining(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

export function createPersistedWorkflowBackground(
  origin: WorkflowBackgroundOrigin | undefined,
): PersistedWorkflowBackground | undefined {
  if (!origin) return undefined;
  return {
    origin: {
      sessionId: truncateText(origin.sessionId, MAX_BACKGROUND_TEXT),
      requestedAt: origin.requestedAt,
      ...(origin.wakeOnComplete ? { wakeOnComplete: true } : {}),
      ...(isWakeGroup(origin.wakeGroup) ? { wakeGroup: origin.wakeGroup } : {}),
      ...(origin.dynamaxContinuation ? { dynamaxContinuation: true } : {}),
      ...(isTurnBudgetRemaining(origin.turnBudgetRemaining) ? { turnBudgetRemaining: Math.floor(origin.turnBudgetRemaining) } : {}),
    },
    delivery: { state: "pending" },
  };
}

export function updateWorkflowRunDelivery(
  record: WorkflowRunRecord,
  delivery: WorkflowRunDelivery,
  at = Date.now(),
): WorkflowRunRecord {
  if (!record.background) throw new Error(`Workflow run ${record.runId} is not a background run.`);
  return {
    ...record,
    updatedAt: at,
    background: {
      origin: record.background.origin,
      delivery: delivery.state === "unavailable"
        ? { ...delivery, message: truncateText(delivery.message, MAX_BACKGROUND_TEXT) }
        : delivery,
    },
  };
}

export function isPersistedWorkflowBackground(value: unknown): value is PersistedWorkflowBackground {
  if (!isRecord(value) || !isRecord(value.origin) || !isRecord(value.delivery)) return false;
  const origin = value.origin;
  if (typeof origin.sessionId !== "string" || !isFiniteNumber(origin.requestedAt)) return false;
  if (origin.wakeOnComplete !== undefined && typeof origin.wakeOnComplete !== "boolean") return false;
  if (origin.wakeGroup !== undefined && !isWakeGroup(origin.wakeGroup)) return false;
  if (origin.dynamaxContinuation !== undefined && typeof origin.dynamaxContinuation !== "boolean") return false;
  if (origin.turnBudgetRemaining !== undefined && !isTurnBudgetRemaining(origin.turnBudgetRemaining)) return false;
  switch (value.delivery.state) {
    case "pending":
      return true;
    case "delivered":
      return isFiniteNumber(value.delivery.deliveredAt);
    case "unavailable":
      return isFiniteNumber(value.delivery.attemptedAt) && typeof value.delivery.message === "string";
    default:
      return false;
  }
}
