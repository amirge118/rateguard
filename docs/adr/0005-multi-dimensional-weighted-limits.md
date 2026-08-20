# 0005. Multi-dimensional, weighted-cost rate limiting

Status: Accepted

## Context

Every limiter so far protects ONE resource along ONE dimension, and treats every request as
costing the same "1 unit." Neither holds up for `/charges` in a real payments system:

- **One dimension isn't enough.** A per-API-key limit protects fairness between merchants, but says
  nothing about the *aggregate* load hitting whatever's downstream (a real payment processor, a
  card network). A merchant well within their own limit can still be one of many merchants whose
  combined traffic overwhelms that shared downstream system. That needs a **second, independent**
  limit — a global one — checked *in addition to* the per-key one, not instead of it.
- **Not all requests cost the same.** A $5 charge and a $50,000 charge are the same "1 request" to
  a limiter that only counts requests, but they are not the same load on a payment processor, and
  arguably shouldn't consume the same slice of a merchant's budget. Real usage-based APIs (this is
  exactly how LLM providers meter by token count, not request count) charge rate-limit budget
  proportional to actual cost, not a flat 1 per call.

## Decision

**Weighted cost, added only to `GcraLimiter`** (`allowWeighted(key, cost)`, `gcra.lua` extended with
a `cost` argument). The math generalizes cleanly: a cost-`N` request reserves `N` consecutive
`emission_interval` slots instead of 1, and its own admission tolerance shrinks by `(N-1)` slots
versus a plain request (`effective_tolerance = delay_tolerance - (cost-1) * emission_interval` — see
`gcra.lua`'s comments for the full derivation and `gcra.test.ts` for the concurrency proof that this
still holds atomically under weighted load). `allow(key)` is now just `allowWeighted(key, 1)`.
`SlidingWindowLimiter` does **not** get this capability — see Alternatives.

**Multi-dimensional composition at the gateway** (`multiLimitHook.ts`, `preHandlerHookHandler`, not
`onRequest` — costFor typically needs `request.body`, which isn't parsed yet at `onRequest`): checks
an ordered list of `{ name, limiter, keyFor }` dimensions, consuming `cost` on each as it goes, and
stops at the first denial. `/charges` gets two: `per-api-key` (capacity 20, tight) then `global`
(capacity 100, shared by every key, `keyFor: () => "all"`).

**Compensating refund on denial**, not "peek then commit": if a later dimension in the chain denies
the request, every EARLIER dimension that already admitted (and consumed) it gets its cost refunded
via `GcraLimiter.refund()` — implemented as a single atomic `INCRBYFLOAT key -cost*emissionInterval`.
No custom Lua script needed: the stored TAT is just a number, and subtracting a fixed amount from it
commutes correctly with whatever concurrent `allow()` calls do to it in between, because refund never
reads-then-writes the current value — it only ever applies a fixed, atomic delta.

**Response headers reflect the PRIMARY dimension on success, the BLOCKING dimension on denial.**
This fixed a real bug found while writing the first integration test: setting
`X-RateLimit-Remaining` etc. on every dimension checked meant whichever dimension was checked
*last* silently won (Fastify's `reply.header()` replaces, it doesn't accumulate) — a caller would
see the internal global ceiling's numbers instead of their own per-key budget on an ordinary
successful request. The fix: only the first (caller-facing) dimension's numbers are set when every
check passes; the dimension that actually rejects the request sets them on a 429.

**A cost exceeding a dimension's capacity is a `400`, not a `429`.** `allowWeighted()` throws a
`RangeError` synchronously if `cost > capacity` — a request that expensive could never be admitted no
matter how long it waits, so `multiLimitHook` maps that specifically to a client error
(`cost_exceeds_capacity`) instead of a `429`/`Retry-After` that would mislead a caller into retrying
forever.

## Alternatives considered

- **Weighted cost on `SlidingWindowLimiter` too**, for a uniform capability across both limiters.
  Rejected: sliding-window-log's data model is a set of discrete event timestamps; giving one event
  "more weight" doesn't map onto that cleanly without either inserting multiple synthetic entries per
  request (wasteful, and breaks the `remaining` semantics) or switching to a sum-of-costs model that
  is really GCRA's job at that point. More importantly, the routes that use a hard cap (`/login`)
  conceptually don't want weighting — a login attempt is a login attempt. Forcing every `RateLimiter`
  to support a capability only one algorithm can implement well would trade an honest, narrower
  `WeightedRateLimiter` interface for a wider one with a silently-ignored (or runtime-thrown)
  parameter on half its implementers.
- **Peek-then-commit** instead of consume-then-refund: check every dimension read-only first, and
  only write if *all* would pass. Rejected: it just moves the race rather than removing it — a
  concurrent request could consume the budget a peek assumed was free in the gap between the peek and
  the commit, which is the exact class of bug ADR 0001 exists to prevent *within* one limiter, now
  reappearing *across* limiters. Consume-then-refund keeps every individual dimension's own
  check-and-write atomic (nothing new to get wrong there) and accepts a different, bounded trade-off
  instead — see Consequences.
- **A two-phase-commit / distributed-transaction protocol** across dimensions, so the whole
  multi-dimensional check is atomic as a unit. Rejected as overkill for this system: the actual
  failure window (a request momentarily shows as consumed on one dimension between admission and
  refund) is bounded to the duration of one extra Redis round trip and self-corrects immediately —
  building real distributed-transaction machinery to close a gap that small, for a rate limiter where
  slightly-over-admitting under rare concurrent contention is a shrug, not an incident, would be
  solving a problem more expensive than the problem itself.

## Consequences

- The "best-effort, not atomic-across-dimensions" trade-off is real: under specifically adversarial
  concurrent timing, a rejected request could very briefly show as having consumed per-key budget
  before the refund lands a moment later. This is different in kind from ADR 0001–0003's guarantees,
  which hold *exactly*, always, for a single resource — and that difference is the point: not every
  correctness property needs the strongest guarantee available, and pretending otherwise here would
  cost real complexity for no practical benefit.
- `costFor` deriving cost from `request.body` is why `/charges`' hook moved to `preHandler`, while
  `/login`'s stayed at `onRequest` — the two routes now demonstrate both integration points for a
  concrete, load-bearing reason, not arbitrarily.
- A dimension whose `keyFor` returns a constant (the global one) means every caller shares exactly
  one Redis key — a real, deliberate hot key. At the capacities used here that's a non-issue; at very
  high aggregate throughput a single global counter can itself become a bottleneck, which is a
  scaling boundary worth naming even though it isn't a concern yet at this project's scale.
- Same open items as every prior ADR, still deliberately deferred: no fail-open/fail-closed policy
  for a Redis outage (resilience phase), and cost derivation itself isn't validated against the
  handler's own body-shape checks (an invalid/missing `amount` silently falls back to cost=1 rather
  than being rejected before consuming any budget).

## Verification

`gcra.test.ts`'s "weighted cost" suite proves the generalized math directly: a single request can
consume several tokens at once, `remaining` reflects exactly what's left afterward, a cost exceeding
capacity throws instead of hanging, `refund()` gives back precisely what was taken, and a weighted
concurrency test (20 concurrent cost-4 requests against capacity 20) admits exactly 5 — proving
atomicity holds for weighted consumption, not just cost=1. `app.test.ts` proves the composition at
the HTTP level: a request blocked by the global dimension while its own per-key bucket had room
(and, via a follow-up request against a rebuilt app with the SAME per-key limiter, that the refund
actually restored that bucket's capacity — verified through observable API behavior, not by reading
Redis internals or comparing timestamps, which turned out to be an unreliable way to test this, since
elapsed real time across several sequential Redis round trips isn't something a fixed millisecond
margin can safely absorb); a bigger charge consuming proportionally more of the per-key budget than a
smaller one; and a too-large cost rejected with `400`, not `429`. Manually verified end-to-end
against the real running server with `curl`, including watching `X-RateLimit-Remaining` drop by
exactly the weighted cost of each charge.
