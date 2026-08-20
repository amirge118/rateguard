import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import type { IdempotencyStore } from "../../idempotency/idempotencyStore.js";
import { withIdempotency } from "../idempotencyHelper.js";

export interface ChargeRequestBody {
  customerId: string;
  amount: number;
}

export interface ChargeResult {
  chargeId: string;
  customerId: string;
  amount: number;
}

export type ChargeProcessor = (body: ChargeRequestBody) => Promise<ChargeResult>;

/**
 * The "real" charge processor for the running app — a counter standing in
 * for an actual payment-provider call. Kept as a factory (not a bare module
 * counter) so tests can inject their own processor instead of sharing
 * mutable state with whatever else imported this module.
 */
export function createDefaultChargeProcessor(): ChargeProcessor {
  let counter = 0;
  return async (body) => {
    counter += 1;
    return { chargeId: `ch_${counter}`, customerId: body.customerId, amount: body.amount };
  };
}

/**
 * POST /charges — the endpoint that ties every phase together: a
 * multi-dimensional, weighted-cost GCRA check (per-API-key AND global, ADR
 * 0005) at the door, and Idempotency-Key protection around the actual
 * charge so a client's retry after a dropped response can't double-charge
 * anyone.
 *
 * The rate-limit hook here is a `preHandler`, not `onRequest` (contrast
 * with /login's rateLimitHook) — see multiLimitHook.ts for why weighted
 * cost forces that.
 */
export function registerChargesRoute(
  fastify: FastifyInstance,
  idempotencyStore: IdempotencyStore,
  rateLimitHook: preHandlerHookHandler,
  processCharge: ChargeProcessor = createDefaultChargeProcessor(),
): void {
  fastify.post<{ Body: ChargeRequestBody }>(
    "/charges",
    { preHandler: rateLimitHook },
    async (request, reply) => {
      const { customerId, amount } = request.body ?? {};

      if (!customerId || typeof amount !== "number" || amount <= 0) {
        reply.code(400).send({
          error: "invalid_request",
          message: "customerId and a positive numeric amount are required.",
        });
        return;
      }

      await withIdempotency(idempotencyStore, request, reply, async () => {
        const charge = await processCharge({ customerId, amount });
        return { statusCode: 201, body: charge };
      });
    },
  );
}
