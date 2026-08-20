import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Redis, Result } from "ioredis";
import type { RateLimitDecision, RateLimiter } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(path.join(__dirname, "slidingWindow.lua"), "utf8");

export type { RateLimitDecision } from "./types.js";

// Extend ioredis's type with the custom command we register below via
// `defineCommand`. ioredis takes care of EVALSHA-with-EVAL-fallback
// internally, so callers never think about script caching.
declare module "ioredis" {
  interface RedisCommander<Context> {
    slidingWindowCheck(
      key: string,
      limit: string | number,
      windowMs: string | number,
      memberId: string,
    ): Result<[allowed: number, remaining: number, resetAt: number], Context>;
  }
}

// Per-INSTANCE, not a single module-level boolean -- see the identical
// comment in idempotency/idempotencyStore.ts for why (ioredis's
// defineCommand sets the command on the specific instance, not the
// prototype, so a shared flag would leave a second Redis connection in the
// same process silently missing this command).
const registeredClients = new WeakSet<Redis>();

function ensureRegistered(redis: Redis): void {
  if (registeredClients.has(redis)) return;
  redis.defineCommand("slidingWindowCheck", {
    numberOfKeys: 1,
    lua: SCRIPT,
  });
  registeredClients.add(redis);
}

/**
 * Payment-grade sliding-window rate limiter backed by a single atomic Redis
 * Lua script — see slidingWindow.lua for why atomicity and a shared clock
 * matter here.
 */
export class SlidingWindowLimiter implements RateLimiter {
  constructor(
    private readonly redis: Redis,
    public readonly limit: number,
    private readonly windowMs: number,
    private readonly keyPrefix = "ratelimit",
  ) {
    ensureRegistered(redis);
  }

  async allow(key: string): Promise<RateLimitDecision> {
    const [allowed, remaining, resetAt] = await this.redis.slidingWindowCheck(
      `${this.keyPrefix}:${key}`,
      this.limit,
      this.windowMs,
      randomUUID(),
    );
    return { allowed: allowed === 1, remaining, resetAt };
  }
}
