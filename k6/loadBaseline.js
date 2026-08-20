// A capacity-planning-style baseline, not a correctness proof: ramps load
// against a mix of routes and asserts latency/error-rate THRESHOLDS, the
// way you'd actually use k6 day to day once correctness is already trusted
// (rateLimitCorrectness.js / idempotencyCorrectness.js). Every VU here
// uses its OWN api-key/idempotency-key, so this measures the gateway's
// baseline performance, not rate-limit rejection -- deliberately: mixing
// "am I fast enough" with "does the limiter reject me" in one test would
// make a latency regression and an intentional 429 indistinguishable.
//
// Run: docker compose run --rm k6 run /scripts/loadBaseline.js
import http from "k6/http";
import { check, sleep } from "k6";

const BASE_URL = __ENV.BASE_URL || "http://host.docker.internal:4000";

export const options = {
  scenarios: {
    ramping: {
      executor: "ramping-vus",
      startVUs: 0,
      stages: [
        { duration: "5s", target: 10 },
        { duration: "10s", target: 10 },
        { duration: "5s", target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_duration: ["p(95)<100", "p(99)<250"], // local Redis + local gateway: sub-100ms is the bar
    http_req_failed: ["rate<0.01"], // network-level failures only; 429/503 are NOT http_req_failed in k6
    checks: ["rate>0.99"],
  },
};

export default function () {
  const apiKey = `k6-load-${__VU}`;
  const idempotencyKey = `k6-load-${__VU}-${__ITER}`;

  const health = http.get(`${BASE_URL}/health`);
  check(health, { "GET /health is 200": (r) => r.status === 200 });

  const charge = http.post(
    `${BASE_URL}/charges`,
    JSON.stringify({ customerId: `cus_${__VU}`, amount: 50 }),
    {
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "Idempotency-Key": idempotencyKey,
      },
    },
  );
  check(charge, { "POST /charges succeeds (each VU has its own budget)": (r) => r.status === 201 });

  sleep(1);
}
