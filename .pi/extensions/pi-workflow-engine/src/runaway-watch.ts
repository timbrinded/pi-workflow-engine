import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Calls in a row that started no agent before a script is stopped as a runaway loop. Far above the retries of any real
 * script, and reached within seconds by a loop that retries calls the run refuses. Fan-out slots that loop side by
 * side reach it together, past the {@link LOOP_LENGTH} that tells a loop from a slot's few calls.
 */
export const RUNAWAY_LOOP_LIMIT = 10_000;

/** A fan-out slot, or the script's own body, that made more calls in a row than this without an agent is looping. */
const LOOP_LENGTH = 100;

/**
 * Calls across the whole run that started no agent, since the last one that did, before it is stopped however they
 * are spread, as by a fan-out that keeps adding work to its own list. Far above any list a script fans out over.
 */
export const RUNAWAY_TOTAL_LIMIT = 100_000;

/** Calls made one after another by one line of a script's work: its own body, or one fan-out slot. */
interface CallChain {
  readonly watch: RunawayWatch;
  /** The fan-out or sub-workflow the chain runs in; none for the script's own body. */
  readonly group: WatchedCall | undefined;
  /** The admission count `length` was reached at; an agent admitted since makes it 0. */
  epoch: number;
  length: number;
}

const currentChain = new AsyncLocalStorage<CallChain>();

/** `agent` for a call that is one agent or classifier request; `group` for one that makes calls of its own. */
export type WatchedCallKind = "agent" | "group";

/** One call a script made, from its start until {@link settle}. */
export class WatchedCall {
  private readonly epoch: number;
  private readonly start: number;
  /** A call inside this group started no agent. */
  private idle = false;
  /** A call inside this group answered, from the journal or a classifier. */
  private worked = false;

  constructor(
    private readonly watch: RunawayWatch,
    private readonly kind: WatchedCallKind,
    private readonly chain: CallChain,
  ) {
    this.epoch = watch.admissions;
    this.start = watch.lengthOf(chain);
  }

  /**
   * Run one slot of this group (a `parallel` thunk, a pipeline item's whole chain, a sub-workflow's script) as a chain
   * of its own. It carries on from this call's, so a script that recurses through fan-outs still grows one chain.
   */
  runSlot<T>(start: () => Promise<T>): Promise<T> {
    const length = this.epoch === this.watch.admissions ? this.start : 0;
    return currentChain.run({ watch: this.watch, group: this, epoch: this.watch.admissions, length }, start);
  }

  /**
   * The call settled. Whether it started no agent, and so counts: it failed before one was admitted, or it is a group
   * whose calls did, or that did nothing at all (an empty fan-out, thunks that threw before their agent). A group
   * counts once however many of its calls did, so one fan-out over more items than the run admits is not a loop.
   */
  settle(succeeded: boolean): boolean {
    const idle = this.epoch === this.watch.admissions
      && (!succeeded || (this.kind === "group" && (this.idle || !this.worked)));
    const { group } = this.chain;
    if (!idle) {
      if (group !== undefined) group.worked = true;
      return false;
    }
    if (group !== undefined) group.idle = true;
    this.watch.count(this.chain, this.start + 1);
    return true;
  }
}

/**
 * Finds the script that loops on calls that start no agent, so its run can be stopped: calls refused by the agent
 * limit, the budget or a usage window, rejected as script errors, or fan-outs with nothing to run. Such a loop costs
 * nothing and so nothing else ends it, while every loop that starts agents ends at the run's agent limit.
 */
export class RunawayWatch {
  private admitted = 0;
  /** Calls since the last admission that started no agent, and those of them that a looping chain made. */
  private total = 0;
  private looped = 0;
  private readonly body: CallChain = { watch: this, group: undefined, epoch: 0, length: 0 };

  /** Watch a call the script is making now. */
  open(kind: WatchedCallKind): WatchedCall {
    return new WatchedCall(this, kind, this.chain());
  }

  /** How many calls in a row started no agent, once the script making a call now is looping on them. */
  looping(): number | undefined {
    const inLoop = this.looped >= RUNAWAY_LOOP_LIMIT - LOOP_LENGTH && this.lengthOf(this.chain()) > LOOP_LENGTH;
    return inLoop || this.total >= RUNAWAY_TOTAL_LIMIT ? this.total : undefined;
  }

  /** An agent was admitted to run live, which only the agent limit bounds: every count starts again. */
  noteAdmission(): void {
    this.admitted++;
    this.total = 0;
    this.looped = 0;
  }

  get admissions(): number {
    return this.admitted;
  }

  lengthOf(chain: CallChain): number {
    return chain.epoch === this.admitted ? chain.length : 0;
  }

  /** Calls started side by side each count from where they started, so only calls made in turn grow a chain. */
  count(chain: CallChain, length: number): void {
    this.total++;
    if (length > LOOP_LENGTH) this.looped++;
    chain.length = Math.max(this.lengthOf(chain), length);
    chain.epoch = this.admitted;
  }

  /** The chain of the code running now. A script never sees another run's, but a run started inside a slot could. */
  private chain(): CallChain {
    const chain = currentChain.getStore();
    return chain !== undefined && chain.watch === this ? chain : this.body;
  }
}
