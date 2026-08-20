import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

/**
 * A dedicated Registry, not prom-client's global default one. Two reasons:
 * tests can construct their own isolated registry per test without metrics
 * from unrelated test files colliding on the same metric name (prom-client
 * throws if you register a metric name twice against one registry), and
 * production code has exactly one well-defined place metrics come from —
 * this module — rather than an implicit global that anything, anywhere,
 * could silently add to.
 */
export const registry = new Registry();

// Standard Node.js process metrics (CPU, memory, event-loop lag, GC) --
// not something this project builds, just something worth turning on: a
// production service without these is flying blind on basic health, and
// prom-client provides them for free.
collectDefaultMetrics({ register: registry });

export const rateLimitDecisions = new Counter({
  name: "rateguard_ratelimit_decisions_total",
  help: "Rate limit check outcomes, labeled by route, dimension, and outcome.",
  labelNames: ["route", "dimension", "outcome"] as const,
  registers: [registry],
});

export const idempotencyOutcomes = new Counter({
  name: "rateguard_idempotency_outcomes_total",
  help: "Idempotency check outcomes.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

/** 0 = closed, 1 = half_open, 2 = open — see resilience/circuitBreaker.ts's CircuitState. */
export const circuitBreakerState = new Gauge({
  name: "rateguard_circuit_breaker_state",
  help: "Circuit breaker state: 0=closed, 1=half_open, 2=open.",
  labelNames: ["name"] as const,
  registers: [registry],
});

export const circuitBreakerTrips = new Counter({
  name: "rateguard_circuit_breaker_trips_total",
  help: "Number of times a circuit breaker has transitioned into the open state.",
  labelNames: ["name"] as const,
  registers: [registry],
});

export const httpRequestDuration = new Histogram({
  name: "rateguard_http_request_duration_seconds",
  help: "HTTP request duration in seconds, labeled by method, route, and status code.",
  labelNames: ["method", "route", "status_code"] as const,
  // Sub-millisecond to multi-second: local Redis calls are usually well
  // under 10ms, but the buckets extend out far enough to make circuit-open
  // fast-fails (near-zero) and a real timeout (seconds) both visible.
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});
