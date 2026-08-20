import { randomUUID } from "node:crypto";
import { createRedisClient } from "../redis/client.js";
import { CircuitBreaker } from "../resilience/circuitBreaker.js";
import { computeFingerprint } from "./fingerprint.js";
import { IdempotencyConflictError, IdempotencyStore } from "./idempotencyStore.js";

/**
 * Simulates the exact scenario Idempotency-Keys exist for: a client sends a
 * "charge a customer" request, the response is lost to a network blip, and
 * the client's HTTP library retries with the SAME Idempotency-Key. Without
 * this pattern, that retry would charge the customer twice.
 */
let chargeCount = 0;
async function chargeCustomer(amount: number): Promise<{ chargeId: string; amount: number }> {
  chargeCount += 1;
  console.log(`  -> actually charging the customer $${amount} (charge attempt #${chargeCount})`);
  return { chargeId: `ch_${chargeCount}`, amount };
}

async function main() {
  const redis = createRedisClient();
  const circuitBreaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 5000 });
  const store = new IdempotencyStore(redis, circuitBreaker, "demo-idempotency");

  // A real client generates ONE idempotency key per logical request and reuses
  // it only for retries of that same request — never across separate runs of
  // this demo. `randomUUID()` keeps each `npm run demo:idempotency` a clean,
  // fresh scenario instead of silently replaying a completed record left over
  // in Redis from a previous run (the store's TTL is a realistic 24h, so a
  // hardcoded key here would keep hitting the cache long after the process
  // that "made" the original request has exited).
  const idempotencyKey = `req_${randomUUID()}`;
  const payload = { customerId: "cus_1", amount: 500 };
  const fingerprint = computeFingerprint(payload);

  console.log("RateGuard demo — Idempotency Keys\n");

  console.log("Attempt #1: client sends the charge request.");
  const first = await store.run(idempotencyKey, fingerprint, () => chargeCustomer(payload.amount));
  console.log(`  <- response: ${JSON.stringify(first)}\n`);

  console.log("Attempt #2: response got lost, client's HTTP client retries automatically,");
  console.log("            same Idempotency-Key, same payload:");
  const retry = await store.run(idempotencyKey, fingerprint, () => chargeCustomer(payload.amount));
  console.log(`  <- response: ${JSON.stringify(retry)} (cached — chargeCustomer was NOT called again)\n`);

  console.log(`Total real charges executed: ${chargeCount} (must be 1, not 2)\n`);

  console.log("Attempt #3: a bug reuses the same Idempotency-Key for a DIFFERENT payload:");
  try {
    await store.run(idempotencyKey, computeFingerprint({ ...payload, amount: 999 }), () =>
      chargeCustomer(999),
    );
  } catch (err) {
    if (err instanceof IdempotencyConflictError) {
      console.log(`  <- rejected as expected: ${err.message}\n`);
    } else {
      throw err;
    }
  }

  await redis.quit();
}

main().catch((err) => {
  console.error("demo failed:", err);
  process.exit(1);
});
