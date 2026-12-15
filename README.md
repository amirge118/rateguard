# RateGuard

[![CI](https://github.com/amirge118/rateguard/actions/workflows/ci.yml/badge.svg)](https://github.com/amirge118/rateguard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)](tsconfig.json)
[![Tests](https://img.shields.io/badge/tests-real%20Redis-red)](vitest.config.ts)

A hands-on backend-engineering project: rate limiting, built the way a payment company would build
it — not a "good enough" approximation, but **atomic**, **precise**, distributed state on Redis.

This is a learning project, built incrementally, phase by phase. Each phase is implemented,
verified, and documented before the next one starts — see [`docs/adr/`](docs/adr) for the reasoning
behind every non-obvious decision.

## Table of Contents

- [Design principles](#design-principles)
- [Architecture](#architecture)
- [Roadmap](#roadmap)
- [Project layout](#project-layout)
- [Running it](#running-it)
- [Architecture Decision Records](#architecture-decision-records)
- [Why tests run against real Redis, not a mock](#why-tests-run-against-real-redis-not-a-mock)
- [Contributing](#contributing)
- [License](#license)

## Design principles

- **Atomicity is not optional.** Every check-and-update of a counter happens as a single Redis
  operation (a Lua script), so two concurrent requests can never race past the same check.
- **Precision.** Sliding-window accounting (not fixed windows), so there's no double-burst at a
  window boundary.
- **Idempotency Keys.** The sibling pattern to rate limiting — present in every serious payments
  API, and built on the same Redis/TTL/atomicity primitives.
- **Fail-open/fail-closed is a per-route decision, made explicitly — never a silent default.** When
  Redis is unreachable, some routes refuse the request (a payment charge); others deliberately let
  it through, visibly flagged as degraded (login rate limiting, where availability wins). Idempotency
  never gets the fail-open option, on any route — see [ADR 0006](docs/adr/0006-resilience.md).

## Architecture

Request flow through the gateway, from the rate-limit gate to the metrics that watch it:

```mermaid
flowchart TB
    Client([Client])
    Hook["Rate-limit hook (onRequest)"]
    Idem["Idempotency wrapper"]
    Handler["Route handler"]
    Breaker{{"Shared circuit breaker"}}
    Redis[(Redis)]
    Prom["Prometheus (scrapes /metrics)"]
    Grafana["Grafana dashboard"]

    Client --> Hook
    Hook --> Idem
    Idem --> Handler
    Handler --> Breaker
    Breaker --> Redis
    Handler -. metrics .-> Prom
    Prom --> Grafana
```

Every Redis-touching call — both limiters and the idempotency store — goes through the same shared
circuit breaker, so a Redis outage is handled once, consistently, not re-implemented per call site.
`/login` and `/charges` route through different rate-limit dimensions and different fail-open/
fail-closed policies (see [Design principles](#design-principles)), but the same request shape.

## Roadmap

| # | Phase | Status |
|---|---|---|
| 0 | Scaffold + Redis (Docker Compose) | ✅ |
| 1 | Atomic sliding-window limiter (Lua script) | ✅ |
| 2 | Idempotency Keys | ✅ |
| 3 | Real GCRA / Token Bucket | ✅ |
| 4 | Gateway/middleware layer (Fastify) | ✅ |
| 5 | Multi-dimensional limits + weighted cost | ✅ |
| 6 | Resilience (fail-closed policy, circuit breaker) | ✅ |
| 7 | Observability (Prometheus/Grafana) | ✅ |
| 8 | Load & concurrency testing (k6) | ✅ |
| 9 | Bonus: redis-cell benchmark ✅ (multi-region / adaptive limits: intentionally skipped — see [ADR 0009](docs/adr/0009-redis-cell-benchmark.md)) | ✅ |

## Project layout

```
docker-compose.yml               # Redis 7
src/redis/client.ts              # shared ioredis client
src/limiters/slidingWindow.lua      # atomic Lua script: sliding-window-log rate limiting
src/limiters/slidingWindow.ts       # TypeScript wrapper around it
src/limiters/gcra.lua                  # atomic Lua script: GCRA token bucket
src/limiters/gcra.ts                   # TypeScript wrapper around it
src/limiters/*.test.ts              # tests against a real Redis instance
src/demo.ts                      # sliding-window console walkthrough
src/limiters/gcraDemo.ts            # GCRA console walkthrough
src/idempotency/idempotency.lua       # the atomic Lua script (idempotency claim)
src/idempotency/idempotencyStore.ts   # TypeScript wrapper around it
src/idempotency/fingerprint.ts        # deterministic request fingerprinting
src/idempotency/*.test.ts             # tests against a real Redis instance
src/idempotency/demo.ts               # idempotency console walkthrough
src/gateway/app.ts                # Fastify app factory (buildApp)
src/gateway/server.ts             # runnable entrypoint (npm run gateway)
src/gateway/rateLimitHook.ts       # onRequest hook: single-dimension gate (used by /login)
src/gateway/multiLimitHook.ts      # preHandler hook: multi-dimensional, weighted-cost gate (used by /charges)
src/gateway/idempotencyHelper.ts  # wraps a handler's execution with idempotency protection
src/gateway/routes/               # POST /login (hard cap), POST /charges (GCRA + idempotency + weighted cost)
src/gateway/app.test.ts           # full-stack integration tests via Fastify's .inject()
src/resilience/circuitBreaker.ts    # generic closed/open/half-open circuit breaker
src/resilience/policy.ts            # ResiliencePolicy type (fail-open | fail-closed)
src/resilience/demo.ts              # REAL demo: stops/restarts the actual Redis container
src/gateway/resilience.test.ts    # gateway-level fail-open/fail-closed wiring proof
src/observability/metrics.ts        # Prometheus metrics (prom-client) exposed at GET /metrics
src/observability/logger.ts         # shared structured (pino) logger for non-request code
src/observability/metrics.test.ts   # proves counters/gauges move by the expected delta
observability/prometheus.yml      # scrape config (targets host.docker.internal — gateway runs on the host)
observability/grafana/            # provisioned datasource + a real, verified dashboard
k6/rateLimitCorrectness.js        # exact-count proof against /login under real HTTP concurrency
k6/idempotencyCorrectness.js      # single-execution proof against /charges under real HTTP concurrency
k6/loadBaseline.js                # ramping load test with latency/error-rate thresholds
redis-cell/Dockerfile             # Redis + the redis-cell module (CL.THROTTLE, native GCRA)
src/limiters/redisCell.ts           # wrapper around CL.THROTTLE, same interface as GcraLimiter
src/limiters/redisCell.test.ts      # mirrors gcra.test.ts — proves behavioral equivalence
src/benchmark/gcraVsRedisCell.ts    # the actual Lua-vs-native benchmark (see ADR 0009)
src/testUtils/testRedis.ts        # isolated Redis DB for the test suite
src/testUtils/globalSetup.ts      # flushes the test DB once per run, not once per file
docs/adr/                         # Architecture Decision Records
```

## Running it

```bash
docker compose up -d           # Redis + RedisInsight (:5540) + Prometheus (:9091) + Grafana (:3001)
npm install
npm run test                   # run the full test suite against a real Redis instance
npm run typecheck              # tsc --noEmit — vitest/tsx do NOT type-check, only transpile
npm run demo:rate-limit        # sliding-window rate-limiter console demo
npm run demo:gcra              # GCRA token-bucket console demo
npm run demo:idempotency       # idempotency-key console demo
npm run demo:resilience        # REAL demo: stops/restarts the actual Redis container
npm run gateway                # start the real HTTP gateway (PORT=4000 by default)
```

Try the gateway with `curl` once it's running:
```bash
curl -i http://localhost:4000/health
curl -i http://localhost:4000/metrics
curl -i -X POST http://localhost:4000/charges \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-1' -H 'x-api-key: demo-merchant' \
  -d '{"customerId":"cus_1","amount":500}'
```

Then open **http://localhost:3001** (Grafana, anonymous admin access — local learning project only)
for the pre-provisioned **RateGuard** dashboard, or **http://localhost:9091** for Prometheus's own
query UI. Prometheus scrapes `host.docker.internal:4000/metrics` — the gateway runs on the host, not
as a compose service, so that hostname (not `localhost`) is what lets the container reach it.

With the gateway running, load-test it for real (a separate, one-shot k6 container — not part of
`docker compose up`):
```bash
docker compose run --rm k6 run /scripts/rateLimitCorrectness.js   # exact-count proof, real HTTP concurrency
docker compose run --rm k6 run /scripts/idempotencyCorrectness.js # single-execution proof, real HTTP concurrency
docker compose run --rm k6 run /scripts/loadBaseline.js           # latency/error-rate thresholds
```

For the redis-cell benchmark (ADR 0009 — a separate Redis instance with the native `CL.THROTTLE`
module, compared against our hand-rolled Lua `GcraLimiter`):
```bash
docker compose --profile tools up -d redis-cell   # builds the module-enabled image on first run
npm run test:redis-cell                           # proves it's behaviorally equivalent first
npm run benchmark:gcra-vs-redis-cell               # then compares actual latency/throughput
```

## Architecture Decision Records

Every non-obvious decision in this project is recorded as an ADR — see [`docs/adr/`](docs/adr) for
the full reasoning behind each.

| # | Title | Status |
|---|---|---|
| [0001](docs/adr/0001-atomic-sliding-window-rate-limiter.md) | Atomic sliding-window rate limiting via a Redis Lua script | Accepted |
| [0002](docs/adr/0002-idempotency-keys.md) | Idempotency keys via an atomic claim-then-complete record | Accepted |
| [0003](docs/adr/0003-gcra-token-bucket.md) | GCRA as the token-bucket implementation | Accepted |
| [0004](docs/adr/0004-gateway-layer.md) | Gateway layer: hooks for rate limiting, a wrapper for idempotency | Accepted |
| [0005](docs/adr/0005-multi-dimensional-weighted-limits.md) | Multi-dimensional, weighted-cost rate limiting | Accepted |
| [0006](docs/adr/0006-resilience.md) | Resilience: circuit breaker, and fail-open vs. fail-closed per route | Accepted |
| [0007](docs/adr/0007-observability.md) | Observability: Prometheus metrics, structured logs, Grafana | Accepted |
| [0008](docs/adr/0008-load-and-concurrency-testing.md) | Load and concurrency testing under real HTTP, with k6 | Accepted |
| [0009](docs/adr/0009-redis-cell-benchmark.md) | redis-cell: a real comparison, not an assumption | Accepted |

## Why tests run against real Redis, not a mock

The whole point of this limiter is that Redis's atomic script execution is what makes it correct
under concurrency. A mock can't meaningfully stand in for that guarantee, so the test suite spins
up against `docker compose`'s real Redis instance instead of stubbing it out — on a dedicated
logical DB (`src/testUtils/testRedis.ts`), flushed exactly once per test run via vitest's
`globalSetup` (not per test file — see `testUtils/globalSetup.ts` for why that distinction actually
matters), so test data never lingers in the DB the demo scripts (and RedisInsight) actually show
you.

## Contributing

This is primarily a solo learning project, but see [CONTRIBUTING.md](CONTRIBUTING.md) for how to
run the test suite locally and the ADR process for documenting non-obvious decisions.

## License

[MIT](LICENSE)
