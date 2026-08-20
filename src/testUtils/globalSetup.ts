import { createTestRedisClient } from "./testRedis.js";

/**
 * Vitest global setup: runs exactly ONCE before the whole test run, in a
 * separate process from any test file.
 *
 * This replaced a `beforeAll(() => redis.flushdb())` in each test file
 * individually. That looked reasonable but had a real race: vitest runs
 * test FILES in parallel by default, and every file shared the same test
 * DB (see testRedis.ts). One file's `beforeAll` firing mid-run could wipe
 * out live state another file's test was still using -- which is exactly
 * what happened to gcra.test.ts's timing-sensitive "drip" test once a
 * fourth test file (the gateway's) was added: its flush landed during that
 * test's 2-second wait and deleted the in-flight GCRA key out from under
 * it, silently resetting the bucket to idle. A single flush before
 * anything runs gives every test file a clean DB without any file able to
 * clobber another file's data mid-run. Per-test isolation from there on
 * relies on unique keys (randomUUID()) in each test file, same as before.
 */
export async function setup() {
  const redis = createTestRedisClient();
  await redis.flushdb();
  await redis.quit();
}
