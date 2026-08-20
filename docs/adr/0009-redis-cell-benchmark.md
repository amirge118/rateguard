# 0009. redis-cell: a real comparison, not an assumption

Status: Accepted

## Context

ADR 0003 (phase 3) chose to hand-roll GCRA as a Redis Lua script over using `redis-cell`'s native
`CL.THROTTLE`, specifically to keep the mechanism transparent for learning, and explicitly deferred
the actual performance comparison: *"redis-cell... is almost certainly faster than an equivalent Lua
script at very high request rates... Flagged as a natural swap-in for the phase 9 bonus round, once
the hand-rolled version is understood and trusted as a baseline to compare it against."*

"Almost certainly faster" was an assumption, stated but never verified. This phase verifies it — or
doesn't.

## Decision

**Built and ran the real comparison** rather than trusting the assumption:

- **`redis-cell/Dockerfile`**: a second, separate Redis instance (`docker-compose.yml`'s `redis-cell`
  service, `tools` profile) built from `redis:7` (not `-alpine`: redis-cell's published binaries are
  glibc, not musl) with `libredis_cell.so` (v0.5.0, matching the host's architecture) loaded via
  `--loadmodule`. Kept entirely separate from the main `redis` service so the benchmark never has
  the two implementations contending with each other's traffic.
- **`RedisCellLimiter`** (`src/limiters/redisCell.ts`), implementing the same `WeightedRateLimiter`
  interface as `GcraLimiter`, wrapping `CL.THROTTLE` via ioredis's generic `.call()` (there's no Lua
  script to register — this is a real module command). `redisCell.test.ts` mirrors `gcra.test.ts`'s
  entire suite line-for-line (burst admission, remaining counts, drip timing, the 50-concurrent-
  requests atomicity proof) and passes identically — confirming the two are behaviorally equivalent
  before comparing their speed.
- **`src/benchmark/gcraVsRedisCell.ts`**: runs both implementations through 2,000 sequential calls
  (latency percentiles) and a 300-way concurrent burst (throughput), every call using a fresh,
  unique key so the measurement is the cost of one atomic Redis-side operation in isolation, not the
  algorithm's admit/deny logic (already proven equivalent by the tests above).

## What the benchmark actually found

Five runs, reported in full — not the best one:

| Run | Sequential avg: Lua | Sequential avg: redis-cell | Concurrent: Lua (req/s) | Concurrent: redis-cell (req/s) |
|---|---|---|---|---|
| A | 0.663ms | 1.461ms | 22,832 | 27,055 |
| B | 0.887ms | 0.565ms | 41,890 | 92,839 |
| C | 1.886ms | 1.313ms | 13,552 | 21,660 |
| D | 0.950ms | 0.915ms | 27,467 | 44,624 |
| E | 0.685ms | 0.679ms | 31,950 | 45,310 |

Two different, genuinely different-shaped conclusions live in this one table:

- **Sequential (one-call-at-a-time) latency is noisy, with no reliable winner.** Run A shows the Lua
  script over 2x faster; every other run shows redis-cell at or slightly ahead. This is not a stable
  signal — on this machine (Docker Desktop's virtualized Linux VM on Apple Silicon, both containers
  sharing the same constrained resources), the network round trip and virtualization overhead most
  single calls pay dominates the actual in-Redis execution time difference between "run a cached Lua
  script" and "invoke a native module command," swamping whatever that real difference is.
- **Concurrent throughput consistently favors redis-cell — in all five runs, not just some.** The
  margin varies a lot (from +19% in run A to +122% in run B), but the *direction* never flips. That
  consistency, unlike the sequential numbers, looks like a real effect: under concurrent load,
  Lua's per-invocation overhead (script lookup, argument marshaling, VM setup even for an already-
  cached script) plausibly costs more than a natively compiled command does, in a way that shows up
  under throughput pressure but gets lost in the noise of a single round trip. That said, this
  project didn't profile Redis's internals to confirm the mechanism directly — "plausible and
  consistent with the data" is as far as this ADR claims, not "proven."

**The practical conclusion for this project specifically**: even the *slower* numbers here — tens of
thousands of requests per second, sub-2ms typical latency — are wildly beyond anything a payments
gateway like this one would need to sustain from a single Redis instance. The performance gap is
real (at least for concurrent throughput) but not the deciding factor `GcraLimiter` was chosen for;
ADR 0003's actual reasons (transparency, no external module dependency, understanding the mechanism)
still stand on their own regardless of which way this benchmark landed.

## Alternatives considered

- **Trusting ADR 0003's "almost certainly faster" claim without measuring it.** This is the
  alternative this whole ADR exists to reject: an unverified performance assumption is exactly the
  kind of claim this project has consistently insisted on proving rather than asserting (see the
  atomicity concurrency tests in every prior ADR). It would have been easy to write "redis-cell is
  faster, as expected" and move on — and it would have been a materially less accurate statement
  than what the data actually shows.
- **Reporting only the most favorable (or most dramatic) run.** Rejected as a form of the same
  dishonesty — cherry-picking run B (redis-cell 2.2x the throughput) or run A (Lua winning
  sequential latency) would each tell a real but misleading story on their own. The full five-run
  table is the honest version.
- **A more rigorous benchmark setup** (dedicated hardware, no shared VM, far more iterations,
  statistical significance testing, warm-up discarding). Would produce a more trustworthy sequential-
  latency verdict specifically. Deliberately out of scope: this is a learning project's bonus round,
  not a performance-engineering deliverable, and the concurrent-throughput signal was already
  consistent enough across five ordinary runs to draw a real (if appropriately hedged) conclusion
  from.

## Consequences

- `RedisCellLimiter` is **not** wired into the gateway (`app.ts`) anywhere — it exists purely as a
  benchmark comparison tool, deliberately, per ADR 0003's original reasoning still holding.
- `RedisCellLimiter.refund()` is unimplemented (throws) — a genuine capability gap, not an oversight.
  `GcraLimiter.refund()` (ADR 0005) works because this project controls the stored value's format
  (a plain number, adjustable with `INCRBYFLOAT`); redis-cell manages `CL.THROTTLE`'s internal state
  opaquely and exposes no compensating operation. Multi-dimensional rate limiting with compensation
  (ADR 0005) is simply not achievable against redis-cell without building something extra on top.
- `RedisCellLimiter` also loses the millisecond-precision timing `GcraLimiter` has:
  `CL.THROTTLE`'s period is whole seconds only, and its `reset_after` is relative to whenever Redis
  evaluated the command rather than an absolute timestamp — reintroducing a small amount of the
  clock-drift risk ADR 0001 specifically avoided by reading Redis's own clock inside the Lua script.
  Acceptable for a benchmark-only tool; would matter for anything closer to production use.
- The `redis-cell` compose service depends on a specific architecture's pre-built binary
  (`aarch64-unknown-linux-gnu`, matching this project's development machine) pinned via a Docker
  build arg — an x86_64 host needs `--build-arg REDIS_CELL_ARCH=x86_64-unknown-linux-gnu`. Documented
  in the Dockerfile, not automatically detected.

## Verification

`redisCell.test.ts` (10 tests, run explicitly via `npm run test:redis-cell` — excluded from the
default `npm run test` since it needs the opt-in `redis-cell` container, not the always-on `redis`
one) mirrors `gcra.test.ts` and passes identically, including the 50-concurrent-request atomicity
proof — confirming `RedisCellLimiter` and `GcraLimiter` are behaviorally equivalent before their
speed is compared at all. `npm run benchmark:gcra-vs-redis-cell` produces the five-run table above,
reproducibly showing the same qualitative pattern (noisy sequential latency, consistent concurrent
throughput advantage for redis-cell) each time it's run.
