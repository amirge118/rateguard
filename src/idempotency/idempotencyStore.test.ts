import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createTestRedisClient } from "../testUtils/testRedis.js";
import { CircuitBreaker } from "../resilience/circuitBreaker.js";
import {
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyStore,
} from "./idempotencyStore.js";

// These tests are about IdempotencyStore's own correctness, not about
// resilience -- a circuit breaker with a very high failure threshold means
// it is effectively transparent here (individual Redis calls still work
// normally), so it never interferes with these tests. Resilience-specific
// behavior (the breaker actually tripping, fail-closed responses, etc.)
// has its own tests in circuitBreaker.test.ts and app.test.ts.
const circuitBreaker = new CircuitBreaker({ failureThreshold: 1000, cooldownMs: 1 });

// Real Redis on a dedicated test DB (see testUtils/testRedis.ts) — same
// rationale as the rate limiter tests for using real Redis at all: the
// property under test is Redis's atomic script execution, which a mock
// can't stand in for. The dedicated DB matters more here than for the rate
// limiter tests specifically because idempotency records default to a 24h
// TTL, so without isolation they'd linger in the database you actually
// inspect (DB 0) long after the test run that created them finished.
const redis = createTestRedisClient();

function uniqueKey(): string {
  return `test:${randomUUID()}`;
}

// Flushing the test DB happens exactly once per run, in vitest's
// globalSetup (see testUtils/globalSetup.ts) -- not here.

afterAll(async () => {
  await redis.quit();
});

describe("IdempotencyStore", () => {
  it("runs the operation once and returns its result", async () => {
    const store = new IdempotencyStore(redis, circuitBreaker);
    const key = uniqueKey();
    const fn = vi.fn(async () => ({ chargeId: "ch_1", amount: 500 }));

    const result = await store.run(key, "fingerprint-a", fn);

    expect(result).toEqual({ chargeId: "ch_1", amount: 500 });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("replays the cached response on a later retry, without re-running the operation", async () => {
    const store = new IdempotencyStore(redis, circuitBreaker);
    const key = uniqueKey();
    const fn = vi.fn(async () => ({ chargeId: "ch_2" }));

    const first = await store.run(key, "fingerprint-a", fn);
    const retry = await store.run(key, "fingerprint-a", fn);

    expect(retry).toEqual(first);
    expect(fn).toHaveBeenCalledTimes(1); // NOT called again on the retry
  });

  it("rejects a retry with the same key but a different payload as a conflict", async () => {
    const store = new IdempotencyStore(redis, circuitBreaker);
    const key = uniqueKey();
    const fn = vi.fn(async () => ({ chargeId: "ch_3" }));

    await store.run(key, "fingerprint-a", fn);

    await expect(store.run(key, "fingerprint-DIFFERENT", fn)).rejects.toThrow(
      IdempotencyConflictError,
    );
    expect(fn).toHaveBeenCalledTimes(1); // the conflicting call never runs the operation
  });

  it("releases the claim on failure, so a clean retry can run the operation again", async () => {
    const store = new IdempotencyStore(redis, circuitBreaker);
    const key = uniqueKey();
    const fn = vi
      .fn<() => Promise<{ ok: boolean }>>()
      .mockRejectedValueOnce(new Error("downstream timeout"))
      .mockResolvedValueOnce({ ok: true });

    await expect(store.run(key, "fingerprint-a", fn)).rejects.toThrow("downstream timeout");

    // The failed attempt must NOT have left the key permanently claimed.
    const retry = await store.run(key, "fingerprint-a", fn);

    expect(retry).toEqual({ ok: true });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does NOT release the claim if fn() succeeds but complete() fails afterward — no double execution on retry", async () => {
    // This is the bug found and fixed for ADR 0006: if fn() (the real
    // charge) succeeds but the subsequent write that RECORDS that success
    // fails (e.g. Redis becomes unreachable at that exact moment), the
    // claim must NOT be released. Releasing it would let a retry call
    // fn() a second time despite the first call having genuinely
    // succeeded -- a real double charge, not a hypothetical one.
    const store = new IdempotencyStore(redis, circuitBreaker);
    const key = uniqueKey();
    const fn = vi.fn(async () => ({ chargeId: "ch_partial" }));

    const setSpy = vi.spyOn(redis, "set").mockRejectedValueOnce(new Error("redis unreachable"));

    await expect(store.run(key, "fingerprint-a", fn)).rejects.toThrow("redis unreachable");
    expect(fn).toHaveBeenCalledTimes(1); // fn() genuinely ran -- the charge happened

    setSpy.mockRestore();

    // A retry must fail closed (IdempotencyInProgressError), NOT silently
    // re-run fn() -- proving the claim was never released.
    await expect(store.run(key, "fingerprint-a", fn)).rejects.toThrow(IdempotencyInProgressError);
    expect(fn).toHaveBeenCalledTimes(1); // still 1 -- no double execution
  });

  it("never runs the operation more than once under real concurrency", async () => {
    // The actual proof of atomicity: fire a burst of concurrent "retries"
    // of the same logical request at the same instant. Exactly one must
    // win the claim and run `fn`; every other one must fail fast with
    // IdempotencyInProgressError instead of also running `fn`.
    const store = new IdempotencyStore(redis, circuitBreaker);
    const key = uniqueKey();
    let executions = 0;
    const fn = vi.fn(async () => {
      executions += 1;
      // Hold the "in progress" state for a moment so the concurrent
      // callers are guaranteed to observe it rather than a race that
      // happens to resolve before they even start.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { chargeId: "ch_concurrent" };
    });

    const attempts = 20;
    const results = await Promise.allSettled(
      Array.from({ length: attempts }, () => store.run(key, "fingerprint-a", fn)),
    );

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const inProgress = results.filter(
      (r) => r.status === "rejected" && r.reason instanceof IdempotencyInProgressError,
    );

    expect(executions).toBe(1);
    expect(fulfilled).toHaveLength(1);
    expect(inProgress).toHaveLength(attempts - 1);
  });
});
