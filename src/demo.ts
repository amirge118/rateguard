import { createRedisClient } from "./redis/client.js";
import { SlidingWindowLimiter } from "./limiters/slidingWindow.js";

/**
 * Small console demo: fire requests at a limiter with limit=5 / window=2s
 * and watch admit/block decisions happen in real time, including the
 * window sliding open again once old entries age out.
 */
async function main() {
  const redis = createRedisClient();
  // A distinct prefix per limiter *implementation*, not just per demo
  // script, matters here: SlidingWindowLimiter stores a Redis sorted set
  // under its key, while GcraLimiter (gcraDemo.ts) stores a plain string
  // under its. Two limiters sharing a raw key like "demo-user" without a
  // disambiguating prefix would collide on the SAME Redis key holding two
  // incompatible data types -- and it would show up as a `WRONGTYPE` error
  // the moment both ran against a still-live key, not as a design-time type
  // error.
  const limiter = new SlidingWindowLimiter(redis, 5, 2000, "demo:sliding-window");
  const key = "demo-user";

  console.log("RateGuard demo — limit=5 requests / 2000ms window\n");

  for (let i = 1; i <= 8; i++) {
    const decision = await limiter.allow(key);
    const status = decision.allowed ? "ALLOWED" : "BLOCKED";
    const resetInMs = decision.resetAt - Date.now();
    console.log(
      `request #${i}: ${status.padEnd(7)} remaining=${decision.remaining} ` +
        `resetIn=${resetInMs}ms`,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  console.log("\nwaiting 2s for the window to slide...\n");
  await new Promise((resolve) => setTimeout(resolve, 2000));

  const after = await limiter.allow(key);
  console.log(
    `request #9 (after wait): ${after.allowed ? "ALLOWED" : "BLOCKED"} ` +
      `remaining=${after.remaining}`,
  );

  await redis.quit();
}

main().catch((err) => {
  console.error("demo failed:", err);
  process.exit(1);
});
