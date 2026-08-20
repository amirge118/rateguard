import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { GcraLimiter } from "../limiters/gcra.js";
import { SlidingWindowLimiter } from "../limiters/slidingWindow.js";
import type { RateLimiter, WeightedRateLimiter } from "../limiters/types.js";
import { IdempotencyStore } from "../idempotency/idempotencyStore.js";
import { CircuitBreaker, type CircuitState } from "../resilience/circuitBreaker.js";
import { logger } from "../observability/logger.js";
import {
  circuitBreakerState,
  circuitBreakerTrips,
  httpRequestDuration,
  idempotencyOutcomes,
  registry,
} from "../observability/metrics.js";
import { createRateLimitHook } from "./rateLimitHook.js";
import { createMultiLimitHook } from "./multiLimitHook.js";
import {
  registerChargesRoute,
  type ChargeProcessor,
  type ChargeRequestBody,
} from "./routes/charges.js";
import { registerLoginRoute } from "./routes/login.js";

export interface BuildAppOptions {
  /** Overrides for tests — production defaults are used when omitted. */
  loginLimiter?: RateLimiter;
  chargesApiKeyLimiter?: WeightedRateLimiter;
  chargesGlobalLimiter?: WeightedRateLimiter;
  chargeProcessor?: ChargeProcessor;
  /** Shared across every Redis-touching gateway operation — see ADR 0006 for why ONE shared breaker, not one per route. */
  circuitBreaker?: CircuitBreaker;
}

// 0=closed, 1=half_open, 2=open -- matches the gauge's documented scale
// (observability/metrics.ts). An ascending "how bad is it" scale, not
// alphabetical, so a dashboard's y-axis reads as a severity ramp.
const STATE_TO_GAUGE_VALUE: Record<CircuitState, number> = { closed: 0, half_open: 1, open: 2 };

// $100 of charge volume = 1 rate-limit token, minimum 1 -- a bigger charge
// consumes proportionally more budget than a small one (ADR 0005). If the
// body hasn't been validated yet (that happens inside the handler, after
// this preHandler hook), missing/invalid amounts fall back to the minimum
// cost rather than crashing the hook.
function costForCharge(request: FastifyRequest): number {
  const body = request.body as Partial<ChargeRequestBody> | undefined;
  const amount = typeof body?.amount === "number" ? body.amount : 0;
  return Math.max(1, Math.ceil(amount / 100));
}

/**
 * Builds (but does not start listening on) the gateway app. Returning an
 * unstarted instance is deliberate: Fastify's `.inject()` drives full
 * request/response cycles through all hooks and handlers in-process,
 * without binding a real port — see app.test.ts. server.ts is the thin
 * entrypoint that actually calls `.listen()`.
 */
export function buildApp(redis: Redis, options: BuildAppOptions = {}): FastifyInstance {
  // Fastify's OWN pino instance, not our shared `logger` (observability/logger.ts)
  // passed in directly: Fastify's TypeScript types couple its generics to
  // the exact logger type it's given, and a hand-constructed pino instance
  // doesn't structurally match what Fastify's own route-typing expects
  // (a pino/Fastify version-typing mismatch, not a real behavioral
  // difference). Both still emit the same structured JSON pino format, so
  // request logs and infrastructure logs (createRedisClient's error
  // handler) land in the same SHAPE of output even though they're two
  // separate instances, not one literally-shared object.
  const fastify = Fastify({
    // Vitest sets process.env.VITEST automatically -- silence Fastify's
    // per-request logging there (app.test.ts and resilience.test.ts build
    // dozens of app instances) without silencing it for the real server.
    logger: { level: process.env.VITEST ? "silent" : (process.env.LOG_LEVEL ?? "info") },
  });

  // ONE circuit breaker, shared by every hook/store below. All of them
  // depend on the SAME Redis connection, so a real outage should trip ONE
  // shared breaker for everyone at once -- not have each route's own
  // breaker independently rediscover the same outage on its own schedule.
  // See ADR 0006. onStateChange (ADR 0007) is where this generic,
  // metrics-agnostic class gets connected to Prometheus and structured
  // logs -- the breaker itself still knows nothing about either.
  const circuitBreaker =
    options.circuitBreaker ??
    new CircuitBreaker({
      failureThreshold: 5,
      cooldownMs: 5000,
      onStateChange: (state, previous) => {
        circuitBreakerState.set({ name: "redis" }, STATE_TO_GAUGE_VALUE[state]);
        if (state === "open") {
          circuitBreakerTrips.inc({ name: "redis" });
        }
        logger.warn({ from: previous, to: state }, "circuit breaker state changed");
      },
    });

  // Per-endpoint choice, per ADR 0003's "Consequences" section: /login gets
  // a hard cap (SlidingWindowLimiter) appropriate for auth-attempt limiting;
  // /charges gets GCRA so a legitimate burst of API traffic from one
  // integration doesn't get throttled like an attacker would be.
  const loginLimiter =
    options.loginLimiter ?? new SlidingWindowLimiter(redis, 5, 60_000, "gateway:login");

  // Two independent GCRA dimensions for /charges (ADR 0005): a per-API-key
  // ceiling, and a lower-traffic-per-key-but-shared GLOBAL ceiling
  // protecting whatever's downstream (a real payment processor) from
  // aggregate load across every merchant combined. Distinct key prefixes
  // even though the underlying algorithm is identical — reusing one prefix
  // across two logically different buckets is exactly the collision bug
  // fixed earlier in this project (see the demo.ts / gcraDemo.ts prefix
  // comments).
  const chargesApiKeyLimiter =
    options.chargesApiKeyLimiter ?? new GcraLimiter(redis, 20, 10, 1000, "gateway:charges:key");
  const chargesGlobalLimiter =
    options.chargesGlobalLimiter ?? new GcraLimiter(redis, 100, 50, 1000, "gateway:charges:global");

  const idempotencyStore = new IdempotencyStore(
    redis,
    circuitBreaker,
    "gateway:idempotency",
    undefined,
    (outcome) => idempotencyOutcomes.inc({ outcome }),
  );

  // HTTP-level metric for every route, including ones with no rate limiter
  // at all (/health, /metrics themselves) -- an onResponse hook, not tied
  // to any specific route's own logic. `reply.elapsedTime` is Fastify's
  // own measurement from request start, so this doesn't need its own timer.
  fastify.addHook("onResponse", async (request, reply) => {
    httpRequestDuration.observe(
      {
        method: request.method,
        route: request.routeOptions?.url ?? request.url,
        status_code: String(reply.statusCode),
      },
      reply.elapsedTime / 1000,
    );
  });

  fastify.get("/health", async () => ({ status: "ok" }));

  // Deliberately unauthenticated, matching standard Prometheus scraping
  // convention -- a real deployment would keep this off the public
  // internet (internal network / scrape-only ingress rule), not behind
  // the same rate limiting as customer-facing routes.
  fastify.get("/metrics", async (_request, reply) => {
    reply.header("Content-Type", registry.contentType);
    return registry.metrics();
  });

  registerLoginRoute(
    fastify,
    createRateLimitHook({
      limiter: loginLimiter,
      keyFor: (request) => request.ip,
      circuitBreaker,
      // Fail OPEN (ADR 0006): during a Redis outage, locking every user out
      // of login entirely is judged worse than temporarily allowing
      // unlimited login attempts for the duration of the outage. This is a
      // real availability-over-strictness trade-off, made explicitly here,
      // not a default applied blindly everywhere -- contrast with /charges.
      onDependencyFailure: "fail-open",
      route: "/login",
    }),
  );

  registerChargesRoute(
    fastify,
    idempotencyStore,
    createMultiLimitHook({
      dimensions: [
        {
          name: "per-api-key",
          limiter: chargesApiKeyLimiter,
          // Payment APIs rate-limit per merchant/API key, not per IP:
          // traffic from one integration often shares infrastructure (NAT,
          // a shared proxy) with traffic from unrelated ones. Falling back
          // to IP just means "no API key" still gets *some* limit.
          keyFor: (request) => (request.headers["x-api-key"] as string | undefined) ?? request.ip,
        },
        {
          name: "global",
          limiter: chargesGlobalLimiter,
          // One shared bucket, not keyed by caller at all.
          keyFor: () => "all",
        },
      ],
      costFor: costForCharge,
      circuitBreaker,
      // Fail CLOSED (ADR 0006): admitting charge volume that couldn't be
      // verified against either limit risks real, hard-to-reverse damage
      // (overwhelming the downstream payment processor) -- the opposite
      // trade-off from /login, made explicitly for the same reason: it's
      // the right call for THIS route, not a global policy.
      onDependencyFailure: "fail-closed",
      route: "/charges",
    }),
    options.chargeProcessor,
  );

  return fastify;
}
