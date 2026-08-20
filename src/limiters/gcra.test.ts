import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createTestRedisClient } from "../testUtils/testRedis.js";
import { GcraLimiter } from "./gcra.js";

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

// GCRA's admit/deny decision depends on real wall-clock gaps between
// sequential Redis round trips, not just call order (unlike, say, the
// idempotency claim, which is a pure atomic decision independent of
// timing). Several of these tests fire multiple *sequential* `allow()`
// calls and assert on ADMIT/DENY boundaries without any explicit wait —
// that assumes those round trips complete well within one
// `emission_interval`. Running the full suite in parallel with other test
// files puts real contention on the same Redis instance and Node event
// loop, and a couple hundred milliseconds of scheduling delay is enough to
// flip a tight boundary (a request meant to be denied ends up genuinely
// eligible again because a token legitimately refilled by the time it
// landed). A refill interval measured in seconds, rather than tens of
// milliseconds, gives this generous headroom without materially slowing
// the suite down.
const SAFE_REFILL_INTERVAL_MS = 2000;

describe("GcraLimiter", () => {
  it("admits a full burst up to capacity from an idle bucket", async () => {
    const limiter = new GcraLimiter(redis, 3, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    const first = await limiter.allow(key);
    const second = await limiter.allow(key);
    const third = await limiter.allow(key);

    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(third.allowed).toBe(true);
  });

  it("denies the request right after the burst is exhausted", async () => {
    const limiter = new GcraLimiter(redis, 3, 1, SAFE_REFILL_INTERVAL_MS);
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
    const limiter = new GcraLimiter(redis, 3, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    const first = await limiter.allow(key);
    const second = await limiter.allow(key);
    const third = await limiter.allow(key);

    expect(first.remaining).toBe(2);
    expect(second.remaining).toBe(1);
    expect(third.remaining).toBe(0);
  });

  it("drips back one request at a time instead of resetting all at once", async () => {
    // This is the actual behavioral difference from SlidingWindowLimiter:
    // there is no "whole window" that has to elapse before capacity comes
    // back -- one unit becomes available every `emission_interval`
    // (refillIntervalMs / refillTokens) on its own schedule. Capacity=2 here
    // (instead of the default single-request case) so there's a "consume
    // the burst, get blocked, refill one, get blocked again" sequence to
    // observe, with a comfortably large emission_interval and wait margin
    // for the same real-contention reasons noted above.
    const emissionIntervalMs = 1500;
    const limiter = new GcraLimiter(redis, 2, 1, emissionIntervalMs);
    const key = uniqueKey();

    await limiter.allow(key); // consumes the burst
    await limiter.allow(key); // consumes the burst
    const blocked = await limiter.allow(key);
    expect(blocked.allowed).toBe(false);

    // Wait for one token's worth of refill, with a generous margin over
    // the interval itself -- not a whole window (which for a
    // sliding-window-log limiter would still be blocked at this point).
    await new Promise((resolve) => setTimeout(resolve, emissionIntervalMs + 700));

    const afterOneRefill = await limiter.allow(key);
    expect(afterOneRefill.allowed).toBe(true);

    // Immediately after consuming that single trickled-in token, the next
    // request is denied again -- the bucket didn't fully reset, exactly one
    // slot opened up.
    const immediatelyAfter = await limiter.allow(key);
    expect(immediatelyAfter.allowed).toBe(false);
  });

  it("never admits more than `capacity` requests under real concurrency", async () => {
    // The atomicity proof, same shape as ADR 0001's and ADR 0002's
    // concurrency tests: fire a burst of concurrent requests at the same
    // key and confirm admissions never exceed capacity, even though every
    // one of them reads and writes the same single `tat` value.
    const capacity = 10;
    const burst = 50;
    const limiter = new GcraLimiter(redis, capacity, 1, 5000);
    const key = uniqueKey();

    const decisions = await Promise.all(
      Array.from({ length: burst }, () => limiter.allow(key)),
    );

    const admitted = decisions.filter((d) => d.allowed).length;
    expect(admitted).toBe(capacity);
  });

  it("rejects a non-positive capacity at construction time", () => {
    expect(() => new GcraLimiter(redis, 0, 1, 100)).toThrow(RangeError);
  });
});

describe("GcraLimiter — weighted cost (ADR 0005)", () => {
  it("admits a single request that consumes several tokens at once", async () => {
    // capacity=5: a cost-3 request from an idle bucket should succeed and
    // leave exactly 2 cost-1 units of room, per the effective_tolerance
    // derivation in gcra.lua.
    const limiter = new GcraLimiter(redis, 5, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    const decision = await limiter.allowWeighted(key, 3);

    expect(decision.allowed).toBe(true);
    expect(decision.remaining).toBe(2);
  });

  it("leaves exactly the remaining budget after a weighted admission", async () => {
    const limiter = new GcraLimiter(redis, 5, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    await limiter.allowWeighted(key, 3); // consumes 3 of 5

    const second = await limiter.allow(key); // cost 1 -> consumes 1 more (4 of 5)
    const third = await limiter.allow(key); // cost 1 -> consumes the last one (5 of 5)
    const fourth = await limiter.allow(key); // nothing left

    expect(second.allowed).toBe(true);
    expect(third.allowed).toBe(true);
    expect(fourth.allowed).toBe(false);
  });

  it("rejects a cost that could never be admitted, instead of a misleading 429", async () => {
    const limiter = new GcraLimiter(redis, 5, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    await expect(limiter.allowWeighted(key, 6)).rejects.toThrow(RangeError);
  });

  it("rejects a non-positive cost", async () => {
    const limiter = new GcraLimiter(redis, 5, 1, SAFE_REFILL_INTERVAL_MS);
    await expect(limiter.allowWeighted(uniqueKey(), 0)).rejects.toThrow(RangeError);
  });

  it("refund() gives back exactly what allowWeighted() consumed", async () => {
    const limiter = new GcraLimiter(redis, 5, 1, SAFE_REFILL_INTERVAL_MS);
    const key = uniqueKey();

    const consumed = await limiter.allowWeighted(key, 5); // exhausts the whole bucket
    expect(consumed.allowed).toBe(true);

    const blocked = await limiter.allow(key);
    expect(blocked.allowed).toBe(false);

    await limiter.refund(key, 5);

    // As if the first request never happened: a fresh cost-5 request
    // succeeds again immediately.
    const afterRefund = await limiter.allowWeighted(key, 5);
    expect(afterRefund.allowed).toBe(true);
  });

  it("never admits more total cost than `capacity` under concurrency", async () => {
    // Same atomicity proof as the plain concurrency test, but with every
    // request costing more than 1 -- proving the atomic Lua script holds
    // up for weighted consumption, not just the cost=1 case.
    const capacity = 20;
    const cost = 4;
    const burst = 20; // way more attempts than the 5 that can actually fit
    const limiter = new GcraLimiter(redis, capacity, 1, 5000);
    const key = uniqueKey();

    const decisions = await Promise.all(
      Array.from({ length: burst }, () => limiter.allowWeighted(key, cost)),
    );

    const admitted = decisions.filter((d) => d.allowed).length;
    expect(admitted).toBe(capacity / cost); // exactly 5
  });
});
