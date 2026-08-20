import type { Redis } from "ioredis";
import { createRedisClient } from "../redis/client.js";

// Dedicated logical DB for the test suite, isolated from DB 0 (what the
// demo scripts write to, and what you'd browse in RedisInsight). Tests
// generate unique keys per run (randomUUID), which prevents *collisions*,
// but does nothing about *lingering* data: an idempotency record carries a
// 24h TTL by default, so without this isolation, every `npm run test` would
// leave a growing trail of records in the same database you're inspecting
// manually — annoying to browse, and not representative of "real" data.
// Running tests against their own DB and flushing it before each run keeps
// DB 0 exclusively reflecting what the demos actually did.
const TEST_DB = Number(process.env.REDIS_TEST_DB ?? 15);

export function createTestRedisClient(): Redis {
  return createRedisClient({ db: TEST_DB });
}
