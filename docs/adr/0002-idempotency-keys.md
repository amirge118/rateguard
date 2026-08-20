# 0002. Idempotency keys via an atomic claim-then-complete record

Status: Accepted

## Context

Rate limiting (ADR [0001](0001-atomic-sliding-window-rate-limiter.md)) protects against
**volume**: too many distinct requests arriving. It says nothing about **duplication**: the same
logical request being executed more than once. That second failure mode is just as real in a
payments system, and has a completely different root cause: network timeouts.

A client sends "charge this customer $500." The server processes it and the charge succeeds, but
the response is lost on the way back (the connection drops, a proxy times out). From the client's
point of view, the request failed, so a well-behaved HTTP client retries it. Without anything to
stop it, the retry executes the same charge again — the customer is billed twice for one purchase.
Rate limiting would not catch this: the retry is a legitimate, well-under-the-limit request. A
different mechanism is needed for a different problem, though — as with ADR 0001 — the correctness
requirement (no double execution, even under concurrent/rapid retries) is the same.

This is why idempotency keys are the standard companion to rate limiting in every serious payments
API: the client generates one key per *logical* request (not per HTTP attempt) and sends it as a
header; retries of the same logical request reuse the same key.

## Decision

Each idempotent operation is wrapped by `IdempotencyStore.run(key, fingerprint, fn)`
(`src/idempotency/idempotencyStore.ts`), backed by one JSON record per key in Redis and one atomic
claim script (`src/idempotency/idempotency.lua`):

1. **Claim.** A single atomic Lua script checks whether `key` already has a record:
   - No record exists → the script *creates* one (`status: in_progress`) and reports `"new"`, all
     within the same atomic step, so two simultaneous retries can't both see "no record yet."
   - A record exists with a **different fingerprint** → `"conflict"`. The fingerprint is a hash of
     the request's meaningful content (`src/idempotency/fingerprint.ts`); a mismatch means this key
     is being reused for a *different* request, which is a client bug, not a retry, and must not
     silently replay a response for a request that was never actually made.
   - A record exists, same fingerprint, `status: in_progress` → `"in_progress"`: the original
     attempt hasn't finished yet.
   - A record exists, same fingerprint, `status: completed` → `"completed"`, with the cached
     response attached.
2. **Execute or short-circuit**, driven by the claim result:
   - `"new"` → the caller actually runs the operation.
   - `"in_progress"` → throw `IdempotencyInProgressError` immediately; do **not** wait or poll.
   - `"completed"` → return the cached response; the wrapped function is never called.
   - `"conflict"` → throw `IdempotencyConflictError`; the wrapped function is never called.
3. **Resolve the claim** based on how the operation actually finished:
   - Returns normally → the response is cached (`status: completed`) so any future retry with the
     same key+fingerprint replays it instead of re-running the operation.
   - Throws → the record is **deleted**, not cached, so a future retry gets a completely fresh
     attempt. An exception here means "we don't know whether this happened" (a timeout, a crashed
     dependency), not "this definitely failed" — caching it would permanently block a customer's
     legitimate retry behind a transient error.

A definitive business rejection (e.g. "insufficient funds") is therefore expected to be modeled as
a normal **return value** of `fn`, not a thrown exception — that's what makes it get cached and
correctly replayed on retry, matching how production payment APIs behave: a definitive answer is
idempotent too, and retrying it should return the same definitive answer, not attempt the charge
again.

Every claimed record carries a TTL (24h by default) set at claim time, so even a process crash that
never reaches step 3 doesn't permanently strand a key in `in_progress` — it just expires.

## Alternatives considered

- **Rely on rate limiting alone.** Rejected: rate limiting bounds volume, not duplication. A retry
  well within the rate limit sails straight through it while still double-executing the operation.
  These are two different problems and need two different mechanisms — sharing infrastructure
  (Redis, atomic Lua, TTL-based expiry) doesn't make them the same mechanism.

- **Block/wait on `"in_progress"` instead of failing fast.** Considered: instead of immediately
  throwing `IdempotencyInProgressError`, a concurrent retry could poll or subscribe until the
  original attempt finishes, then return its result. Rejected for this phase: it adds real
  complexity (polling/pub-sub, timeout handling for the *wait itself*) for a benefit that's mostly
  about client convenience, not correctness — the client already has to implement retry-with-
  backoff for the "in progress, try again shortly" response, and production idempotency
  implementations (e.g. Stripe's) document exactly this fail-fast-with-409 behavior rather than
  blocking. May be revisited if a concrete use case needs it.

- **Cache the response on any outcome, including thrown errors.** Rejected: caching a transient
  infrastructure failure (timeout, crashed dependency) would mean a customer whose charge attempt
  merely *errored* — through no fault of their own — could never successfully retry that
  idempotency key again until the TTL expires. The distinction between "a normal return value" and
  "a thrown exception" is deliberately used as the signal for "definitive, cacheable outcome" vs.
  "unknown outcome, safe to retry fresh."

- **Compute the fingerprint with plain `JSON.stringify`.** Rejected: object key order isn't
  guaranteed stable across two serializations of what is semantically the same payload, which would
  make logically-identical retries spuriously hit the `"conflict"` path. `fingerprint.ts` sorts
  object keys recursively before hashing so the fingerprint is a function of content only.

## Consequences

- Every idempotency-protected call now costs at least one Redis round trip for the claim, on top of
  whatever the operation itself costs — the same latency trade-off already accepted for rate
  limiting in ADR 0001, now paid twice per protected request (once for the limiter, once for
  idempotency) when both are layered together, as they will be once this reaches the gateway layer
  in phase 4.
- Storage is one small JSON record per **distinct** idempotency key seen within the TTL window, not
  per request attempt — retries of the same key overwrite/reuse the one record, so this doesn't
  grow with retry volume, only with distinct logical operations.
- HTTP-layer concerns — mapping `IdempotencyInProgressError`/`IdempotencyConflictError` to actual
  status codes (409/422), reading the `Idempotency-Key` header, wiring this into request handling —
  are deliberately **not** part of this ADR. `IdempotencyStore` is a standalone primitive, tested
  and proven correct on its own; wiring it into real HTTP request/response handling belongs to the
  phase 4 gateway/middleware layer, so that phase can focus purely on the HTTP contract without
  re-relitigating the correctness of the underlying primitive.
- Like ADR 0001, this ADR does not yet define behavior when Redis itself is unreachable. That
  remains explicitly deferred to the resilience phase for both primitives together, rather than
  solved piecemeal per feature.

## Verification

`src/idempotency/idempotencyStore.test.ts` covers: single execution, cached replay on retry, and
rejection of a payload-mismatched retry. The load-bearing test — mirroring ADR 0001's approach — is
`never runs the operation more than once under real concurrency`: it fires 20 concurrent retries of
the same logical request at the same instant and asserts the wrapped operation executed exactly
once, with the other 19 failing fast as `IdempotencyInProgressError`. `fingerprint.test.ts` verifies
the fingerprint is stable across key-ordering differences and sensitive to actual content changes.
