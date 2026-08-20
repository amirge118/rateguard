import { randomUUID } from "node:crypto";
import { createRedisClient } from "../redis/client.js";
import { createTestRedisCellClient } from "../testUtils/testRedisCell.js";
import { GcraLimiter } from "../limiters/gcra.js";
import { RedisCellLimiter } from "../limiters/redisCell.js";
import type { WeightedRateLimiter } from "../limiters/types.js";

/**
 * Benchmarks our hand-rolled Lua GcraLimiter against redis-cell's native
 * (Rust) CL.THROTTLE for the exact same algorithm (ADR 0009) — the
 * comparison ADR 0003 deferred all the way back in phase 3, once there was
 * a trusted hand-rolled baseline to compare against.
 *
 * Every call uses a FRESH, unique key, deliberately: the point is to
 * measure the cost of one atomic Redis-side check-and-update in isolation
 * (a Lua script invocation vs. a native module command), not the
 * algorithm's admit/deny behavior, which both implementations' test suites
 * already prove is equivalent (gcra.test.ts / redisCell.test.ts).
 *
 * Run: npm run benchmark:gcra-vs-redis-cell
 * (requires `docker compose --profile tools up -d redis-cell`)
 */

const SEQUENTIAL_ITERATIONS = 2000;
const CONCURRENT_BURST = 300;

function percentile(sortedMs: number[], p: number): number {
  const index = Math.min(sortedMs.length - 1, Math.floor((p / 100) * sortedMs.length));
  return sortedMs[index];
}

function summarize(label: string, durationsMs: number[]): void {
  const sorted = [...durationsMs].sort((a, b) => a - b);
  const avg = durationsMs.reduce((sum, d) => sum + d, 0) / durationsMs.length;
  console.log(
    `  ${label.padEnd(28)} avg=${avg.toFixed(3)}ms  p50=${percentile(sorted, 50).toFixed(3)}ms  ` +
      `p95=${percentile(sorted, 95).toFixed(3)}ms  p99=${percentile(sorted, 99).toFixed(3)}ms  ` +
      `max=${sorted[sorted.length - 1].toFixed(3)}ms`,
  );
}

async function benchmarkSequential(limiter: WeightedRateLimiter, label: string): Promise<void> {
  const durations: number[] = [];
  for (let i = 0; i < SEQUENTIAL_ITERATIONS; i++) {
    const start = performance.now();
    await limiter.allow(randomUUID());
    durations.push(performance.now() - start);
  }
  summarize(label, durations);
}

async function benchmarkConcurrent(limiter: WeightedRateLimiter, label: string): Promise<void> {
  const start = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENT_BURST }, () => limiter.allow(randomUUID())),
  );
  const totalMs = performance.now() - start;
  const reqPerSec = (CONCURRENT_BURST / totalMs) * 1000;
  console.log(
    `  ${label.padEnd(28)} ${CONCURRENT_BURST} concurrent calls in ${totalMs.toFixed(1)}ms  ` +
      `(${reqPerSec.toFixed(0)} req/s)`,
  );
}

async function main() {
  const gcraRedis = createRedisClient();
  const redisCellRedis = createTestRedisCellClient();

  // Equivalent configuration for both -- capacity=100, refilling 50 tokens
  // every 1000ms. Irrelevant to the actual measurement (every call uses a
  // fresh key, so every call is an idle-bucket admit either way), but kept
  // identical and realistic so neither implementation is configured to
  // look artificially cheap.
  const gcraLimiter = new GcraLimiter(gcraRedis, 100, 50, 1000, "bench:gcra");
  const redisCellLimiter = new RedisCellLimiter(redisCellRedis, 100, 50, 1000, "bench:redis-cell");

  console.log("RateGuard benchmark — hand-rolled Lua GCRA vs. native redis-cell CL.THROTTLE\n");
  console.log(`Sequential (${SEQUENTIAL_ITERATIONS} calls, one at a time, fresh key each):`);
  await benchmarkSequential(gcraLimiter, "GcraLimiter (Lua)");
  await benchmarkSequential(redisCellLimiter, "RedisCellLimiter (native)");

  console.log(`\nConcurrent burst (${CONCURRENT_BURST} calls fired at once, fresh key each):`);
  await benchmarkConcurrent(gcraLimiter, "GcraLimiter (Lua)");
  await benchmarkConcurrent(redisCellLimiter, "RedisCellLimiter (native)");

  console.log(
    "\nSee docs/adr/0009-redis-cell-benchmark.md for what these numbers actually mean " +
      "(and don't) for this project's real bottleneck.",
  );

  await gcraRedis.quit();
  await redisCellRedis.quit();
}

main().catch((err) => {
  console.error("benchmark failed:", err);
  process.exit(1);
});
