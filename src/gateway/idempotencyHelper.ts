import type { FastifyReply, FastifyRequest } from "fastify";
import { computeFingerprint } from "../idempotency/fingerprint.js";
import {
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyStore,
} from "../idempotency/idempotencyStore.js";
import { idempotencyOutcomes } from "../observability/metrics.js";

export interface IdempotentResponse {
  statusCode: number;
  body: unknown;
}

/**
 * Wraps a route handler's business logic with idempotency-key protection
 * and sends the HTTP response itself — for both a freshly computed result
 * AND a cached replay, so "how does a stored/fresh result become an HTTP
 * response" lives in exactly one place.
 *
 * This is deliberately NOT a Fastify hook, unlike rate limiting
 * (rateLimitHook.ts). Rate limiting is a yes/no gate that has to run
 * *before* the handler. Idempotency has to *wrap the handler's execution
 * itself* (claim -> run the real work -> complete/release) — trying to
 * split that across a `preHandler` hook and the route handler would put the
 * claim and the execution in two different Fastify lifecycle stages with
 * nothing tying them together, reopening exactly the kind of gap
 * ADR 0002 exists to close.
 *
 * Unlike rateLimitHook.ts / multiLimitHook.ts, there is NO fail-open option
 * here (ADR 0006): if the idempotency check can't be verified — the store's
 * internal CircuitBreaker is open, or Redis is otherwise unreachable —
 * running `fn` anyway would defeat the entire reason this primitive exists.
 * Rate limiting fails open on some routes because the cost of being
 * slightly too permissive for a few seconds is low; here the cost is a
 * real duplicate charge, so this always fails closed.
 */
export async function withIdempotency(
  store: IdempotencyStore,
  request: FastifyRequest,
  reply: FastifyReply,
  fn: () => Promise<IdempotentResponse>,
): Promise<void> {
  const header = request.headers["idempotency-key"];
  const idempotencyKey = Array.isArray(header) ? header[0] : header;

  if (!idempotencyKey) {
    idempotencyOutcomes.inc({ outcome: "key_required" });
    reply.code(400).send({
      error: "idempotency_key_required",
      message: "This endpoint requires an Idempotency-Key header.",
    });
    return;
  }

  // The fingerprint covers method + path + body: reusing this Idempotency-Key
  // for a different request (wrong body, or even a different route) must be
  // treated as a conflict, not a cache hit for the wrong operation.
  const fingerprint = computeFingerprint({
    method: request.method,
    url: request.url,
    body: request.body,
  });

  try {
    const result = await store.run(idempotencyKey, fingerprint, fn);
    reply.code(result.statusCode).send(result.body);
  } catch (err) {
    if (err instanceof IdempotencyInProgressError) {
      reply.header("Retry-After", "1");
      reply.code(409).send({ error: "request_in_progress", message: err.message });
      return;
    }
    if (err instanceof IdempotencyConflictError) {
      reply.code(422).send({ error: "idempotency_key_conflict", message: err.message });
      return;
    }
    // Anything else means the idempotency check itself couldn't be
    // verified right now (the store's CircuitBreaker is open, or Redis
    // failed some other way). Always fail closed here -- see the
    // class-level comment above.
    idempotencyOutcomes.inc({ outcome: "unavailable" });
    reply.header("Retry-After", "5");
    reply.code(503).send({
      error: "idempotency_check_unavailable",
      message: "Unable to verify this request hasn't already been processed; refusing rather than risk running it twice.",
    });
  }
}
