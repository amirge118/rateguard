/**
 * What to do when a dependency (Redis, via a CircuitBreaker) can't be
 * reached or its circuit is open — i.e. when a rate-limit or idempotency
 * check genuinely cannot be answered right now, not when it answers "no."
 *
 * This is a business decision, not a technical default, and it is NOT the
 * same choice for every route — see ADR 0006 for why /login and /charges
 * are deliberately configured differently, and why idempotency specifically
 * never gets "fail-open" as an option at all.
 */
export type ResiliencePolicy = "fail-open" | "fail-closed";
