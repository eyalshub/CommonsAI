import type { Resolved } from "../models/catalog.ts";

export type FallbackReason = "rate_limited" | "unavailable" | "unreachable" | "cooldown" | "payment_required";
/** One attempt that did not answer: failed upstream before its first byte, or skipped by the server because its model was cool. */
export type Attempt = { model: string; provider: string; reason: FallbackReason; status: number | null; retryAfter: string | null; ms: number; message?: string };

export const COOLDOWN_DEFAULT_S = 5;
export const COOLDOWN_MAX_S = 60;
/** A 402 is the account's (credit gone), not the model's: the whole provider is cool this long, so a fallback goes to another provider. */
export const PAYMENT_COOLDOWN_S = 300;

/** Seconds from a Retry-After header: an integer, or an HTTP date relative to `now`; anything else, or a past date, is the default; capped. */
function retrySeconds(retryAfter: string | null, now: number): number {
  let s = COOLDOWN_DEFAULT_S;
  if (retryAfter !== null) {
    const t = retryAfter.trim();
    if (/^\d+$/.test(t)) s = Number(t);
    else {
      const date = Date.parse(t);
      if (!Number.isNaN(date) && date > now) s = (date - now) / 1000;
    }
  }
  return Math.min(s, COOLDOWN_MAX_S);
}

/** Process-local: a model is cool from a fallback-class failure until `Retry-After` (capped at 60 s, default 5 s) has passed; a restart forgets. */
export class Cooldowns {
  private readonly until = new Map<string, number>();

  /** Cools `model` and returns when it is warm again (ms since the epoch). */
  coolDown(model: string, retryAfter: string | null, now = Date.now()): number {
    const t = now + retrySeconds(retryAfter, now) * 1000;
    this.until.set(model, t);
    return t;
  }

  /** Cools every model of `provider` for `seconds` (a 402). */
  coolProvider(provider: string, seconds = PAYMENT_COOLDOWN_S, now = Date.now()): void {
    this.until.set(`provider:${provider}`, now + seconds * 1000);
  }

  /** The model is cool, or its whole provider is. */
  isCoolFor(r: Pick<Resolved, "model" | "providerName">, now = Date.now()): boolean {
    return this.isCool(r.model, now) || this.isCool(`provider:${r.providerName}`, now);
  }

  isCool(model: string, now = Date.now()): boolean {
    const t = this.until.get(model);
    if (t === undefined) return false;
    if (t > now) return true;
    this.until.delete(model);
    return false;
  }
}

/** The fallback class of a first attempt: 429, 402, 5xx or a fetch that threw; any other 4xx, a 200 and a mid-stream close are not. */
export function reasonOf(status: number | null, unreachable: boolean): FallbackReason | null {
  if (unreachable) return "unreachable";
  if (status === 429) return "rate_limited";
  if (status === 402) return "payment_required";
  if (status !== null && status >= 500) return "unavailable";
  return null;
}

/** Every candidate that is not the failed model and not cool, in catalog order (Wave 3: the server takes the first hops from it). */
export function pickFallbacks(all: Resolved[], failed: string, cool: Cooldowns, now = Date.now()): Resolved[] {
  return all.filter((r) => r.model !== failed && !cool.isCoolFor(r, now));
}

/** The first of `pickFallbacks`. */
export const pickFallback = (all: Resolved[], failed: string, cool: Cooldowns, now = Date.now()): Resolved | undefined => pickFallbacks(all, failed, cool, now)[0];
