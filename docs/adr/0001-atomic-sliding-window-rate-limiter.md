# 0001. Atomic sliding-window rate limiting via a Redis Lua script

Status: Accepted

## Context

We need a rate limiter that behaves correctly under real concurrency, across multiple application
instances, with the same correctness bar a payments system would demand: a limiter that is
"approximately right" under load is not acceptable, because "approximately right" here means
either double-charging a customer's account for actions that should have been blocked, or
incorrectly blocking a legitimate transaction.

Two structural constraints follow from that:

1. **State must be shared**, not per-process. With more than one application instance (the normal
   case for anything running in production), an in-memory counter on instance A has no idea what
   instance B has admitted. Left in-memory, the effective limit becomes `limit × instance_count`,
   which is not a limit anyone configured on purpose.
2. **The check-and-update must be atomic.** "Read the current count, decide, then write the new
   count" is a classic time-of-check/time-of-use race. Under concurrent load, two requests can both
   read the same count, both see "under the limit," and both get admitted — silently exceeding the
   configured limit. This is not a hypothetical: see [Verification](#verification) below for a test
   that reproduces exactly this failure in a naive two-round-trip implementation.

## Decision

Implement a **sliding-window-log** rate limiter as a single Redis Lua script
(`src/limiters/slidingWindow.lua`), invoked as one atomic `EVAL`/`EVALSHA` call per check:

- Each rate-limited subject (e.g. a user or API key) maps to one Redis **sorted set**
  (`ZADD`/`ZCARD`/`ZREMRANGEBYSCORE`), where each member is a unique ID for one admitted request
  and its score is the timestamp it was admitted at.
- On every check, the script, in one atomic step: drops entries older than the window
  (`ZREMRANGEBYSCORE ... -inf window_start`), counts what's left (`ZCARD`), and — only if under the
  limit — adds the new entry (`ZADD`) and refreshes the key's TTL.
- The script asks Redis itself for the current time (`redis.call('TIME')`) rather than trusting a
  timestamp supplied by the calling application server. Redis is the one shared clock every app
  instance talks to; if each instance stamped requests with its own local clock, ordinary clock
  drift between servers would make them silently disagree about window boundaries.
- Redis guarantees a Lua script runs to completion without any other command interleaving, which is
  what makes the whole read-decide-write sequence atomic — there is no window during which a second
  request can observe stale state.

TypeScript wraps this via `ioredis`'s `defineCommand`, which handles `EVALSHA`-with-`EVAL`-fallback
script caching automatically (`src/limiters/slidingWindow.ts`).

## Alternatives considered

- **Fixed window counter** (`INCR` + `EXPIRE` on a key that resets every `N` seconds). Rejected as
  the primary algorithm: it has a well-documented boundary problem — up to `2× limit` requests can
  be admitted in a short span straddling two windows (e.g. a burst just before a window resets, and
  another right after). For a payments-grade limiter that's not an acceptable margin of error, even
  though it's the cheapest algorithm to run. May be reconsidered later for low-stakes, high-volume
  endpoints where the boundary imprecision is genuinely irrelevant.

- **Naive check-then-act** (`GET` the count, compare in application code, then `INCR`/`SET`) as two
  or more separate Redis round trips. Rejected outright — this is the exact race condition described
  above, not a simplification of the chosen approach. It is included here explicitly because it is
  the mistake this ADR exists to rule out.

- **Per-instance in-memory counters.** Rejected: breaks down as soon as there is more than one
  application instance, which is the normal deployment shape, not an edge case. Sticky routing
  (always sending a given key's traffic to the same instance) could work around it, but trades a
  simple, stateless application tier for a stateful one — a worse trade than depending on Redis,
  which the system already needs for other reasons (see idempotency keys, planned in phase 2).

- **Sliding window *counter*** (a weighted average between the current and previous fixed windows,
  `O(1)` storage instead of `O(limit)`). This is cheaper and was a real contender — it's what a lot
  of production rate limiters actually run, because it's "accurate enough." Deferred, not rejected:
  for phase 1 we prioritized *exact* correctness over the storage/cost saving, specifically so the
  first version of this system has zero approximation error to reason about. Worth revisiting as an
  optional cheaper mode for non-critical endpoints once the exact version exists as a baseline to
  compare it against.

- **Token Bucket / GCRA.** This is the algorithm real payment/API-gateway infrastructure (Kong,
  `redis-cell`) actually favors in production, because it allows a *controlled* burst above the
  steady-state rate rather than a hard cliff. It's deliberately **not** phase 1: it's a distinct
  algorithm with different semantics (burst allowance vs. strict cap), and introducing it at the
  same time as the atomicity pattern would conflate two separate lessons. Sliding-window-log was
  chosen first because it's the simplest algorithm that is still *exactly* correct, so it
  establishes and proves the atomicity/shared-clock pattern in isolation. GCRA is planned for
  phase 3, reusing the same atomic-Lua-script pattern established here.

## Consequences

- **Storage is `O(limit)` per key**, not `O(1)` — every admitted request within the current window
  is a live entry in a sorted set. This is fine for the limits a rate limiter typically enforces
  (tens to low thousands per window) but would need reconsidering for a key with a very high limit
  (e.g. tens of thousands of requests per window) — flagged as a known scaling boundary of this
  design, not a hidden one.
- **Redis becomes a hard, synchronous dependency of every rate-limited request** — each check is a
  network round trip plus a script execution. Locally this is sub-millisecond; in production,
  network latency and Redis load both become part of the request's latency budget.
- **This ADR does not yet define what happens when Redis is unreachable.** As written today, an
  error from Redis propagates as a rejected promise with no explicit policy — neither cleanly
  fail-open nor fail-closed. That is an intentional gap, not an oversight: deciding fail-open vs.
  fail-closed is a real design decision with real trade-offs (availability vs. safety), and it
  deserves its own ADR once the resilience phase is built, rather than being an accidental side
  effect of whatever the Redis client happens to do by default.
- Each request gets a fresh `randomUUID()` as its sorted-set member, to guarantee two requests
  arriving in the same millisecond don't collide on the same member (which would silently overwrite
  rather than add an entry). Negligible cost, but worth naming as a deliberate choice, not an
  accident of the data model.

## Verification

`src/limiters/slidingWindow.test.ts` includes a concurrency test that fires 50 requests at the
limiter **simultaneously** (`Promise.all`) against a limit of 10, and asserts exactly 10 are
admitted. This is the load-bearing test in this ADR: a naive, non-atomic (two-round-trip)
implementation of the same limiter would let more than 10 through under this exact test, because
the race condition described in [Context](#context) would be free to happen. The other tests in
that file cover the more ordinary cases (under-limit admission, over-limit rejection, and the window
sliding open again once old entries age out).
