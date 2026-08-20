# Architecture Decision Records

This directory records the non-obvious design decisions made in this project, and — more
importantly — *why*. The code shows what was built; these records show what was considered and
rejected, and what would have to change for the decision to be revisited.

Format: lightly adapted [Michael Nygard ADR style](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions).

| # | Title | Status |
|---|---|---|
| [0001](0001-atomic-sliding-window-rate-limiter.md) | Atomic sliding-window rate limiting via a Redis Lua script | Accepted |
| [0002](0002-idempotency-keys.md) | Idempotency keys via an atomic claim-then-complete record | Accepted |
| [0003](0003-gcra-token-bucket.md) | GCRA as the token-bucket implementation | Accepted |
| [0004](0004-gateway-layer.md) | Gateway layer: hooks for rate limiting, a wrapper for idempotency | Accepted |
| [0005](0005-multi-dimensional-weighted-limits.md) | Multi-dimensional, weighted-cost rate limiting | Accepted |
| [0006](0006-resilience.md) | Resilience: circuit breaker, and fail-open vs. fail-closed per route | Accepted |
| [0007](0007-observability.md) | Observability: Prometheus metrics, structured logs, Grafana | Accepted |
| [0008](0008-load-and-concurrency-testing.md) | Load and concurrency testing under real HTTP, with k6 | Accepted |
| [0009](0009-redis-cell-benchmark.md) | redis-cell: a real comparison, not an assumption | Accepted |

New ADRs: copy [`template.md`](template.md), number it sequentially, fill it in.
