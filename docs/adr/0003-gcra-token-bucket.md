# 0003. GCRA as the token-bucket implementation

Status: Accepted

## Context

The sliding-window-log limiter (ADR [0001](0001-atomic-sliding-window-rate-limiter.md)) enforces a
hard, uniform cap: once the limit is hit, every request is rejected until the window slides open
again. That's the right shape for some things — a login/OTP attempt limiter, for instance, where
"exactly N attempts in T seconds, no more, ever" is the point.

It's the wrong shape for a lot of real API traffic. A legitimate client that's idle for a while and
then needs to send a short burst — a mobile app reconnecting after being backgrounded, a batch job
kicking off, a dashboard loading a handful of widgets on page load — gets throttled by the hard cap
exactly the same as an attacker would, even though bursty-then-idle is completely normal usage. What
production API gateways (and payment APIs) actually want is: allow a **bounded** burst above the
steady-state rate, then settle back to a steady drip — not an all-or-nothing wall.

That's a token bucket: a bucket with `capacity` tokens, refilling at a steady rate, each request
costs one token, request succeeds only if a token is available. The question this ADR answers is
*how* to implement one correctly and efficiently on Redis.

## Decision

Implement the token bucket via **GCRA (Generic Cell Rate Algorithm)** — the same algorithm behind
Redis's own `redis-cell` module and Kong's rate-limiting plugin — as a single atomic Lua script
(`src/limiters/gcra.lua`), storing exactly **one value per key**: a "theoretical arrival time" (TAT)
timestamp, instead of an explicit token count.

The model: each admitted request occupies a virtual "slot" of length `emission_interval` (the time
to earn one token at the steady rate) on a timeline that can't start before `now`. `tat` marks the
end of the last occupied slot. A request is admitted if the wait it would incur — `tat - now`,
floored at zero — doesn't exceed a `delay_tolerance` budget sized to let exactly `capacity` requests
through back-to-back from an idle bucket. This is mathematically equivalent to a real token bucket
of the same capacity and refill rate — see the worked derivation and trace in `gcra.lua`'s comments
— just computed as one comparison against one stored number instead of tracking a fractional token
count that has to be recomputed against elapsed time on every check.

TypeScript wraps this exactly like ADR 0001's limiter — `defineCommand` for automatic
`EVALSHA`/`EVAL` handling (`src/limiters/gcra.ts`).

## Alternatives considered

- **A literal token bucket**: store a floating-point token count and a last-refill timestamp;
  on each check, compute elapsed time, add `elapsed × rate` tokens (capped at `capacity`), then
  spend one if available. Rejected: this needs the *same* atomicity guarantee as GCRA (read-compute-
  write must be one Lua script, for the same check-then-act reasons as ADR 0001), so it isn't
  simpler to implement correctly — it's only more intuitive to *describe*. It also means storing and
  reasoning about floating-point token counts that drift with repeated small time deltas, where GCRA
  needs no float-accumulation logic at all: the stored TAT is always an exact, derivable value.

- **Reuse the sliding-window-counter approximation** (weighted blend of two fixed windows, deferred
  in ADR 0001) and just widen the window. Rejected: it can approximate a *rate*, but it has no
  concept of a deliberate, bounded burst allowance separate from the rate — burst tolerance and
  steady-state rate are two different knobs GCRA exposes explicitly (`capacity` vs.
  `refillTokens`/`refillIntervalMs`), and conflating them back into "just a bigger window" loses that
  distinction entirely.

- **Use `redis-cell`'s `CL.THROTTLE` command directly** instead of a hand-written Lua script.
  `redis-cell` is a real Redis module (written in Rust) implementing this exact algorithm natively,
  and is almost certainly faster than an equivalent Lua script at very high request rates. Deferred,
  not rejected: it requires loading a non-default Redis module, which is an infrastructure
  dependency beyond stock Redis — reasonable for a production deployment, but it would have hidden
  the actual GCRA mechanics behind an opaque command for a project whose explicit goal is
  understanding *how* this works, not just calling something that already works. Flagged as a
  natural swap-in for the phase 9 bonus round, once the hand-rolled version is understood and
  trusted as a baseline to compare it against.

## Consequences

- **Storage is O(1) per key** — a real efficiency win over the sliding-window-log limiter's O(limit)
  sorted set, at the cost of losing exact historical request timestamps (GCRA only ever needs to
  know "when would the bucket be idle," not "exactly which past requests happened when").
- **Two independent knobs instead of one**: `capacity` (burst allowance) and `refillTokens`/
  `refillIntervalMs` (steady-state rate) are configured separately, which is more expressive than
  ADR 0001's single `limit`/`windowMs` pair, but also a slightly larger API surface to get wrong —
  e.g. a `capacity` of 1 degenerates GCRA into a strict, burst-free rate limiter, which is worth
  knowing rather than discovering by surprise.
- Same open gaps as ADR 0001 and ADR 0002, deliberately not solved here either: no fail-closed/
  fail-open policy yet for when Redis itself is unreachable (still deferred to the resilience
  phase), and no HTTP-layer wiring (still deferred to the phase 4 gateway layer).
- Choosing between "hard cap" (ADR 0001) and "bounded burst" (this ADR) is now a real per-endpoint
  design decision the gateway layer will have to make explicitly in phase 4 — e.g. a login-attempt
  limiter almost certainly wants the sliding-window-log's hard cap, while a general API-traffic
  limiter almost certainly wants GCRA's burst tolerance. Having both implementations, built on the
  same atomic-Lua-script pattern, makes that an intentional choice per use case instead of a
  one-size-fits-all default.

## Verification

`src/limiters/gcra.test.ts` covers: a full burst admitted up to `capacity`, the request immediately
after the burst denied, `remaining` decreasing exactly as expected across a burst (2, 1, 0 for
`capacity=3`), and — the test that actually demonstrates the point of this ADR — a burst getting
exhausted, then exactly one more request being admitted after waiting for exactly one
`emission_interval`, with the very next request denied again (proving the bucket refills
incrementally, not all-at-once like a sliding window's full-window reset). The concurrency test
mirrors ADR 0001's and ADR 0002's: 50 concurrent requests against `capacity=10` admit exactly 10,
proving the single-value read-decide-write is atomic under real concurrent load.
