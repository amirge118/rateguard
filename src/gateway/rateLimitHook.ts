import type { FastifyReply, FastifyRequest, onRequestHookHandler } from "fastify";
import type { RateLimiter } from "../limiters/types.js";
import { CircuitBreaker } from "../resilience/circuitBreaker.js";
import type { ResiliencePolicy } from "../resilience/policy.js";
import { rateLimitDecisions } from "../observability/metrics.js";

export interface RateLimitHookOptions {
  limiter: RateLimiter;
  /** Derives the rate-limit key from the incoming request — e.g. per-IP for /login, per-API-key for /charges. */
  keyFor: (request: FastifyRequest) => string;
  circuitBreaker: CircuitBreaker;
  /** What to do when the limiter itself can't be reached — see ADR 0006. Required: no silent default. */
  onDependencyFailure: ResiliencePolicy;
  /** Route label attached to metrics (ADR 0007) — e.g. "/login". Explicit, not inferred from Fastify internals. */
  route: string;
}

/**
 * Builds a Fastify `onRequest` hook that gates a route behind a
 * RateLimiter, and attaches the standard rate-limit response contract:
 * `X-RateLimit-Limit` / `X-RateLimit-Remaining` / `X-RateLimit-Reset` on
 * every response, plus `Retry-After` and a 429 body when denied.
 *
 * This runs as an `onRequest` hook — the earliest Fastify lifecycle point —
 * deliberately: it's a pure "should this request even proceed?" gate with
 * no dependency on the parsed body, so there's no reason to do any request
 * processing before potentially rejecting it. Idempotency (idempotencyHelper.ts)
 * is a different shape of problem and is NOT implemented as a hook — see
 * that file's comment for why.
 *
 * `onDependencyFailure` decides what happens when the limiter call itself
 * throws (Redis unreachable) or the circuit is open (CircuitOpenError,
 * which is just a subclass of Error and needs no special-casing here — the
 * hook doesn't care WHY it can't get an answer, only that it can't):
 * - "fail-open": let the request through, but say so via
 *   `X-RateGuard-Degraded` — a silent fail-open is an invisible capacity
 *   decision nobody could audit later.
 * - "fail-closed": refuse with `503` rather than admit a request whose
 *   limit couldn't be verified.
 */
export function createRateLimitHook({
  limiter,
  keyFor,
  circuitBreaker,
  onDependencyFailure,
  route,
}: RateLimitHookOptions): onRequestHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const key = keyFor(request);

    let decision;
    try {
      decision = await circuitBreaker.execute(() => limiter.allow(key));
    } catch {
      if (onDependencyFailure === "fail-open") {
        rateLimitDecisions.inc({ route, dimension: "primary", outcome: "degraded" });
        reply.header("X-RateGuard-Degraded", "rate-limit-unavailable");
        return;
      }
      rateLimitDecisions.inc({ route, dimension: "primary", outcome: "unavailable" });
      reply.header("Retry-After", "5");
      reply.code(503).send({
        error: "rate_limit_unavailable",
        message: "Unable to verify the rate limit right now; refusing the request rather than risk exceeding it.",
      });
      return;
    }

    reply.header("X-RateLimit-Limit", limiter.limit);
    reply.header("X-RateLimit-Remaining", decision.remaining);
    reply.header("X-RateLimit-Reset", Math.ceil(decision.resetAt / 1000));

    if (!decision.allowed) {
      rateLimitDecisions.inc({ route, dimension: "primary", outcome: "blocked" });
      const retryAfterSeconds = Math.max(1, Math.ceil((decision.resetAt - Date.now()) / 1000));
      reply.header("Retry-After", retryAfterSeconds);
      reply.code(429).send({
        error: "rate_limited",
        message: "Too many requests. Retry after the indicated delay.",
      });
      return;
    }

    rateLimitDecisions.inc({ route, dimension: "primary", outcome: "allowed" });
  };
}
