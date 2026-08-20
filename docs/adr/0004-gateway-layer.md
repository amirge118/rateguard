# 0004. Gateway layer: hooks for rate limiting, a wrapper for idempotency

Status: Accepted

## Context

ADRs 0001–0003 built three correct, independently-tested primitives: a hard-cap limiter, an
idempotency store, and a burst-tolerant limiter. None of them are reachable over HTTP yet. This ADR
covers wiring them into an actual API — the standard response contract clients expect from a rate
limiter (`429`, `Retry-After`, `X-RateLimit-*`), and, just as importantly, *where in the request
lifecycle* each primitive belongs.

## Decision

**Fastify** as the HTTP framework (`src/gateway/app.ts`), built as a factory (`buildApp(redis,
options)`) that returns an unstarted instance — `.inject()` drives full request/response cycles
in-process for tests (`app.test.ts`) without a real socket; `server.ts` is the only place that
actually calls `.listen()`.

**Rate limiting is a Fastify `onRequest` hook** (`rateLimitHook.ts`). It's a pure yes/no gate that
doesn't need the parsed body, so it runs at the earliest possible lifecycle point, attaches
`X-RateLimit-Limit`/`Remaining`/`Reset` to every response, and — on denial — `Retry-After` plus a
`429`. Both limiters (`SlidingWindowLimiter`, `GcraLimiter`) were retrofitted to implement one
shared `RateLimiter` interface (`src/limiters/types.ts`) specifically so this hook can drive either
one identically without knowing which algorithm is behind a given route.

**Idempotency is NOT a hook — it's a wrapper around the handler's business logic**
(`withIdempotency()` in `idempotencyHelper.ts`). Rate limiting only ever needs to answer "should
this proceed?" before anything runs. Idempotency has to *surround* the actual execution: claim,
then run the real work, then complete-or-release, exactly as designed in ADR 0002. Splitting that
across a `preHandler` hook (claim) and the route handler (execute, complete) would put the claim and
the execution in two different Fastify lifecycle stages with nothing atomic tying them together —
reopening the exact gap ADR 0002's atomic claim script exists to close. `withIdempotency` also owns
turning a fresh-or-cached result into the actual HTTP response (`reply.code(...).send(...)`), so
"how does a stored result become a response" lives in exactly one place regardless of whether it was
just computed or replayed.

**Per-endpoint algorithm and key choice**, demonstrating the decision flagged as deferred in ADR
0003's Consequences:
- `POST /login`: `SlidingWindowLimiter`, keyed **per IP**. An auth endpoint wants a hard cap — no
  burst tolerance for credential-guessing traffic.
- `POST /charges`: `GcraLimiter`, keyed **per API key** (falling back to IP if absent). Payment APIs
  rate-limit per merchant, not per IP, because unrelated integrations often share infrastructure
  (NAT, a shared proxy); GCRA's burst tolerance keeps a legitimate integration's traffic spike from
  being throttled like an attack would be.

**Dependency injection for testability**: `buildApp` accepts optional overrides for both limiters
and the charge processor. Production code gets sane defaults; tests inject a tiny-capacity,
long-interval `GcraLimiter` for a 429 test (reusing the `SAFE_REFILL_INTERVAL_MS` reasoning from
ADR 0003 to avoid timing flakiness) and a `vi.fn()`-wrapped charge processor to assert it was called
exactly once across a retried request — the same technique ADR 0002's tests used, now proven through
the full HTTP stack instead of just the store in isolation.

## Alternatives considered

- **Idempotency as a `preHandler` hook.** Rejected for the atomicity reason above: it would decouple
  "claim" from "execute and complete," which is precisely the coupling ADR 0002 was built to
  guarantee.
- **A generic "protect this route" plugin combining both concerns into one call.** Considered, but
  rate limiting and idempotency have genuinely different shapes (gate vs. wrapper) and different
  route requirements (`/login` needs only the former). Forcing them into one abstraction would hide
  that distinction instead of making it explicit — keeping them as two separate, composable pieces
  documents the difference rather than papering over it.
- **Rate-limiting only after idempotency's cache check**, so a cached replay wouldn't "cost" against
  the rate limit. Rejected: the hook runs first by construction (`onRequest` fires before the
  handler that calls `withIdempotency` at all), which means every request — including idempotent
  retries and payload-conflict rejections — counts against the caller's rate limit. This is
  intentional, not an oversight: it matches how production rate limiters actually behave (they
  meter *requests*, not *novel executions*), and a client that's aggressively retrying the same
  idempotency key is still real load on the gateway that a rate limit should account for.

## Consequences

- The two primitives are composed per-route, explicitly, rather than globally — `/health` has
  neither, `/login` has only rate limiting, `/charges` has both. That's the point: not every route
  needs both protections, and ADR 0003 already flagged this as a decision that shouldn't default to
  "the same thing everywhere."
- `/login`'s "always return 401" and `createDefaultChargeProcessor`'s in-memory counter are
  explicitly stand-ins — there's no real auth or payment provider here, deliberately, to keep the
  focus on the gateway mechanics rather than a fake domain model growing its own complexity.
- Still explicitly open, same as every prior ADR: no fail-open/fail-closed policy for what happens
  if Redis itself is unreachable mid-request (deferred to the resilience phase) — right now an
  unreachable Redis surfaces as an unhandled rejection inside the hook/wrapper, not a deliberate
  choice.

## Verification

`src/gateway/app.test.ts` drives the full app through Fastify's `.inject()`: `/health` responds
without touching Redis at all; `/login` admits exactly 5 requests per IP and 429s the 6th, with
independent IPs tracked separately; `/charges` rejects a missing `Idempotency-Key` (400) and an
invalid body (400) before ever touching the idempotency store, processes a valid charge (201),
replays a retried request's cached response without re-invoking the charge processor (asserted via
a `vi.fn()` spy), rejects a reused key with a different body (422), and 429s once a dedicated
small-capacity `GcraLimiter` is exhausted. Manually verified end-to-end against the real running
server (`npm run gateway`) with `curl`, including confirming the GCRA key's TTL actually expires
from Redis once it can no longer matter, exactly as ADR 0003 describes.
