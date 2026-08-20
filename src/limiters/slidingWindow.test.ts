import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createTestRedisClient } from "../testUtils/testRedis.js";
import { SlidingWindowLimiter } from "./slidingWindow.js";

// These tests run against a real Redis (docker-compose up -d redis), on a
// dedicated test DB (see testUtils/testRedis.ts) so leftover keys never
// pollute the DB the demo scripts / RedisInsight actually show you.
// We deliberately don't mock Redis: the whole point of this limiter is
// that Redis's atomic Lua execution is what makes it correct, and that's
// not something a mock can meaningfully stand in for.
const redis = createTestRedisClient();

function uniqueKey(): string {
  return `test:${randomUUID()}`;
}

// Flushing the test DB happens exactly once per run, in vitest's
// globalSetup (see testUtils/globalSetup.ts) -- not here. Per-test
// isolation comes from uniqueKey() above.
afterAll(async () => {
  await redis.quit();
});

describe("SlidingWindowLimiter", () => {
  it("allows requests under the limit", async () => {
    const limiter = new SlidingWindowLimiter(redis, 3, 1000);
    const key = uniqueKey();

    for (let i = 0; i < 3; i++) {
      const decision = await limiter.allow(key);
      expect(decision.allowed).toBe(true);
    }
  });

  it("blocks requests once the limit is exceeded", async () => {
    const limiter = new SlidingWindowLimiter(redis, 2, 1000);
    const key = uniqueKey();

    await limiter.allow(key);
    await limiter.allow(key);
    const third = await limiter.allow(key);

    expect(third.allowed).toBe(false);
    expect(third.remaining).toBe(0);
    expect(third.resetAt).toBeGreaterThan(Date.now());
  });

  it("reports decreasing `remaining` as the bucket fills up", async () => {
    const limiter = new SlidingWindowLimiter(redis, 5, 1000);
    const key = uniqueKey();

    const first = await limiter.allow(key);
    const second = await limiter.allow(key);

    expect(first.remaining).toBe(4);
    expect(second.remaining).toBe(3);
  });

  it("lets the window slide instead of resetting all at once", async () => {
    const limiter = new SlidingWindowLimiter(redis, 1, 300);
    const key = uniqueKey();

    const first = await limiter.allow(key);
    expect(first.allowed).toBe(true);

    const blocked = await limiter.allow(key);
    expect(blocked.allowed).toBe(false);

    // Wait past the window so the single old entry ages out.
    await new Promise((resolve) => setTimeout(resolve, 350));

    const afterSlide = await limiter.allow(key);
    expect(afterSlide.allowed).toBe(true);
  });

  it("never admits more than `limit` requests under real concurrency", async () => {
    // This is the actual proof that the Lua script's atomicity works: fire
    // a burst of concurrent requests at the same key and confirm the count
    // of admitted requests never exceeds the limit -- a naive
    // read-then-write (non-atomic) implementation would let this burst
    // slip past the limit under exactly this kind of concurrent load.
    const limit = 10;
    const burst = 50;
    const limiter = new SlidingWindowLimiter(redis, limit, 5000);
    const key = uniqueKey();

    const decisions = await Promise.all(
      Array.from({ length: burst }, () => limiter.allow(key)),
    );

    const admitted = decisions.filter((d) => d.allowed).length;
    expect(admitted).toBe(limit);
  });
});
