// Named import, not default: ioredis is a CJS-only package (no "exports"/
// "type": "module" in its package.json) whose .d.ts nonetheless declares an
// ESM-style default export. Under `moduleResolution: "NodeNext"` that
// mismatch breaks `import Redis from "ioredis"` (TS resolves it as a
// non-constructable namespace instead of the class). The named export
// doesn't hit that interop bug.
import { Redis } from "ioredis";

export interface RedisClientOptions {
  /** Logical Redis database index (0-15 by default). Defaults to DB 0. */
  db?: number;
}

/**
 * Single shared Redis connection for the whole app.
 *
 * In a real payments system you'd point this at a managed, highly-available
 * Redis (cluster/sentinel) — for this learning project a single local
 * instance (via docker-compose) is enough to demonstrate the architecture.
 */
export function createRedisClient(options: RedisClientOptions = {}): Redis {
  const client = new Redis({
    host: process.env.REDIS_HOST ?? "127.0.0.1",
    port: Number(process.env.REDIS_PORT ?? 6379),
    db: options.db,
    // NOTE: we deliberately leave ioredis's defaults (offline queueing,
    // several retries) in place here. A fail-closed policy — reject the
    // request outright instead of quietly waiting when Redis is down — is
    // a real design decision, but it belongs at the application layer
    // (src/resilience/, ADR 0006), not as a client flag: with
    // enableOfflineQueue:false, even a command fired an instant after the
    // client is constructed fails, because the TCP handshake hasn't
    // finished yet, not because Redis is actually down.
    maxRetriesPerRequest: 2,
  });

  // Without a listener, ioredis logs a full multi-line stack trace for
  // EVERY failed reconnect attempt while Redis is unreachable (see it in
  // action: `npm run demo:resilience`, which stops the real container) --
  // not a crash, but noisy, and not useful output either. One clear line
  // beats that. A production system would forward this to structured
  // logging/metrics instead of console.error (that's Phase 7,
  // Observability) — this is the minimum needed to not be misleading here.
  client.on("error", (err) => {
    console.error(`[redis] connection error: ${err.message}`);
  });

  return client;
}
