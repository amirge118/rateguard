import { Redis } from "ioredis";

/**
 * Connects to the SEPARATE redis-cell-enabled Redis instance
 * (docker-compose.yml's `redis-cell` service, port 6380) -- not the main
 * `redis` service used by every other test in this project. Only
 * redisCell.test.ts and the benchmark script use this.
 */
export function createTestRedisCellClient(): Redis {
  return new Redis({
    host: process.env.REDIS_CELL_HOST ?? "127.0.0.1",
    port: Number(process.env.REDIS_CELL_PORT ?? 6380),
    maxRetriesPerRequest: 2,
  });
}
