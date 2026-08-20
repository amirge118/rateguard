# 0007. Observability: Prometheus metrics, structured logs, Grafana

Status: Accepted

## Context

ADR 0006 built real resilience — a request degraded through `/login` shows `X-RateGuard-Degraded`
on the wire, and `/charges` fails closed with `503` — but named an explicit gap: "fail-open is now
*visible* but not yet *actionable* — there's no alerting, metrics, or logging pipeline reacting to
it." That gap is what this phase closes. More broadly, every decision this project has made (ADR
0001's atomicity, ADR 0003's burst tolerance, ADR 0005's multi-dimensional limits, ADR 0006's
per-route policy) is invisible from the outside unless something actually surfaces it: how often is
`/charges` actually hitting the global dimension versus the per-key one? How often does the
idempotency store replay a cached response versus run fresh? Has the circuit breaker ever tripped in
production? Without instrumentation, these are unanswerable questions, no matter how correct the
underlying mechanism is.

## Decision

**`prom-client`, not a hand-rolled metrics exporter.** Every other primitive in this project was
built from scratch specifically to understand the mechanism (the GCRA math, the atomic Lua scripts,
the circuit breaker state machine). Reimplementing the Prometheus text-exposition format would teach
a text-formatting exercise, not an observability lesson — the actual lesson here is *what to measure
and why*, which a hand-rolled exporter wouldn't make any clearer. Same reasoning as choosing Fastify
over hand-rolling an HTTP server in Phase 4.

**Four custom metrics, plus Node's own default process metrics** (`collectDefaultMetrics` — CPU,
memory, event-loop lag, GC; a production service without these is flying blind on basic health, and
they're free):

- `rateguard_ratelimit_decisions_total{route, dimension, outcome}` — every decision from both
  `rateLimitHook.ts` and `multiLimitHook.ts`, `dimension="primary"` for the single-dimension case so
  the label shape stays uniform across both hooks.
- `rateguard_idempotency_outcomes_total{outcome}` — `new` / `completed` / `in_progress` / `conflict`
  / `key_required` / `unavailable`.
- `rateguard_circuit_breaker_state{name}` (gauge, 0=closed/1=half_open/2=open) and
  `rateguard_circuit_breaker_trips_total{name}`.
- `rateguard_http_request_duration_seconds{method, route, status_code}` (histogram), recorded once
  per request via a single `onResponse` hook — covers every route uniformly, including ones with no
  rate limiter at all (`/health`, `/metrics` itself).

**Metrics are wired in at the gateway boundary, not baked into the core primitives** — the same
layering principle ADR 0006 already established for fail-open/fail-closed policy. `GcraLimiter`,
`SlidingWindowLimiter`, and `IdempotencyStore`'s core logic stay metrics-agnostic; observability is a
cross-cutting concern that belongs where policy already lives, not duplicated into every primitive
that happens to make a Redis call.

**`CircuitBreaker` and `IdempotencyStore` gained a plain callback each** — `onStateChange` and
`onOutcome` respectively — rather than importing `prom-client` directly. This is the same pattern
CircuitBreaker's `execute<T>(fn)` already established: stay generic and independently testable, let
the caller (`app.ts`) decide what "observable" means. `CircuitBreaker` in particular is still fully
unit-tested with zero Redis and zero Prometheus involved (`circuitBreaker.test.ts`).

**Structured JSON logs via `pino`**, not `console.log`. Fastify gets its own pino instance (its
request/response logs), and a separate standalone `logger` (`observability/logger.ts`) covers
code that runs outside any HTTP request — `createRedisClient()`'s connection-error handler, replacing
the raw multi-line stack-trace dump `npm run demo:resilience` used to print on every failed
reconnect attempt with one structured line. The two aren't literally one shared object (a real
pino/Fastify TypeScript-generics friction point — see the code comment), but both emit the same pino
JSON shape, so they're consistent from a log-aggregator's point of view even though they're two
instances.

**Prometheus + Grafana added to `docker-compose.yml`**, alongside a real, provisioned dashboard
(`observability/grafana/dashboards/rateguard.json`) — not left as an exercise. Prometheus scrapes
`host.docker.internal:PORT` because the gateway runs on the host (`npm run gateway`), not as a
compose service; this is worth naming explicitly since it's a real, easy-to-get-wrong detail (using
`localhost` from inside a container reaches the container itself, not the host).

## Alternatives considered

- **A metrics/tracing framework (OpenTelemetry) instead of prom-client directly.** Rejected as scope
  creep for this phase: OTel's value is multi-signal correlation (traces + metrics + logs) across
  distributed services, and this project is one process talking to one Redis. Prometheus's pull
  model plus plain structured logs cover what's actually being asked here — "what do I measure and
  why" — without the added conceptual surface of spans/exporters/collectors this project doesn't
  need yet.
- **Metrics recorded inside the core primitives** (e.g. `GcraLimiter.allow()` incrementing a counter
  directly). Rejected for the same reason ADR 0006 kept fail-open/closed policy out of the
  primitives: it would mean every consumer of `GcraLimiter` — including a future one that isn't this
  gateway — inherits an opinion about Prometheus whether it wants one or not. The callback pattern
  keeps the primitive honestly reusable.
- **A hand-written Grafana dashboard left for "the reader to build."** Rejected: this project's
  standing rule has been to prove things work, not describe how they'd work — the RedisInsight setup,
  every demo script, the real `docker compose stop redis` in ADR 0006. A dashboard nobody's confirmed
  actually renders real data isn't proof of anything; this one was verified against genuinely scraped
  metrics before being called done (see Verification).
- **Passing the standalone `logger` instance straight into Fastify via `loggerInstance`.** Tried
  first; rejected once it produced a real TypeScript error, not a stylistic one — Fastify's generics
  bind to the exact logger type supplied, and a hand-constructed pino instance didn't structurally
  satisfy what Fastify's own route-registration types expect. Letting Fastify build its own pino
  instance sidesteps the mismatch entirely while keeping the same JSON output shape.

## Consequences

- `/metrics` is unauthenticated, matching standard Prometheus scrape convention — fine for a local
  learning project, but a real deployment would need to keep it off the public internet (internal
  network / scrape-only ingress rule), not exposed the same way as customer-facing routes.
- The circuit breaker gauge and trip counter are labeled `name="redis"` because this project has
  exactly one shared breaker (ADR 0006's decision). The label exists so the metric shape would still
  make sense if that ever changed, without implying it's expected to.
- Metric values live in a single in-process `Registry` (not `prom-client`'s global default one) —
  deliberately, so tests can reason about exact values without cross-file registration collisions.
  One direct consequence: tests that read counter values must compare a **before/after delta**, not
  an absolute number, since the registry accumulates across every test case that runs in the same
  file/process — an absolute assertion would be silently order-dependent.
- The Grafana dashboard is provisioned as a static JSON file, not built through Grafana's UI and
  exported — reproducible from a fresh `docker compose up`, but any future changes need to be hand-
  edited in the JSON (or built once in the UI and re-exported over this file), not clicked-and-saved.

## Verification

`circuitBreaker.test.ts` gained a test proving `onStateChange` fires exactly on real transitions
with `(next, previous)`, never on a no-op. `metrics.test.ts` proves the actual counters move: `/login`
allowed and blocked outcomes increment by exactly the expected delta; a fresh `/charges` request
followed by an idempotent retry produces exactly one `new` and one `completed`; a `CircuitBreaker`
wired to the gauge/counter pattern used in `app.ts` reflects `open` and a trip after exactly one
failure. `GET /metrics` is asserted to return Prometheus text format containing every custom metric
name plus a default process metric.

Beyond the test suite: the whole pipeline was run for real, not just asserted in isolation —
`docker compose up -d prometheus grafana`, the real gateway started on the host, real traffic sent
through `/login` and `/charges`, and `curl` against Prometheus's own query API confirmed the exact
expected counts (5 allowed + 1 blocked after 6 login attempts) came back from a live scrape — not a
test double. Grafana's provisioned datasource and dashboard were confirmed present via its API
(`/api/datasources`, `/api/search`), and a query proxied through Grafana to Prometheus for
`rateguard_ratelimit_decisions_total` returned the same real, scraped data — proving the dashboard
has a genuine path to real numbers, not just a JSON file that looks plausible.
