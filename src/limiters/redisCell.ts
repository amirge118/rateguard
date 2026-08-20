import type { Redis } from "ioredis";
import type { RateLimitDecision, WeightedRateLimiter } from "./types.js";

export type { RateLimitDecision } from "./types.js";

/**
 * Token-bucket rate limiter backed by the `redis-cell` module's
 * `CL.THROTTLE` command — a native (Rust) implementation of the exact same
 * GCRA algorithm as `GcraLimiter`, used ONLY to benchmark our hand-rolled
 * Lua version against it (ADR 0009). Not wired into the gateway (app.ts)
 * anywhere: this is a comparison tool, not a second production option.
 *
 * `CL.THROTTLE key max_burst count period [quantity]` returns
 * `[is_limited, limit, remaining, retry_after_s, reset_after_s]`. The
 * parameter mapping to GcraLimiter's constructor:
 *   - max_burst = capacity - 1 (redis-cell counts the burst as ADDITIONAL
 *     requests beyond the first; GcraLimiter's `capacity` is the total).
 *   - count / period = refillTokens / (refillIntervalMs / 1000) -- but
 *     period must be a whole number of seconds (CL.THROTTLE has no
 *     sub-second resolution), so refillIntervalMs here must be a multiple
 *     of 1000. GcraLimiter has no such restriction (its Lua script works
 *     in milliseconds throughout) -- a real, if minor, capability gap.
 */
export class RedisCellLimiter implements WeightedRateLimiter {
  constructor(
    private readonly redis: Redis,
    public readonly capacity: number,
    private readonly refillTokens: number,
    private readonly refillIntervalMs: number,
    private readonly keyPrefix = "redis-cell",
  ) {
    if (capacity < 1) {
      throw new RangeError("RedisCellLimiter: capacity must be at least 1");
    }
    if (refillIntervalMs % 1000 !== 0) {
      throw new RangeError(
        "RedisCellLimiter: CL.THROTTLE only supports whole-second periods; " +
          "refillIntervalMs must be a multiple of 1000",
      );
    }
  }

  get limit(): number {
    return this.capacity;
  }

  async allow(key: string): Promise<RateLimitDecision> {
    return this.allowWeighted(key, 1);
  }

  async allowWeighted(key: string, cost: number): Promise<RateLimitDecision> {
    if (cost < 1) {
      throw new RangeError(`RedisCellLimiter: cost must be at least 1, got ${cost}`);
    }
    if (cost > this.capacity) {
      throw new RangeError(
        `RedisCellLimiter: cost (${cost}) exceeds capacity (${this.capacity}); this request could never be admitted`,
      );
    }

    const maxBurst = this.capacity - 1;
    const periodSeconds = this.refillIntervalMs / 1000;

    const result = (await this.redis.call(
      "CL.THROTTLE",
      this.redisKey(key),
      maxBurst,
      this.refillTokens,
      periodSeconds,
      cost,
    )) as [isLimited: number, limit: number, remaining: number, retryAfterSec: number, resetAfterSec: number];
    const [isLimited, , remaining, , resetAfterSec] = result;

    return {
      allowed: isLimited === 0,
      remaining,
      // CL.THROTTLE reports reset_after RELATIVE to whenever Redis
      // evaluated the command, not an absolute timestamp -- unlike our own
      // Lua scripts, which read Redis's clock explicitly (ADR 0001) and
      // can therefore return an absolute resetAt. Anchoring this to the
      // CALLING PROCESS's Date.now() instead reintroduces exactly the
      // clock-drift risk ADR 0001 avoided by reading Redis's own clock --
      // acceptable for a benchmark-only comparison tool, but a real
      // capability gap versus GcraLimiter if this were ever used for
      // anything more than that. See ADR 0009.
      resetAt: Date.now() + Math.max(0, resetAfterSec) * 1000,
    };
  }

  /**
   * Not supported: redis-cell manages CL.THROTTLE's internal state
   * opaquely and exposes no compensating operation to give tokens back.
   * GcraLimiter's refund() works because we control the storage format
   * (a plain number, adjustable with INCRBYFLOAT); redis-cell's internal
   * representation isn't ours to touch. This is a genuine capability gap,
   * not an oversight -- see ADR 0009's Consequences.
   */
  async refund(_key: string, _cost: number): Promise<void> {
    throw new Error(
      "RedisCellLimiter.refund() is not supported: redis-cell exposes no compensating " +
        "operation for CL.THROTTLE's internal state.",
    );
  }

  private redisKey(key: string): string {
    return `${this.keyPrefix}:${key}`;
  }
}
