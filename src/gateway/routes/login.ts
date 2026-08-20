import type { FastifyInstance, onRequestHookHandler } from "fastify";

/**
 * A deliberately minimal login endpoint — it exists to demonstrate a HARD
 * CAP (SlidingWindowLimiter) protecting an auth-style endpoint per-IP, not
 * to be a real authentication implementation. Every request "fails" with
 * 401; the point is watching the rate limiter, not the (nonexistent)
 * credential check.
 */
export function registerLoginRoute(
  fastify: FastifyInstance,
  rateLimitHook: onRequestHookHandler,
): void {
  fastify.post("/login", { onRequest: rateLimitHook }, async (_request, reply) => {
    reply.code(401).send({ error: "invalid_credentials" });
  });
}
