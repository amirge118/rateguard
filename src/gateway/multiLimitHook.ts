import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";
import { isWeightedRateLimiter, type RateLimitDecision, type RateLimiter } from "../limiters/types.js";
import { CircuitBreaker } from "../resilience/circuitBreaker.js";
import type { ResiliencePolicy } from "../resilience/policy.js";
import { rateLimitDecisions } from "../observability/metrics.js";

export interface RateLimitDimension {
  /** Identifies which dimension actually gated the request, in logs and the 429 body. */
  name: string;
  limiter: RateLimiter;
  keyFor: (request: FastifyRequest) => string;
}

export interface MultiLimitHookOptions {
  dimensions: RateLimitDimension[];
  /** How many tokens this request costs on EVERY dimension. Defaults to 1 (works with non-weighted limiters too). */
  costFor?: (request: FastifyRequest) => number;
  circuitBreaker: CircuitBreaker;
  /** What to do when ANY dimension's check can't be reached — see ADR 0006. Required: no silent default. */
  onDependencyFailure: ResiliencePolicy;
  /** Route label attached to metrics (ADR 0007) — e.g. "/charges". Explicit, not inferred from Fastify internals. */
  route: string;
}

/**
 * Builds a Fastify `preHandler` hook — NOT `onRequest`, unlike
 * rateLimitHook.ts — that checks a request against several RateLimiter
 * dimensions in order (e.g. per-API-key AND global), consuming budget as it
 * goes, and denies with 429 the moment any single dimension rejects it.
 *
 * Why `preHandler` and not `onRequest`: `costFor` (see ADR 0005) typically
 * needs `request.body` to compute a weighted cost -- e.g. a charge's dollar
 * amount -- and Fastify hasn't parsed the body yet at `onRequest`. Simple,
 * unweighted gating (rateLimitHook.ts, /login) has no such dependency and
 * stays at `onRequest` to reject as early as possible; this hook trades
 * that small head start for the ability to see the body.
 *
 * Why compensate on denial instead of a "peek first, commit only if
 * everything passes" design: peeking without committing reopens a
 * TOCTOU-like gap of its own -- a concurrent request could consume the
 * budget a peek assumed was free before this request gets to commit.
 * Consuming optimistically and refunding on failure keeps every INDIVIDUAL
 * dimension's own check atomic (nothing new added there), at the cost of a
 * small, self-correcting window where a request that ultimately gets
 * rejected briefly shows as having consumed budget on earlier dimensions.
 * See ADR 0005 for the full reasoning and the alternative considered.
 *
 * `onDependencyFailure` (ADR 0006) applies uniformly to every dimension in
 * this hook: for `/charges` both dimensions fail closed, deliberately —
 * see the ADR for why a payments endpoint doesn't get the fail-open option
 * `/login` does.
 */
export function createMultiLimitHook({
  dimensions,
  costFor,
  circuitBreaker,
  onDependencyFailure,
  route,
}: MultiLimitHookOptions): preHandlerHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const cost = costFor ? costFor(request) : 1;
    const consumed: Array<{ dimension: RateLimitDimension; key: string }> = [];

    for (const [index, dimension] of dimensions.entries()) {
      const key = dimension.keyFor(request);
      let decision;
      try {
        decision = await circuitBreaker.execute(() =>
          isWeightedRateLimiter(dimension.limiter)
            ? dimension.limiter.allowWeighted(key, cost)
            : dimension.limiter.allow(key),
        );
      } catch (err) {
        if (err instanceof RangeError) {
          // cost > this dimension's capacity: no amount of waiting would
          // ever admit this request, so it's a client error (400), not a
          // rate-limit rejection (429) -- retrying later can't help. This
          // is a genuine input-validation failure, not a dependency
          // failure, so it's handled the same regardless of policy.
          rateLimitDecisions.inc({ route, dimension: dimension.name, outcome: "invalid_cost" });
          await refundAll(consumed, cost);
          reply.code(400).send({
            error: "cost_exceeds_capacity",
            dimension: dimension.name,
            message: err.message,
          });
          return;
        }

        // The dependency itself is unreachable (or its circuit is open).
        if (onDependencyFailure === "fail-open") {
          rateLimitDecisions.inc({ route, dimension: dimension.name, outcome: "degraded" });
          reply.header("X-RateGuard-Degraded", `rate-limit-unavailable:${dimension.name}`);
          return; // let the request proceed unchecked past every remaining dimension too
        }
        rateLimitDecisions.inc({ route, dimension: dimension.name, outcome: "unavailable" });
        await refundAll(consumed, cost);
        reply.header("Retry-After", "5");
        reply.code(503).send({
          error: "rate_limit_unavailable",
          dimension: dimension.name,
          message: "Unable to verify the rate limit right now; refusing the request rather than risk exceeding it.",
        });
        return;
      }

      if (!decision.allowed) {
        // On denial, the headers report the dimension that ACTUALLY
        // blocked this request -- that's the one whose numbers matter,
        // even if an earlier dimension's headers were already staged below.
        rateLimitDecisions.inc({ route, dimension: dimension.name, outcome: "blocked" });
        setRateLimitHeaders(reply, dimension, decision);
        await refundAll(consumed, cost);

        const retryAfterSeconds = Math.max(1, Math.ceil((decision.resetAt - Date.now()) / 1000));
        reply.header("Retry-After", retryAfterSeconds);
        reply.code(429).send({
          error: "rate_limited",
          dimension: dimension.name,
          message: `Too many requests (${dimension.name} limit). Retry after the indicated delay.`,
        });
        return;
      }

      rateLimitDecisions.inc({ route, dimension: dimension.name, outcome: "allowed" });

      if (index === 0) {
        // On a successful response, only the FIRST (primary, caller-facing)
        // dimension's numbers are reported -- e.g. the caller's own
        // per-API-key budget, not an internal "global" ceiling they don't
        // control and usually shouldn't even know exists. Setting the
        // header on every dimension in turn would leave whichever one was
        // checked LAST silently overwriting the others (reply.header()
        // replaces, it doesn't accumulate) -- see ADR 0005.
        setRateLimitHeaders(reply, dimension, decision);
      }

      consumed.push({ dimension, key });
    }
  };
}

function setRateLimitHeaders(
  reply: FastifyReply,
  dimension: RateLimitDimension,
  decision: RateLimitDecision,
): void {
  reply.header("X-RateLimit-Limit", dimension.limiter.limit);
  reply.header("X-RateLimit-Remaining", decision.remaining);
  reply.header("X-RateLimit-Reset", Math.ceil(decision.resetAt / 1000));
}

/**
 * Best-effort: if Redis just became unreachable, a refund call can fail
 * too. There is no further fallback for a failed refund -- the request is
 * already being rejected either way, and swallowing the refund's own error
 * here just means the earlier dimension's consumption isn't undone this
 * time (it will still expire via its own TTL). Letting a refund failure
 * crash the response instead would be strictly worse.
 */
async function refundAll(
  consumed: Array<{ dimension: RateLimitDimension; key: string }>,
  cost: number,
): Promise<void> {
  await Promise.allSettled(
    consumed.map(({ dimension, key }) =>
      isWeightedRateLimiter(dimension.limiter) ? dimension.limiter.refund(key, cost) : undefined,
    ),
  );
}
