import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createTestRedisClient } from "../testUtils/testRedis.js";
import { CircuitBreaker } from "../resilience/circuitBreaker.js";
import type { RateLimitDecision, WeightedRateLimiter } from "../limiters/types.js";
import { buildApp } from "./app.js";

const redis = createTestRedisClient();

/**
 * A limiter whose every call fails, standing in for "Redis is unreachable"
 * from the calling hook's point of view. This proves the gateway's
 * fail-open/fail-closed WIRING and response contract deterministically and
 * fast, without needing to actually take Redis down (that's covered
 * separately by resilienceDemo.ts against the real container, and by
 * circuitBreaker.test.ts for the breaker's own state machine in isolation).
 */
class BrokenLimiter implements WeightedRateLimiter {
  readonly limit = 999;
  async allow(): Promise<RateLimitDecision> {
    throw new Error("simulated Redis outage");
  }
  async allowWeighted(): Promise<RateLimitDecision> {
    throw new Error("simulated Redis outage");
  }
  async refund(): Promise<void> {
    throw new Error("simulated Redis outage");
  }
}

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("Resilience — /login fails OPEN", () => {
  it("lets the request through, flagged as degraded, when the limiter is unreachable", async () => {
    app = buildApp(redis, { loginLimiter: new BrokenLimiter() });

    const response = await app.inject({ method: "POST", url: "/login" });

    // The route's own logic still runs (401 "invalid credentials") --
    // fail-open means the GATE was bypassed, not that the whole request
    // was treated as automatically successful.
    expect(response.statusCode).toBe(401);
    expect(response.headers["x-rateguard-degraded"]).toBe("rate-limit-unavailable");
    expect(response.statusCode).not.toBe(503);
  });
});

describe("Resilience — /charges fails CLOSED", () => {
  function chargeRequest(apiKey: string) {
    return {
      method: "POST" as const,
      url: "/charges",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "idempotency-key": randomUUID(),
      },
      payload: { customerId: "cus_1", amount: 500 },
    };
  }

  it("refuses the request with 503 when the per-API-key limiter is unreachable", async () => {
    app = buildApp(redis, { chargesApiKeyLimiter: new BrokenLimiter() });

    const response = await app.inject(chargeRequest(`test-key-${randomUUID()}`));

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: "rate_limit_unavailable",
      dimension: "per-api-key",
    });
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("refuses the request with 503 when the GLOBAL limiter is unreachable, even though per-API-key is fine", async () => {
    app = buildApp(redis, { chargesGlobalLimiter: new BrokenLimiter() });

    const response = await app.inject(chargeRequest(`test-key-${randomUUID()}`));

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: "rate_limit_unavailable",
      dimension: "global",
    });
  });

  it("never charges the customer when the rate limit itself couldn't be verified", async () => {
    const chargeProcessor = vi.fn(async (body: { customerId: string; amount: number }) => ({
      chargeId: "ch_should_never_happen",
      ...body,
    }));
    app = buildApp(redis, { chargesApiKeyLimiter: new BrokenLimiter(), chargeProcessor });

    await app.inject(chargeRequest(`test-key-${randomUUID()}`));

    expect(chargeProcessor).not.toHaveBeenCalled();
  });
});

describe("Resilience — idempotency always fails CLOSED (no fail-open option)", () => {
  it("refuses the request with 503 and never runs the charge when the idempotency store is unreachable", async () => {
    // A circuit breaker that's already open before the request even
    // arrives -- the simplest deterministic way to force IdempotencyStore's
    // own Redis calls to fail without needing a broken Redis client.
    const openBreaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 });
    await expect(openBreaker.execute(() => Promise.reject(new Error("boom")))).rejects.toThrow();
    expect(openBreaker.getState()).toBe("open");

    const chargeProcessor = vi.fn(async (body: { customerId: string; amount: number }) => ({
      chargeId: "ch_should_never_happen",
      ...body,
    }));
    app = buildApp(redis, { circuitBreaker: openBreaker, chargeProcessor });

    const response = await app.inject({
      method: "POST",
      url: "/charges",
      headers: {
        "content-type": "application/json",
        "x-api-key": `test-key-${randomUUID()}`,
        "idempotency-key": randomUUID(),
      },
      payload: { customerId: "cus_1", amount: 500 },
    });

    // The SAME shared breaker also gates the rate limiters (ADR 0006), so
    // this could in principle be denied there first -- either way, nothing
    // gets past an open circuit, and the charge must never run.
    expect(response.statusCode).toBe(503);
    expect(chargeProcessor).not.toHaveBeenCalled();
  });
});
