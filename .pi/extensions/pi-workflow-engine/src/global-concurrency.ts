import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { RunContext } from "./agent-runner-types.ts";
import { abortReason, throwIfAborted } from "./cancellation.ts";
import { Semaphore } from "./concurrency.ts";
import { parseWorkflowIntegerString } from "./options.ts";

export const GLOBAL_CONCURRENCY_MIN = 1;
export const GLOBAL_CONCURRENCY_MAX = 256;
/** The cross-run cap when PI_WORKFLOW_GLOBAL_CONCURRENCY is unset and no run asks for more at once. */
export const DEFAULT_GLOBAL_CONCURRENCY = 8;

/**
 * How many agents may run at once across every workflow run in this pi process, as one run sees it: the user's
 * PI_WORKFLOW_GLOBAL_CONCURRENCY when set, else the larger of 8 and the run's own concurrency, so a run alone is
 * never held below the cap it asked for.
 */
export function globalConcurrencyCap(runConcurrency: number, env: Record<string, string | undefined> = process.env): number {
  const configured = parseWorkflowIntegerString(env.PI_WORKFLOW_GLOBAL_CONCURRENCY);
  if (configured === undefined) return Math.max(DEFAULT_GLOBAL_CONCURRENCY, runConcurrency);
  return Math.min(GLOBAL_CONCURRENCY_MAX, Math.max(GLOBAL_CONCURRENCY_MIN, configured));
}

interface SlotHolder {
  readonly slot: { users: number };
  active: boolean;
  children?: Semaphore;
}

interface SlotWaiter {
  readonly capacity: number;
  readonly admit: () => void;
}

/**
 * Agent slots shared by every workflow run in the process, so concurrent runs (a synchronous run beside
 * background ones) do not each put their full concurrency on the same provider. A run takes one inside its own
 * semaphore slot, never the other way round, so lock order is the same for every run and none can deadlock.
 *
 * Each acquirer brings its own capacity (see {@link globalConcurrencyCap}): it is admitted while fewer agents
 * than that hold a slot. Waiters are admitted strictly in arrival order, so a run asking for less is never starved.
 *
 * Nested workflows can take spare slots. Once full, each waiting parent can lend its slot to one child at
 * a time, so nested runs still progress when every slot belongs to an agent waiting for its children.
 */
export class GlobalAgentSlots {
  private active = 0;
  private readonly waiters: SlotWaiter[] = [];
  private readonly holding = new AsyncLocalStorage<SlotHolder>();

  async run<T>(
    capacity: number,
    fn: () => Promise<T>,
    options: {
      readonly signal?: AbortSignal;
      /** Called when the call has to wait because every slot it may use is held. */
      readonly onWait?: () => void;
      readonly onQueueWaitMs?: (durationMs: number) => void;
    } = {},
  ): Promise<T> {
    const parent = this.holding.getStore();
    throwIfAborted(options.signal);
    const queuedAt = performance.now();
    if (this.waiters.length === 0 && this.active < capacity) {
      this.active++;
    } else if (parent?.active) {
      const children = parent.children ??= new Semaphore(1);
      return await children.run(
        // A background child can outlive its parent, including while queued here.
        () => parent.active ? this.useSlot(parent.slot, fn) : this.run(capacity, fn, options),
        options,
      );
    } else {
      options.onWait?.();
      await this.waitForSlot(capacity, options.signal);
    }
    return await this.useSlot({ users: 0 }, async () => {
      options.onQueueWaitMs?.(performance.now() - queuedAt);
      throwIfAborted(options.signal);
      return await fn();
    });
  }

  private async useSlot<T>(slot: SlotHolder["slot"], fn: () => Promise<T>): Promise<T> {
    const holder: SlotHolder = { slot, active: true };
    slot.users++;
    try {
      return await this.holding.run(holder, fn);
    } finally {
      holder.active = false;
      if (--slot.users === 0) {
        this.active--;
        this.admitWaiters();
      }
    }
  }

  /** Agents holding a slot now. */
  activeCount(): number {
    return this.active;
  }

  /** Admit waiters from the front while the first one fits; one that does not holds back those behind it. */
  private admitWaiters(): void {
    while (this.waiters.length > 0 && this.active < this.waiters[0].capacity) {
      const next = this.waiters.shift();
      if (next === undefined) return;
      this.active++;
      next.admit();
    }
  }

  private async waitForSlot(capacity: number, signal: AbortSignal | undefined): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const waiter: SlotWaiter = {
        capacity,
        admit: () => {
          // Admitted: the slot is this call's now, and `run` releases it even if the call was cancelled meanwhile.
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index === -1) return;
        this.waiters.splice(index, 1);
        reject(abortReason(signal));
        // A cancelled first waiter may have held back others that fit.
        this.admitWaiters();
      };
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/** The one set of slots this pi process shares. */
export const processAgentSlots = new GlobalAgentSlots();

/**
 * Run an agent or classifier call in one of the process-wide slots its run shares, from inside the run's own
 * semaphore slot. A run with no `globalSlots` runs it directly.
 */
export async function runInGlobalSlot<T>(
  rc: Pick<RunContext, "globalSlots" | "signal" | "diagnostics" | "progress" | "perf">,
  fn: () => Promise<T>,
): Promise<T> {
  const global = rc.globalSlots;
  if (global === undefined) return await fn();
  return await global.slots.run(global.capacity, fn, {
    signal: rc.signal,
    onWait: () => rc.diagnostics.recordGlobalSlotWait(global.capacity, rc.progress),
    onQueueWaitMs: (durationMs) => rc.perf.observe("agent.global_queue_wait_ms", durationMs),
  });
}
