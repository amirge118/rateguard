import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createTestRedisCellClient } from "../testUtils/testRedisCell.js";
import { RedisCellLimiter } from "./redisCell.js";

// Requires `docker compose --profile tools up -d redis-cell` -- excluded
// from the default `npm run test` run (vitest.config.ts), run explicitly
// with `npm run test:redis-cell`. See ADR 0009.
const redis = createTestRedisCellClient();

function uniqueKey(): string {
  return `test:${randomUUID()}`;
}

afterAll(async () => {
  await redis.quit();
});

// CL.THROTTLE only supports whole-second periods (unlike GcraLimiter's Lua
// script, which works in milliseconds) -- same SAFE_REFILL_INTERVAL_MS
// reasoning as gcra.test.ts (generous headroom against real scheduling
// jitter under parallel test contention), rounded up to a whole second.
const SAFE_REFILL_INTERVAL_MS = 2000;

describe("RedisCellLimiter — mirrors GcraLimiter's test suite to prove equivalent behavior", () => {
  it("admits a full burst up to capacity from an idle bucket", async () => {
    const limiter = new RedisCellLimiter(redis, 3, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    const first = await limiter.allow(key);
    const second = await limiter.allow(key);
    const third = await limiter.allow(key);

    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(third.allowed).toBe(true);
  });

  it("denies the request right after the burst is exhausted", async () => {
    const limiter = new RedisCellLimiter(redis, 3, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    await limiter.allow(key);
    await limiter.allow(key);
    await limiter.allow(key);
    const fourth = await limiter.allow(key);

    expect(fourth.allowed).toBe(false);
    expect(fourth.remaining).toBe(0);
    expect(fourth.resetAt).toBeGreaterThan(Date.now());
  });

  it("reports remaining capacity decreasing across a burst (2, 1, 0)", async () => {
    const limiter = new RedisCellLimiter(redis, 3, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    const first = await limiter.allow(key);
    const second = await limiter.allow(key);
    const third = await limiter.allow(key);

    expect(first.remaining).toBe(2);
    expect(second.remaining).toBe(1);
    expect(third.remaining).toBe(0);
  });

  it("drips back one request at a time instead of resetting all at once", async () => {
    const emissionIntervalMs = 2000; // must be a whole number of seconds
    const limiter = new RedisCellLimiter(redis, 2, 1, emissionIntervalMs);
    const key = uniqueKey();

    await limiter.allow(key);
    await limiter.allow(key);
    const blocked = await limiter.allow(key);
    expect(blocked.allowed).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, emissionIntervalMs + 700));

    const afterOneRefill = await limiter.allow(key);
    expect(afterOneRefill.allowed).toBe(true);

    const immediatelyAfter = await limiter.allow(key);
    expect(immediatelyAfter.allowed).toBe(false);
  });

  it("never admits more than `capacity` requests under real concurrency", async () => {
    // The same atomicity proof as gcra.test.ts's -- CL.THROTTLE is a
    // native module command, evaluated atomically by Redis's single
    // command-processing thread, same as our Lua script.
    const capacity = 10;
    const burst = 50;
    const limiter = new RedisCellLimiter(redis, capacity, 1, 5000);
    const key = uniqueKey();

    const decisions = await Promise.all(Array.from({ length: burst }, () => limiter.allow(key)));

    const admitted = decisions.filter((d) => d.allowed).length;
    expect(admitted).toBe(capacity);
  });

  it("rejects a non-positive capacity at construction time", () => {
    expect(() => new RedisCellLimiter(redis, 0, 1, 1000)).toThrow(RangeError);
  });

  it("rejects a refillIntervalMs that isn't a whole number of seconds", () => {
    // The one constructor-time constraint GcraLimiter doesn't have --
    // CL.THROTTLE has no sub-second resolution.
    expect(() => new RedisCellLimiter(redis, 5, 1, 1500)).toThrow(RangeError);
  });

  it("admits a weighted request consuming multiple tokens at once", async () => {
    const limiter = new RedisCellLimiter(redis, 5, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    const decision = await limiter.allowWeighted(key, 3);

    expect(decision.allowed).toBe(true);
    expect(decision.remaining).toBe(2);
  });

  it("rejects a cost that could never be admitted", async () => {
    const limiter = new RedisCellLimiter(redis, 5, 1, SAFE_REFILL_INTERVAL_MS);
    await expect(limiter.allowWeighted(uniqueKey(), 6)).rejects.toThrow(RangeError);
  });

  it("does NOT support refund() -- a real capability gap versus GcraLimiter (ADR 0009)", async () => {
    const limiter = new RedisCellLimiter(redis, 5, 1, SAFE_REFILL_INTERVAL_MS);
    await expect(limiter.refund(uniqueKey(), 1)).rejects.toThrow(/is not supported/);
  });
});
