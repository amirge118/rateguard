import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Counter, Gauge } from "prom-client";
import { createTestRedisClient } from "../testUtils/testRedis.js";
import { buildApp } from "../gateway/app.js";
import { circuitBreakerState, circuitBreakerTrips, idempotencyOutcomes, rateLimitDecisions } from "./metrics.js";
import { CircuitBreaker } from "../resilience/circuitBreaker.js";

const redis = createTestRedisClient();

// The registry is a module-level singleton shared by every test in this
// process (deliberately -- app.ts, tests, and a real server should all
// observe the SAME counters). That means values ACCUMULATE across test
// cases within this file, so assertions here check the DELTA a specific
// action caused, not an absolute value -- an absolute assertion would be
// order-dependent on whatever ran before it in the same file.
async function counterValue(counter: Counter<string>, labels: Record<string, string>): Promise<number> {
  const data = await counter.get();
  const match = data.values.find((v) => sameLabels(v.labels, labels));
  return match?.value ?? 0;
}

async function gaugeValue(gauge: Gauge<string>, labels: Record<string, string>): Promise<number> {
  const data = await gauge.get();
  const match = data.values.find((v) => sameLabels(v.labels, labels));
  return match?.value ?? 0;
}

function sameLabels(
  actual: Partial<Record<string, string | number>>,
  expected: Record<string, string>,
): boolean {
  return Object.entries(expected).every(([k, v]) => String(actual[k]) === v);
}

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("GET /metrics", () => {
  it("exposes Prometheus text format, including this project's own metric names", async () => {
    app = buildApp(redis);
    const response = await app.inject({ method: "GET", url: "/metrics" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.body).toContain("rateguard_ratelimit_decisions_total");
    expect(response.body).toContain("rateguard_idempotency_outcomes_total");
    expect(response.body).toContain("rateguard_circuit_breaker_state");
    expect(response.body).toContain("rateguard_http_request_duration_seconds");
    // Default Node.js process metrics (collectDefaultMetrics) are on by
    // default -- a real deployment shouldn't have to remember to enable them.
    expect(response.body).toContain("process_cpu_user_seconds_total");
  });
});

describe("rate limit decision counters", () => {
  it("increments the 'allowed' counter for /login on a successful request", async () => {
    app = buildApp(redis);
    const before = await counterValue(rateLimitDecisions, {
      route: "/login",
      dimension: "primary",
      outcome: "allowed",
    });

    await app.inject({ method: "POST", url: "/login", remoteAddress: "198.51.100.1" });

    const after = await counterValue(rateLimitDecisions, {
      route: "/login",
      dimension: "primary",
      outcome: "allowed",
    });
    expect(after - before).toBe(1);
  });

  it("increments the 'blocked' counter once the /login limit is exceeded", async () => {
    app = buildApp(redis);
    const ip = "198.51.100.2";
    for (let i = 0; i < 5; i++) {
      await app.inject({ method: "POST", url: "/login", remoteAddress: ip });
    }
    const before = await counterValue(rateLimitDecisions, {
      route: "/login",
      dimension: "primary",
      outcome: "blocked",
    });

    await app.inject({ method: "POST", url: "/login", remoteAddress: ip }); // 6th: blocked

    const after = await counterValue(rateLimitDecisions, {
      route: "/login",
      dimension: "primary",
      outcome: "blocked",
    });
    expect(after - before).toBe(1);
  });
});

describe("idempotency outcome counters", () => {
  it("counts 'new' for a fresh execution and 'completed' for a replayed retry", async () => {
    app = buildApp(redis);
    const idempotencyKey = randomUUID();
    const body = { customerId: "cus_metrics", amount: 100 };
    const request = {
      method: "POST" as const,
      url: "/charges",
      headers: {
        "content-type": "application/json",
        "x-api-key": `metrics-test-${randomUUID()}`,
        "idempotency-key": idempotencyKey,
      },
      payload: body,
    };

    const beforeNew = await counterValue(idempotencyOutcomes, { outcome: "new" });
    const beforeCompleted = await counterValue(idempotencyOutcomes, { outcome: "completed" });

    await app.inject(request); // fresh execution -> "new"
    await app.inject(request); // replay -> "completed"

    expect((await counterValue(idempotencyOutcomes, { outcome: "new" })) - beforeNew).toBe(1);
    expect((await counterValue(idempotencyOutcomes, { outcome: "completed" })) - beforeCompleted).toBe(1);
  });
});

describe("circuit breaker gauge + trip counter", () => {
  it("tracks state transitions via onStateChange, independent of any Fastify app", async () => {
    // Unit-level, not through the gateway: proves the wiring pattern
    // itself (a breaker's onStateChange updating these metrics) without
    // needing Redis to actually fail.
    const name = `test-${randomUUID()}`;
    const breaker = new CircuitBreaker({
      failureThreshold: 1,
      cooldownMs: 10,
      onStateChange: (state) => {
        circuitBreakerState.set({ name }, { closed: 0, half_open: 1, open: 2 }[state]);
        if (state === "open") circuitBreakerTrips.inc({ name });
      },
    });

    expect(await gaugeValue(circuitBreakerState, { name })).toBe(0); // never set yet -> default absent -> 0 via helper fallback

    await expect(breaker.execute(() => Promise.reject(new Error("boom")))).rejects.toThrow();

    expect(await gaugeValue(circuitBreakerState, { name })).toBe(2); // open
    expect(await counterValue(circuitBreakerTrips, { name })).toBe(1);
  });
});
