import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Redis, Result } from "ioredis";
import type { CircuitBreaker } from "../resilience/circuitBreaker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(path.join(__dirname, "idempotency.lua"), "utf8");

type ClaimStatus = "new" | "in_progress" | "completed" | "conflict";

interface StoredRecord<T> {
  status: "in_progress" | "completed";
  fingerprint: string;
  response?: T;
}

declare module "ioredis" {
  interface RedisCommander<Context> {
    idempotencyClaim(
      key: string,
      fingerprint: string,
      ttlMs: string | number,
    ): Result<[status: ClaimStatus, recordJson: string], Context>;
  }
}

// Per-INSTANCE, not a single module-level boolean: ioredis's
// `defineCommand` sets the custom command on the specific client instance
// it's called with (`this[name] = ...`), not on Redis.prototype. A shared
// boolean would mean only the FIRST Redis client ever passed here in the
// whole process gets the command defined on it -- a second, independent
// connection (e.g. a failover client) would silently be missing
// `idempotencyClaim` entirely. A WeakSet tracks registration correctly per
// instance instead, and lets unused clients be garbage-collected normally.
const registeredClients = new WeakSet<Redis>();

function ensureRegistered(redis: Redis): void {
  if (registeredClients.has(redis)) return;
  redis.defineCommand("idempotencyClaim", { numberOfKeys: 1, lua: SCRIPT });
  registeredClients.add(redis);
}

/** The same logical request is already running; the client should retry shortly. */
export class IdempotencyInProgressError extends Error {
  constructor(readonly key: string) {
    super(
      `A request with idempotency key "${key}" is already in progress. Retry after it completes.`,
    );
    this.name = "IdempotencyInProgressError";
  }
}

/** The idempotency key was reused with a different request payload — a client-side bug. */
export class IdempotencyConflictError extends Error {
  constructor(readonly key: string) {
    super(
      `Idempotency key "${key}" was already used with a different request payload. ` +
        `Idempotency keys must be unique per distinct request.`,
    );
    this.name = "IdempotencyConflictError";
  }
}

/**
 * Payment-grade idempotent-write helper backed by the same Redis instance as
 * the rate limiter, using an atomic Redis Lua script for the claim step —
 * see idempotency.lua and docs/adr/0002-idempotency-keys.md for the
 * reasoning, and docs/adr/0006-resilience.md for the CircuitBreaker below.
 *
 * The circuit breaker wraps ONLY this class's own Redis calls (claim,
 * complete, release) -- never the caller-supplied `fn`. `fn` runs in the
 * middle of `run()`, but its failures are about whatever `fn` actually
 * does (e.g. a payment processor call), not about Redis, and must not get
 * attributed to Redis's health. Wrapping the whole `run()` call instead of
 * just its own Redis operations would conflate two unrelated failure
 * domains and could trip this store's circuit breaker for reasons that
 * have nothing to do with Redis.
 */
export type IdempotencyOutcome = "new" | "completed" | "in_progress" | "conflict";

export class IdempotencyStore {
  constructor(
    private readonly redis: Redis,
    private readonly circuitBreaker: CircuitBreaker,
    private readonly keyPrefix = "idempotency",
    private readonly defaultTtlMs = 24 * 60 * 60 * 1000, // 24h, matching common industry practice
    /**
     * Called with the outcome of every run(), right when it's determined.
     * Same "generic class, plain callback" shape as CircuitBreaker's
     * onStateChange (ADR 0007) -- app.ts wires this to a Prometheus
     * counter, but this class stays metrics-agnostic.
     */
    private readonly onOutcome?: (outcome: IdempotencyOutcome) => void,
  ) {
    ensureRegistered(redis);
  }

  /**
   * Run `fn` at most once for a given (key, fingerprint) pair.
   *
   * - First call for a key: runs `fn`, caches its return value, returns it.
   * - Concurrent/retried calls with the SAME fingerprint while the first is
   *   still running: throws IdempotencyInProgressError (no re-execution).
   * - Calls after the first has completed: returns the cached result
   *   WITHOUT calling `fn` again.
   * - Same key, DIFFERENT fingerprint: throws IdempotencyConflictError.
   *
   * If `fn` throws, the claim is released so a future retry gets a clean
   * attempt — an error here means "we don't know whether this succeeded,"
   * not "this definitely failed," so it must not get permanently cached.
   * (A definitive business rejection — e.g. "card declined" — should be
   * modeled as a normal *return value* from `fn`, not a thrown error, so
   * that it DOES get cached and replayed on retry.)
   */
  async run<T>(
    key: string,
    fingerprint: string,
    fn: () => Promise<T>,
    ttlMs = this.defaultTtlMs,
  ): Promise<T> {
    const redisKey = this.redisKey(key);
    const [status, recordJson] = await this.circuitBreaker.execute(() =>
      this.redis.idempotencyClaim(redisKey, fingerprint, ttlMs),
    );

    if (status === "conflict") {
      this.onOutcome?.("conflict");
      throw new IdempotencyConflictError(key);
    }
    if (status === "in_progress") {
      this.onOutcome?.("in_progress");
      throw new IdempotencyInProgressError(key);
    }
    if (status === "completed") {
      this.onOutcome?.("completed");
      const record = JSON.parse(recordJson) as StoredRecord<T>;
      return record.response as T;
    }

    // status === "new": we hold the claim. Run the real work -- outside
    // the circuit breaker (see the class comment above).
    let response: T;
    try {
      response = await fn();
    } catch (err) {
      // fn() itself failed -- we genuinely don't know whether it had any
      // side effect, but nothing was recorded as having succeeded, so a
      // clean retry is safe. Release the claim, best-effort: if Redis is
      // ALSO unreachable right now, the release fails too, but the claim
      // will still self-heal via its TTL, and we must not let a secondary
      // release failure mask the original error from `fn`.
      try {
        await this.circuitBreaker.execute(() => this.release(redisKey));
      } catch {
        // best-effort, see above.
      }
      throw err;
    }

    // fn() succeeded: the real work happened. From this point on, ANY
    // failure -- including complete() itself failing, e.g. because Redis
    // just became unreachable -- must NOT release the claim. Releasing
    // here would let a retry call fn() a second time despite the first
    // call having genuinely succeeded, which for a charge means a real
    // double charge. Leaving the claim as "in_progress" instead makes a
    // retry fail closed (IdempotencyInProgressError) until either
    // complete() is retried successfully or the TTL expires -- safe, even
    // though not self-healing until then. See ADR 0006.
    await this.circuitBreaker.execute(() => this.complete(redisKey, fingerprint, response, ttlMs));
    this.onOutcome?.("new");
    return response;
  }

  private async complete<T>(
    redisKey: string,
    fingerprint: string,
    response: T,
    ttlMs: number,
  ): Promise<void> {
    const record: StoredRecord<T> = { status: "completed", fingerprint, response };
    await this.redis.set(redisKey, JSON.stringify(record), "PX", ttlMs);
  }

  private async release(redisKey: string): Promise<void> {
    await this.redis.del(redisKey);
  }

  private redisKey(key: string): string {
    return `${this.keyPrefix}:${key}`;
  }
}
