import { AsyncLocalStorage } from "node:async_hooks";

/** One fan-out's slots, and whether a call in any of them ended before it queued. */
interface FanOutRefusals {
  refused: boolean;
}

/** One fan-out slot's async work, and whether a call in it already ended before it queued. */
interface SlotRefusals {
  readonly streak: RefusalStreak;
  readonly fanOut: FanOutRefusals;
  refused: boolean;
}

const slotContext = new AsyncLocalStorage<SlotRefusals>();

/** One `parallel`/`pipeline` call's share of a {@link RefusalStreak}. */
export interface FanOutStreak {
  /** Run one slot's thunk (and, in a pipeline, every stage after it) as that slot. */
  runSlot<T>(start: () => Promise<T>): Promise<T>;
  /** Whether a call in any slot ended before it queued, so the fan-out counts once. */
  refused(): boolean;
}

/**
 * Calls a run ended before they queued (refused, or rejected as script errors) since one was admitted, counted so a
 * script retrying them in a loop can be stopped, while one fan-out over more items than the run admits cannot reach
 * the limit. A slot's first such call is its fan-out's, which counts once as the fan-out settles; a slot's later ones
 * are retries, and count each. A call outside any fan-out counts each.
 */
export class RefusalStreak {
  private count = 0;

  /** Count one call that ended before it queued; the streak, or undefined when the call's fan-out counts it instead. */
  note(): number | undefined {
    const slot = slotContext.getStore();
    if (slot !== undefined && slot.streak === this && !slot.refused) {
      slot.refused = true;
      slot.fanOut.refused = true;
      return undefined;
    }
    return ++this.count;
  }

  /** A call passed the checks before its queue, so the script is not looping on refusals. */
  reset(): void {
    this.count = 0;
  }

  openFanOut(): FanOutStreak {
    const fanOut: FanOutRefusals = { refused: false };
    return {
      runSlot: (start) => slotContext.run({ streak: this, fanOut, refused: false }, start),
      refused: () => fanOut.refused,
    };
  }
}
