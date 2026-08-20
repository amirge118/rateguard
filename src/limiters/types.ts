export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  /** Epoch ms: on denial, when this exact request would succeed; on success, when the bucket is back to full. */
  resetAt: number;
}

/**
 * Common shape both SlidingWindowLimiter and GcraLimiter satisfy, so the
 * gateway layer (rateLimitHook.ts) can drive either one identically without
 * knowing which algorithm is behind a given route.
 */
export interface RateLimiter {
  /** The configured ceiling reported in the X-RateLimit-Limit header — `limit` for the sliding window, `capacity` for GCRA. */
  readonly limit: number;
  allow(key: string): Promise<RateLimitDecision>;
}

/**
 * A RateLimiter that also supports weighted cost and compensation — see
 * ADR 0005. Only GcraLimiter implements this: a "count of discrete events"
 * limiter like SlidingWindowLimiter doesn't have a natural notion of one
 * event being "worth more" than another (a login attempt is a login
 * attempt), so this is deliberately NOT folded into the base RateLimiter
 * interface — see ADR 0005's Alternatives for why forcing it onto every
 * limiter would be the wrong default instead of an honest capability split.
 */
export interface WeightedRateLimiter extends RateLimiter {
  /** Same as allow(), but this request consumes `cost` tokens instead of 1. */
  allowWeighted(key: string, cost: number): Promise<RateLimitDecision>;
  /**
   * Compensating action for a request that consumed `cost` tokens here but
   * was ultimately rejected by a DIFFERENT dimension in a multi-dimensional
   * check (multiLimitHook.ts) — gives the tokens back. Best-effort, not a
   * distributed transaction; see ADR 0005's Consequences for the bounded
   * imprecision this accepts.
   */
  refund(key: string, cost: number): Promise<void>;
}

export function isWeightedRateLimiter(limiter: RateLimiter): limiter is WeightedRateLimiter {
  return typeof (limiter as Partial<WeightedRateLimiter>).allowWeighted === "function";
}
