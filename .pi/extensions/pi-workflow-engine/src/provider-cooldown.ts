import type { RunContext } from "./agent-runner-types.ts";
import { retryClockNow, retryJitter } from "./agent-retry.ts";
import type { ProviderLimit } from "./provider-usage-limit.ts";

/** A throttle with no reset hint cools its provider down for this long, doubling for each episode that follows soon after the last. */
export const PROVIDER_COOLDOWN_BASE_MS = 10_000;
export const PROVIDER_COOLDOWN_MAX_MS = 120_000;

/** One provider's cooldown: new agents for it start no earlier than `until`. `since` names the episode. */
export interface ProviderCooldown {
  readonly since: number;
  readonly until: number;
}

interface CooldownState extends ProviderCooldown {
  /** Episodes in a row, each starting soon after the one before ended; sizes the next backoff. */
  readonly episodes: number;
}

/**
 * Per-provider cooldowns shared by every workflow run in the process, so a rate limit one agent hit holds back the
 * new agents of every run on that provider instead of each starting a session that burns its retries on the same
 * limit. Agents already running are not paused: pi retries their turns itself. Times come from the caller's clock.
 */
export class ProviderCooldowns {
  private readonly cooldowns = new Map<string, CooldownState>();

  /**
   * Note a throttle from `provider` that wants new agents held back for `delayMs` (a parsed retry-after, or
   * {@link throttleBackoffMs}). A cooldown only ever extends. `started` is true when no cooldown was in force.
   */
  throttle(provider: string, now: number, delayMs: number): { readonly cooldown: ProviderCooldown; readonly started: boolean } {
    const current = this.cooldowns.get(provider);
    const until = now + Math.max(0, delayMs);
    if (current !== undefined && current.until > now) {
      const extended = { ...current, until: Math.max(current.until, until) };
      this.cooldowns.set(provider, extended);
      return { cooldown: extended, started: false };
    }
    const episodes = current !== undefined && now - current.until < PROVIDER_COOLDOWN_MAX_MS ? current.episodes + 1 : 1;
    const started = { since: now, until, episodes };
    this.cooldowns.set(provider, started);
    return { cooldown: started, started: true };
  }

  /** The cooldown in force for `provider` at `now`, if any. */
  active(provider: string, now: number): ProviderCooldown | undefined {
    const current = this.cooldowns.get(provider);
    return current !== undefined && current.until > now ? current : undefined;
  }

  /** Consecutive episodes so far for `provider`, the next throttle's included when it would start one at `now`. */
  nextEpisode(provider: string, now: number): number {
    const current = this.cooldowns.get(provider);
    if (current === undefined) return 1;
    if (current.until > now) return current.episodes;
    return now - current.until < PROVIDER_COOLDOWN_MAX_MS ? current.episodes + 1 : 1;
  }
}

/** The cooldowns this pi process shares. */
export const processProviderCooldowns = new ProviderCooldowns();

/**
 * How long a throttle with no usable reset hint holds new agents back: the base doubled for each consecutive
 * episode, capped, with equal jitter so runs that were throttled together do not all start again together.
 */
export function throttleBackoffMs(episode: number, random: number): number {
  const ceiling = Math.min(PROVIDER_COOLDOWN_MAX_MS, PROVIDER_COOLDOWN_BASE_MS * 2 ** Math.max(0, episode - 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * Math.min(1, Math.max(0, random)));
}

/**
 * A running agent's turn failed on a throttle: cool its provider down for the reset the message names, else for a
 * jittered backoff, and log the cooldown when it starts.
 */
export function throttleProvider(
  rc: Pick<RunContext, "providerCooldowns" | "retryScheduler" | "diagnostics" | "progress">,
  limit: ProviderLimit,
): void {
  const cooldowns = rc.providerCooldowns;
  const provider = limit.details.provider;
  if (cooldowns === undefined || provider === undefined) return;
  const now = retryClockNow(rc.retryScheduler);
  const delayMs = limit.details.resetAt !== undefined && limit.details.resetAt > now
    ? limit.details.resetAt - now
    : throttleBackoffMs(cooldowns.nextEpisode(provider, now), retryJitter(rc.retryScheduler));
  const { cooldown, started } = cooldowns.throttle(provider, now, delayMs);
  if (started) rc.diagnostics.recordProviderThrottle(provider, cooldown, now, rc.progress);
}

/**
 * Hold a new live agent for `provider` until its cooldown ends, outside any concurrency slot. Cancelled with
 * `signal`. A cooldown extended meanwhile is waited out too.
 */
export async function waitForProviderCooldown(
  rc: Pick<RunContext, "providerCooldowns" | "retryScheduler" | "diagnostics" | "progress">,
  provider: string | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const cooldowns = rc.providerCooldowns;
  if (cooldowns === undefined || provider === undefined) return;
  const startedAt = retryClockNow(rc.retryScheduler);
  let now = startedAt;
  for (let cooldown = cooldowns.active(provider, now); cooldown !== undefined; cooldown = cooldowns.active(provider, now)) {
    rc.diagnostics.recordProviderCooldownWait(provider, cooldown, now, rc.progress);
    await rc.retryScheduler.sleep(cooldown.until - now, signal);
    now = retryClockNow(rc.retryScheduler);
  }
  if (now > startedAt) rc.diagnostics.recordProviderCooldownWaited(provider, now - startedAt);
}

/** Whether `provider` is cooling down now, so a call that has just taken its slots should give them back and wait. */
export function providerCoolingDown(
  rc: Pick<RunContext, "providerCooldowns" | "retryScheduler">,
  provider: string | undefined,
): boolean {
  if (rc.providerCooldowns === undefined || provider === undefined) return false;
  return rc.providerCooldowns.active(provider, retryClockNow(rc.retryScheduler)) !== undefined;
}
