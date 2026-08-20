# 0006. Resilience: circuit breaker, and fail-open vs. fail-closed per route

Status: Accepted

## Context

Every ADR so far has explicitly deferred the same question: what happens when Redis itself is
unreachable? Not "the limit is exceeded" — that's a normal, expected outcome every primitive
already handles correctly. This is "we cannot get an answer at all." Two separate problems hide
inside that one question, and they need two separate mechanisms:

1. **How do we avoid making the outage worse?** Without anything guarding it, every single request
   during a Redis outage still pays the full cost of trying and timing out individually. Under real
   concurrent load, that's thousands of slow, doomed calls piling up at once — a dependency outage
   turning into a pile-up failure of the caller too.
2. **What do we do about the request itself?** Once we know we can't verify a limit or an
   idempotency claim, do we let the request through anyway, or refuse it? This is a business
   decision with real trade-offs on both sides, and — critically — it is **not the same answer for
   every route**, even within this one small project.

## Decision

**A minimal, generic `CircuitBreaker`** (`src/resilience/circuitBreaker.ts`): closed → open (after
`failureThreshold` consecutive failures) → half-open (one trial call after `cooldownMs`) → closed or
open again. `execute<T>(fn: () => Promise<T>)` wraps any async call; while open, it throws
`CircuitOpenError` immediately, without even attempting the wrapped call. It is deliberately generic
and Redis-agnostic, which makes it the one primitive in this whole project that is unit-tested with
**no real Redis at all** (`circuitBreaker.test.ts`) — a useful contrast with every other test file's
insistence on real Redis: the property under test here is pure state-machine logic, not anything
Redis-specific, so a fake failing/succeeding function is the right tool, not a compromise.

**A `ResiliencePolicy` (`"fail-open" | "fail-closed"`) chosen explicitly per route**, not a global
default:

| Route / check | Policy | Why |
|---|---|---|
| `/login` rate limit | **fail-open** | Locking every user out of login entirely during a Redis blip is judged worse than temporarily allowing unlimited attempts for a few seconds. Availability wins here. |
| `/charges` rate limit (both dimensions) | **fail-closed** | Admitting charge volume that couldn't be verified against either limit risks real, hard-to-reverse damage — overwhelming a downstream payment processor is not a shrug. |
| Idempotency check (any route) | **always fail-closed, no policy choice at all** | Running the wrapped operation without being able to guarantee it only runs once would defeat the entire reason this primitive exists. A double charge is not an acceptable price for availability, full stop — see `idempotencyHelper.ts`, which doesn't even expose a policy parameter here. |

Fail-open responses carry an `X-RateGuard-Degraded` header — a silent fail-open is an invisible
capacity/security decision nobody could audit later; this makes it visible on the wire, even without
a real logging/alerting pipeline yet (that's Phase 7).

**One `CircuitBreaker` instance, shared across every Redis-touching gateway operation**
(`app.ts`), not one per route or per dimension. All of them depend on the exact same Redis
connection, so a real outage should trip one shared breaker for everyone at once, instead of each
route independently rediscovering the same outage on its own schedule (and, worse, admitting
requests on routes whose own breaker hasn't tripped yet purely by coincidence of check order).

**The breaker wraps only the Redis-touching calls, never caller-supplied business logic.** For the
rate limiters this is trivial — `limiter.allow()` *is* a Redis call, so wrapping the whole call is
correct. For `IdempotencyStore`, it's not that simple: `fn()` (the actual charge) runs in the middle
of `run()`, and `fn()`'s own failures (e.g. a payment processor timing out) have nothing to do with
Redis's health. Wrapping the entire `run()` call would incorrectly attribute unrelated failures to
Redis and could trip the circuit for the wrong reason. So the breaker lives *inside*
`IdempotencyStore`, wrapping only its own `idempotencyClaim`, `complete`, and `release` calls — `fn`
itself runs outside it entirely.

### Two bugs found and fixed while building this

Both were found by asking "what actually happens when a Redis call fails partway through," which is
this phase's whole point — not tangents, but exactly what "resilience" turned out to mean in
practice:

1. **`IdempotencyStore.run()` released the claim on ANY error**, including one thrown by `complete()`
   *after* `fn()` had already succeeded. A retry after that would call `fn()` again — a real double
   charge, not a hypothetical one. Fixed: the claim is now released only if `fn()` itself throws.
   If `fn()` succeeds but recording that success fails, the claim stays `in_progress`, so a retry
   fails closed (`IdempotencyInProgressError`) instead of re-running the charge. Proven in
   `idempotencyStore.test.ts`.
2. **`ensureRegistered()`'s module-level `let registered = false` flag** (in all three of
   `slidingWindow.ts`, `gcra.ts`, `idempotencyStore.ts`) tracked registration process-wide, not
   per Redis client. Since `ioredis`'s `defineCommand` sets the command on the specific instance
   (`this[name] = ...`), not on `Redis.prototype`, a second independent connection in the same
   process (e.g. a failover client) would silently be missing the custom command entirely. This had
   never surfaced because Vitest isolates each test file's module state by default — an accident of
   the test runner, not a property of the code. Fixed with a `WeakSet<Redis>` tracking registration
   per instance instead.

## Alternatives considered

- **A library circuit breaker (e.g. `opossum`)** instead of hand-rolling one. Reasonable choice for
  production, and noted as such — but this project has hand-rolled every mechanism specifically to
  understand it, and a ~90-line state machine with full unit-test coverage isn't where that stops
  paying off. `CircuitBreaker` here is intentionally the same class of "small enough to actually
  read" as `IdempotencyStore` or the Lua scripts.
- **A single global fail-open/fail-closed default for the whole app.** Rejected on both sides: always
  fail-open would let `/charges` admit unverified charge volume during any Redis hiccup; always
  fail-closed would lock out every user on `/login` for the same. The per-route table above is the
  point, not an oversight to simplify away.
- **A separate circuit breaker per route or per dimension.** Rejected: they'd all be reacting to the
  exact same underlying outage independently, tripping at slightly different times depending on
  which happened to be called first, and (worse) a dimension that hadn't personally accumulated
  enough failures yet would keep admitting requests into an outage every other dimension already
  detected. One shared breaker reflects the actual shared dependency.
- **Wrapping `IdempotencyStore.run()` as a whole**, including `fn`, in the circuit breaker for
  simplicity. Rejected once the consequence was traced through: it would let an unrelated failure in
  the caller's own business logic count as evidence Redis is unhealthy, potentially tripping the
  shared breaker (and therefore degrading rate limiting on completely unrelated routes) for a reason
  that has nothing to do with Redis at all.

## Consequences

- A claim left `in_progress` because `complete()` failed (bug #1 above) is safe but **not
  self-healing** beyond its TTL — nothing in this project retries `complete()` or reconciles an
  `in_progress` record against what actually happened downstream. A production system would need a
  sweep/reconciliation job for that; explicitly out of scope here, same as every other
  "acknowledged, not solved" item in this project.
- Fail-open is now *visible* (`X-RateGuard-Degraded`) but not yet *actionable* — there's no
  alerting, metrics, or logging pipeline reacting to it. That's Phase 7 (Observability); this phase
  only guarantees the signal exists on the wire.
- One shared breaker means a Redis blip caused by, say, `/charges`' traffic pattern will also
  degrade `/login` (and vice versa) for the cooldown period, even though `/login`'s own usage had
  nothing to do with it. This is the direct, accepted cost of "one shared dependency, one shared
  breaker" from the Decision section — the alternative (independent breakers) was rejected for
  worse reasons above, but this cost is real and worth naming, not hiding.
- `CircuitBreaker`'s cooldown is a single fixed duration with no jitter or backoff growth across
  repeated trips. A dependency that's flapping (repeatedly recovering just long enough to fail the
  half-open trial again) would retrigger the same fixed cooldown every time rather than backing off
  further — acceptable at this project's scale, a real gap at higher-stakes production scale.

## Verification

`circuitBreaker.test.ts` (6 tests, no Redis) proves the state machine itself: trips after the
threshold, rejects immediately without calling the dependency while open, a single success resets
the streak while closed, and half-open admits exactly one trial call, closing on success or
reopening immediately on failure. `resilience.test.ts` proves the gateway's wiring end-to-end via
injected always-failing limiters: `/login` returns its normal response with `X-RateGuard-Degraded`
set (never `503`); `/charges` returns `503` from either dimension and — checked explicitly — never
invokes the charge processor; the idempotency path fails closed with no fail-open option, also
never invoking the charge processor. `idempotencyStore.test.ts` proves bug #1's fix directly:
`fn()` succeeds, `complete()` is made to fail, and a subsequent retry gets
`IdempotencyInProgressError` rather than running `fn()` a second time.

Beyond the test suite: `npm run demo:resilience` is the one demo in this project that doesn't
simulate anything — it actually runs `docker compose stop redis` against the real container,
exercises `/login` (fail-open, degraded) and `/charges` (fail-closed, `503`) against the genuine
outage, restarts Redis, and shows both routes recover automatically once the circuit breaker's
cooldown elapses, with zero manual intervention.
