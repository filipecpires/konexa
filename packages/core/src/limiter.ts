/** Janela deslizante por par (hora e dia). O nó receptor é quem aplica. */
export interface WindowLimits {
  maxInteractionsPerHour: number;
  maxInteractionsPerDay: number;
}

export type LimitDecision = { ok: true } | { ok: false; window: "hour" | "day"; retryAfterMs: number };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Verifica e, se permitido, registra a interação. */
  consume(peer: string, limits: WindowLimits): LimitDecision {
    const t = this.now();
    const list = (this.hits.get(peer) ?? []).filter((ts) => ts > t - DAY);
    const inHour = list.filter((ts) => ts > t - HOUR);
    if (inHour.length >= limits.maxInteractionsPerHour) {
      this.hits.set(peer, list);
      return { ok: false, window: "hour", retryAfterMs: Math.max(0, inHour[0]! + HOUR - t) };
    }
    if (list.length >= limits.maxInteractionsPerDay) {
      this.hits.set(peer, list);
      return { ok: false, window: "day", retryAfterMs: Math.max(0, list[0]! + DAY - t) };
    }
    list.push(t);
    this.hits.set(peer, list);
    return { ok: true };
  }
}
