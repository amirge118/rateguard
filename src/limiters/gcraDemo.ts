import { createRedisClient } from "../redis/client.js";
import { GcraLimiter } from "./gcra.js";

/**
 * Console demo highlighting the actual behavioral difference from the
 * sliding-window limiter: capacity=5, refilling 1 token every 400ms. A
 * burst instantly consumes all 5, but afterwards requests trickle back in
 * one at a time on their own schedule — no need to wait for a whole window
 * to elapse before ANY request is admitted again.
 */
async function main() {
  const redis = createRedisClient();
  // Prefixed distinctly from SlidingWindowLimiter's "demo:sliding-window"
  // (see the comment in src/demo.ts) -- the two limiters store fundamentally
  // different Redis data types (a sorted set vs. a plain string) under
  // their key, so sharing a raw key across them isn't just a "wrong demo
  // data" bug, it's a `WRONGTYPE` error waiting to happen.
  const limiter = new GcraLimiter(redis, 5, 1, 400, "demo:gcra");
  const key = "demo-user";

  console.log("RateGuard demo — GCRA: capacity=5, refilling 1 token / 400ms\n");

  console.log("Burst of 8 requests fired back-to-back:");
  for (let i = 1; i <= 8; i++) {
    const decision = await limiter.allow(key);
    const status = decision.allowed ? "ALLOWED" : "BLOCKED";
    console.log(`  request #${i}: ${status.padEnd(7)} remaining=${decision.remaining}`);
  }

  console.log("\nWaiting 450ms for exactly ONE token to refill (not a whole window)...\n");
  await new Promise((resolve) => setTimeout(resolve, 450));

  const afterOneRefill = await limiter.allow(key);
  console.log(
    `request #9 (after 450ms): ${afterOneRefill.allowed ? "ALLOWED" : "BLOCKED"} ` +
      `remaining=${afterOneRefill.remaining}`,
  );

  const immediatelyAfter = await limiter.allow(key);
  console.log(
    `request #10 (immediately after): ${immediatelyAfter.allowed ? "ALLOWED" : "BLOCKED"} ` +
      "(the bucket did NOT fully reset -- only the one token that refilled got consumed)",
  );

  await redis.quit();
}

main().catch((err) => {
  console.error("demo failed:", err);
  process.exit(1);
});
