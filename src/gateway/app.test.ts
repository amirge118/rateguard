import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createTestRedisClient } from "../testUtils/testRedis.js";
import { GcraLimiter } from "../limiters/gcra.js";
import { buildApp } from "./app.js";
import type { ChargeProcessor } from "./routes/charges.js";

const redis = createTestRedisClient();

function uniqueIp(): string {
  // Fake but well-formed-looking IPv4 addresses, unique per call, so
  // per-IP rate-limit state never leaks between test cases.
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;
}

function uniqueApiKey(): string {
  return `test-key-${randomUUID()}`;
}

/**
 * A fresh, isolated pair of GCRA limiters for /charges. This matters more
 * here than it did for /login: the "global" dimension is keyed by a FIXED
 * constant ("all"), not per-test data like an IP or API key, so reusing the
 * production defaults across test cases would let every /charges test
 * silently share and drain the same global bucket -- exactly the kind of
 * cross-test key collision this project already hit once (see the
 * gateway.test.ts globalSetup / demo.ts prefix history). A unique prefix
 * per test gives each one its own global bucket too.
 */
// Generous emission interval (same SAFE_REFILL_INTERVAL_MS reasoning as
// gcra.test.ts), NOT the tight 100ms this originally used: these tests
// assert on burst-admission COUNTS, not on real refill timing, so a large
// interval only helps -- it was tight enough here that adding a later test
// FILE (resilience.test.ts) increased parallel contention just enough to
// flip this test's boundary, which is exactly the class of flakiness
// SAFE_REFILL_INTERVAL_MS exists to rule out.
function freshChargesLimiters(apiKeyCapacity = 20, globalCapacity = 100) {
  return {
    chargesApiKeyLimiter: new GcraLimiter(
      redis,
      apiKeyCapacity,
      1,
      2000,
      `gateway-test:charges:key:${randomUUID()}`,
    ),
    chargesGlobalLimiter: new GcraLimiter(
      redis,
      globalCapacity,
      1,
      2000,
      `gateway-test:charges:global:${randomUUID()}`,
    ),
  };
}

let app: FastifyInstance | undefined;

// Flushing the test DB happens exactly once per run, in vitest's
// globalSetup (see testUtils/globalSetup.ts) -- not here.
afterEach(async () => {
  await app?.close();
  app = undefined;
});

afterAll(async () => {
  await redis.quit();
});

describe("GET /health", () => {
  it("responds without needing any rate-limit key", async () => {
    app = buildApp(redis);
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });
});

describe("POST /login — hard cap via SlidingWindowLimiter", () => {
  it("allows up to the limit per IP, then 429s with the standard headers", async () => {
    app = buildApp(redis);
    const ip = uniqueIp();

    for (let i = 0; i < 5; i++) {
      const response = await app.inject({ method: "POST", url: "/login", remoteAddress: ip });
      expect(response.statusCode).toBe(401); // "wrong credentials", but NOT rate-limited
      expect(response.headers["x-ratelimit-limit"]).toBe("5");
    }

    const sixth = await app.inject({ method: "POST", url: "/login", remoteAddress: ip });

    expect(sixth.statusCode).toBe(429);
    expect(sixth.json()).toMatchObject({ error: "rate_limited" });
    expect(Number(sixth.headers["retry-after"])).toBeGreaterThan(0);
    expect(sixth.headers["x-ratelimit-remaining"]).toBe("0");
  });

  it("tracks separate IPs independently", async () => {
    app = buildApp(redis);
    const ipA = uniqueIp();
    const ipB = uniqueIp();

    for (let i = 0; i < 5; i++) {
      await app.inject({ method: "POST", url: "/login", remoteAddress: ipA });
    }
    const blockedA = await app.inject({ method: "POST", url: "/login", remoteAddress: ipA });
    const stillOkB = await app.inject({ method: "POST", url: "/login", remoteAddress: ipB });

    expect(blockedA.statusCode).toBe(429);
    expect(stillOkB.statusCode).toBe(401); // untouched by ipA's traffic
  });
});

describe("POST /charges — multi-dimensional, weighted GCRA + idempotency", () => {
  function chargeRequest(
    apiKey: string,
    idempotencyKey: string | undefined,
    body: Record<string, unknown>,
  ) {
    return {
      method: "POST" as const,
      url: "/charges",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      payload: body,
    };
  }

  it("rejects a request with no Idempotency-Key", async () => {
    app = buildApp(redis, freshChargesLimiters());
    const response = await app.inject(
      chargeRequest(uniqueApiKey(), undefined, { customerId: "cus_1", amount: 500 }),
    );

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "idempotency_key_required" });
  });

  it("rejects an invalid body before even checking idempotency", async () => {
    app = buildApp(redis, freshChargesLimiters());
    const response = await app.inject(
      chargeRequest(uniqueApiKey(), randomUUID(), { customerId: "cus_1" }), // missing amount
    );

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "invalid_request" });
  });

  it("processes a valid charge and returns 201", async () => {
    app = buildApp(redis, freshChargesLimiters());
    const response = await app.inject(
      chargeRequest(uniqueApiKey(), randomUUID(), { customerId: "cus_1", amount: 500 }),
    );

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ customerId: "cus_1", amount: 500 });
  });

  it("replays the cached response on retry instead of charging twice", async () => {
    const chargeProcessor: ChargeProcessor = vi.fn(async (body) => ({
      chargeId: "ch_test",
      customerId: body.customerId,
      amount: body.amount,
    }));
    app = buildApp(redis, { ...freshChargesLimiters(), chargeProcessor });

    const idempotencyKey = randomUUID();
    const apiKey = uniqueApiKey();
    const body = { customerId: "cus_2", amount: 750 };

    const first = await app.inject(chargeRequest(apiKey, idempotencyKey, body));
    const retry = await app.inject(chargeRequest(apiKey, idempotencyKey, body));

    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json()); // identical, cached response
    expect(chargeProcessor).toHaveBeenCalledTimes(1); // NOT charged again
  });

  it("rejects reusing the same Idempotency-Key with a different body", async () => {
    app = buildApp(redis, freshChargesLimiters());
    const idempotencyKey = randomUUID();
    const apiKey = uniqueApiKey();

    const first = await app.inject(
      chargeRequest(apiKey, idempotencyKey, { customerId: "cus_3", amount: 100 }),
    );
    const conflicting = await app.inject(
      chargeRequest(apiKey, idempotencyKey, { customerId: "cus_3", amount: 999 }),
    );

    expect(first.statusCode).toBe(201);
    expect(conflicting.statusCode).toBe(422);
    expect(conflicting.json()).toMatchObject({ error: "idempotency_key_conflict" });
  });

  it("429s once the per-API-key GCRA capacity is exhausted", async () => {
    // A dedicated small-capacity, large-interval limiter for this specific
    // test: a large refill interval keeps this immune to the timing
    // flakiness documented in gcra.test.ts (SAFE_REFILL_INTERVAL_MS) --
    // sequential in-process `.inject()` calls are fast, but this removes
    // any dependence on exactly how fast. Global capacity is generous so
    // it's never the bottleneck in THIS test.
    app = buildApp(redis, freshChargesLimiters(3, 1000));
    const apiKey = uniqueApiKey();

    for (let i = 0; i < 3; i++) {
      const response = await app.inject(
        chargeRequest(apiKey, randomUUID(), { customerId: "cus_4", amount: 10 }), // cost 1
      );
      expect(response.statusCode).toBe(201);
    }

    const fourth = await app.inject(
      chargeRequest(apiKey, randomUUID(), { customerId: "cus_4", amount: 10 }),
    );

    expect(fourth.statusCode).toBe(429);
    expect(fourth.json()).toMatchObject({ dimension: "per-api-key" });
    expect(fourth.headers["x-ratelimit-limit"]).toBe("3");
  });

  it("429s on the GLOBAL dimension even when the caller's own per-API-key bucket has room, and refunds what per-API-key already consumed", async () => {
    // Per-key capacity is deliberately tiny (1) so the refund's effect is
    // directly observable through the API's actual behavior, rather than
    // by inspecting Redis internals or comparing timestamps against
    // Date.now() -- wall-clock comparisons here would be fighting real,
    // variable elapsed time across several sequential Redis round trips,
    // not testing correctness.
    const apiKeyPrefix = `gateway-test:charges:key:${randomUUID()}`;
    const apiKeyLimiter = new GcraLimiter(redis, 1, 1, 2000, apiKeyPrefix);
    const exhaustedGlobalPrefix = `gateway-test:charges:global:${randomUUID()}`;
    const exhaustedGlobalLimiter = new GcraLimiter(redis, 1, 1, 2000, exhaustedGlobalPrefix);
    app = buildApp(redis, {
      chargesApiKeyLimiter: apiKeyLimiter,
      chargesGlobalLimiter: exhaustedGlobalLimiter,
    });

    // Exhaust the tiny (capacity=1) global bucket with a DIFFERENT API key.
    const setup = await app.inject(
      chargeRequest(uniqueApiKey(), randomUUID(), { customerId: "cus_g", amount: 10 }),
    );
    expect(setup.statusCode).toBe(201);

    // freshApiKey's own per-key bucket is still fully idle (capacity=1,
    // untouched), but the global bucket it shares with everyone else is
    // already spent.
    const freshApiKey = uniqueApiKey();
    const blocked = await app.inject(
      chargeRequest(freshApiKey, randomUUID(), { customerId: "cus_g", amount: 10 }),
    );

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ dimension: "global" });

    // Rebuild the app reusing the SAME per-API-key limiter (same Redis
    // key), but with a fresh, generously-sized global limiter so global is
    // no longer the bottleneck. If the earlier per-key admission was
    // properly refunded, freshApiKey's one-and-only slot should STILL be
    // available -- proving the "successful" per-key check that preceded
    // the 429 was fully undone, not just hidden behind the error.
    await app.close();
    app = buildApp(redis, {
      chargesApiKeyLimiter: apiKeyLimiter,
      chargesGlobalLimiter: new GcraLimiter(
        redis,
        100,
        50,
        1000,
        `gateway-test:charges:global:${randomUUID()}`,
      ),
    });

    const afterRefund = await app.inject(
      chargeRequest(freshApiKey, randomUUID(), { customerId: "cus_g", amount: 10 }),
    );
    expect(afterRefund.statusCode).toBe(201);
  });

  it("charges a bigger amount proportionally more of the per-API-key budget (weighted cost)", async () => {
    app = buildApp(redis, freshChargesLimiters(20, 1000)); // generous global, never the bottleneck here
    const apiKey = uniqueApiKey();

    const small = await app.inject(
      chargeRequest(apiKey, randomUUID(), { customerId: "cus_w", amount: 50 }), // cost = 1
    );
    const big = await app.inject(
      chargeRequest(apiKey, randomUUID(), { customerId: "cus_w", amount: 1000 }), // cost = 10
    );

    expect(small.statusCode).toBe(201);
    expect(big.statusCode).toBe(201);
    expect(Number(small.headers["x-ratelimit-remaining"])).toBe(19); // 20 - 1
    expect(Number(big.headers["x-ratelimit-remaining"])).toBe(9); // 19 - 10
  });

  it("rejects a charge whose cost exceeds capacity with 400, not a misleading 429", async () => {
    app = buildApp(redis, freshChargesLimiters(20, 1000));
    const response = await app.inject(
      chargeRequest(uniqueApiKey(), randomUUID(), { customerId: "cus_huge", amount: 5000 }), // cost = 50 > capacity 20
    );

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "cost_exceeds_capacity" });
  });
});
