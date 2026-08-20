import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Redis, Result } from "ioredis";
import type { RateLimitDecision, WeightedRateLimiter } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(path.join(__dirname, "gcra.lua"), "utf8");

export type { RateLimitDecision } from "./types.js";

declare module "ioredis" {
  interface RedisCommander<Context> {
    gcraCheck(
      key: string,
      capacity: string | number,
      refillTokens: string | number,
      refillIntervalMs: string | number,
      cost: string | number,
    ): Result<[allowed: number, remaining: number, resetAt: number], Context>;
  }
}

// Per-INSTANCE, not a single module-level boolean -- see the identical
// comment in idempotency/idempotencyStore.ts for why.
const registeredClients = new WeakSet<Redis>();

function ensureRegistered(redis: Redis): void {
  if (registeredClients.has(redis)) return;
  redis.defineCommand("gcraCheck", { numberOfKeys: 1, lua: SCRIPT });
  registeredClients.add(redis);
}

/**
 * Token-bucket-equivalent rate limiter implemented via GCRA, backed by a
 * single atomic Redis Lua script — see gcra.lua and
 * docs/adr/0003-gcra-token-bucket.md for the reasoning, ADR 0001 for why
 * atomicity has to be a single Redis-side script in the first place, and
 * ADR 0005 for the weighted-cost / refund additions below.
 *
 * Unlike SlidingWindowLimiter's hard cap, this allows a burst of up to
 * `capacity` requests instantly from an idle state, then admits new
 * requests at a steady `refillTokens` per `refillIntervalMs` afterwards —
 * instead of blocking everything until an entire window rolls over.
 */
export class GcraLimiter implements WeightedRateLimiter {
  /** Time to earn one token at the steady-state rate — computed once, reused by refund(). */
  private readonly emissionIntervalMs: number;

  constructor(
    private readonly redis: Redis,
    public readonly capacity: number,
    private readonly refillTokens: number,
    private readonly refillIntervalMs: number,
    private readonly keyPrefix = "gcra",
  ) {
    if (capacity < 1) {
      throw new RangeError("GcraLimiter: capacity must be at least 1");
    }
    this.emissionIntervalMs = refillIntervalMs / refillTokens;
    ensureRegistered(redis);
  }

  /** Alias for `capacity`, satisfying the shared RateLimiter interface used by the gateway layer. */
  get limit(): number {
    return this.capacity;
  }

  async allow(key: string): Promise<RateLimitDecision> {
    return this.allowWeighted(key, 1);
  }

  async allowWeighted(key: string, cost: number): Promise<RateLimitDecision> {
    if (cost < 1) {
      throw new RangeError(`GcraLimiter: cost must be at least 1, got ${cost}`);
    }
    if (cost > this.capacity) {
      // A request this expensive could never be admitted even from a fully
      // idle bucket -- failing fast here beats returning a 429 whose
      // Retry-After would mislead a caller into retrying forever.
      throw new RangeError(
        `GcraLimiter: cost (${cost}) exceeds capacity (${this.capacity}); this request could never be admitted`,
      );
    }

    const [allowed, remaining, resetAt] = await this.redis.gcraCheck(
      this.redisKey(key),
      this.capacity,
      this.refillTokens,
      this.refillIntervalMs,
      cost,
    );
    return { allowed: allowed === 1, remaining, resetAt };
  }

  /**
   * Gives back `cost` tokens previously consumed by allowWeighted() for
   * `key` — used when a multi-dimensional check (multiLimitHook.ts) admits
   * this dimension but then rejects the request on a different one.
   *
   * Implemented as a single atomic `INCRBYFLOAT` with a negative amount,
   * not another custom Lua script: the stored value is just a number (the
   * TAT), and subtracting a fixed amount from it commutes correctly with
   * whatever concurrent allow() calls do to it in between -- no
   * read-modify-write race to worry about, because we never read the
   * current value at all. See ADR 0005 for why this is "best-effort
   * compensation," not a full distributed transaction, and why that's an
   * accepted trade-off here.
   */
  async refund(key: string, cost: number): Promise<void> {
    await this.redis.incrbyfloat(this.redisKey(key), -cost * this.emissionIntervalMs);
  }

  private redisKey(key: string): string {
    return `${this.keyPrefix}:${key}`;
  }
}
