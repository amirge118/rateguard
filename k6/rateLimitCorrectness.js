// Load-tests /login's hard cap (SlidingWindowLimiter, ADR 0001) under REAL
// HTTP concurrency — a genuinely different proof than every vitest-level
// concurrency test in this project, which all ran Promise.all() inside a
// single Node process. Here, 30 independent virtual users, each a real TCP
// connection, hit a real running server over the network at once.
//
// /login (not /charges) is the right target for an EXACT-count assertion:
// its window is 60 seconds, so however much real-world jitter k6's VU
// startup and Docker's networking add (a few tens of milliseconds, at
// most), it's utterly swamped by the window size -- unlike GCRA's
// millisecond-scale refill, there's no way a legitimate "drip" could sneak
// in an extra admission during this burst. That's why this script asserts
// an exact count, and idempotencyCorrectness.js (GCRA-backed) doesn't.
//
// Run: docker compose run --rm k6 run /scripts/rateLimitCorrectness.js
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://host.docker.internal:4000";
const EXPECTED_CAPACITY = 5; // matches app.ts's loginLimiter: SlidingWindowLimiter(redis, 5, 60_000, ...)

const admitted = new Counter("login_admitted_total");
const rateLimited = new Counter("login_rate_limited_total");

export const options = {
  scenarios: {
    burst: {
      executor: "per-vu-iterations",
      vus: 30, // well over the capacity of 5, on purpose
      iterations: 1,
      maxDuration: "10s",
    },
  },
  thresholds: {
    // The actual correctness proof: fails the whole run if this isn't exact.
    login_admitted_total: ["count==5"],
  },
};

export default function () {
  // No Content-Type header, no body: /login doesn't read one. Sending a
  // `null` body alongside a `Content-Type: application/json` header (an
  // earlier version of this script did) makes Fastify's body parser
  // reject the request with 400 *before* the route handler ever runs --
  // an artifact of this test script, unrelated to the rate limiter, which
  // still runs (and correctly decides) earlier in the request lifecycle
  // (onRequest) regardless. Caught by inspecting exactly which 5 of 30
  // requests weren't 401/429 while writing this script -- see the ADR.
  const res = http.post(`${BASE_URL}/login`);

  // /login always rejects credentials (401) -- the rate limiter's decision
  // is what we're testing, not the (nonexistent) auth logic. A request
  // that got PAST the rate limiter shows up as 401; one the limiter
  // rejected shows up as 429.
  if (res.status === 401) admitted.add(1);
  if (res.status === 429) rateLimited.add(1);

  check(res, {
    "response is 401 (admitted) or 429 (rate-limited) -- nothing else": (r) =>
      r.status === 401 || r.status === 429,
  });
}

export function handleSummary(data) {
  const admittedCount = data.metrics.login_admitted_total?.values?.count ?? 0;
  const limitedCount = data.metrics.login_rate_limited_total?.values?.count ?? 0;
  const pass = admittedCount === EXPECTED_CAPACITY;

  console.log(
    `\nRate limit correctness (real HTTP concurrency): ` +
      `${admittedCount} admitted / ${limitedCount} rate-limited ` +
      `(expected exactly ${EXPECTED_CAPACITY} admitted) -- ${pass ? "PASS" : "FAIL"}\n`,
  );

  return { stdout: JSON.stringify(data, null, 2) };
}
