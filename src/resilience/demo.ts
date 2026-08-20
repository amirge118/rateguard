import { execSync } from "node:child_process";
import { createRedisClient } from "../redis/client.js";
import { buildApp } from "../gateway/app.js";
import { CircuitBreaker } from "./circuitBreaker.js";

/**
 * Unlike every other demo in this project, this one actually stops and
 * restarts the REAL `rateguard-redis` Docker container -- not a simulated
 * failure. Everything else we've built has been verified against real
 * Redis; resilience deserves the same standard: watch the actual gateway
 * behave correctly (or not) against actual infrastructure going down, not
 * a mocked stand-in for it.
 */
async function tryLogin(app: ReturnType<typeof buildApp>) {
  const res = await app.inject({ method: "POST", url: "/login", remoteAddress: "203.0.113.1" });
  const degraded = res.headers["x-rateguard-degraded"];
  console.log(`  POST /login   -> ${res.statusCode}${degraded ? `  (DEGRADED: ${degraded})` : ""}`);
}

async function tryCharge(app: ReturnType<typeof buildApp>) {
  const res = await app.inject({
    method: "POST",
    url: "/charges",
    headers: {
      "content-type": "application/json",
      "x-api-key": "demo-merchant",
      "idempotency-key": `demo-${Date.now()}-${Math.random()}`,
    },
    payload: { customerId: "cus_1", amount: 500 },
  });
  const body = res.json() as { error?: string; dimension?: string };
  const detail = body.error ? `  (${body.error}${body.dimension ? `: ${body.dimension}` : ""})` : "";
  console.log(`  POST /charges -> ${res.statusCode}${detail}`);
}

function run(cmd: string) {
  execSync(cmd, { stdio: "ignore" });
}

async function main() {
  const redis = createRedisClient();
  // A low threshold and short cooldown so this demo doesn't take forever
  // to watch -- production would use larger values (app.ts uses 5/5000ms).
  const circuitBreaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 3000 });
  const app = buildApp(redis, { circuitBreaker });

  console.log("RateGuard demo — Resilience: fail-OPEN (/login) vs fail-CLOSED (/charges)\n");

  console.log("Step 1: normal operation, Redis healthy.");
  await tryLogin(app);
  await tryCharge(app);

  console.log("\nStep 2: stopping the REAL Redis container (docker compose stop redis)...");
  run("docker compose stop redis");
  console.log("Redis is down.\n");

  console.log("Step 3: requests while Redis is down (breaker trips after 2 failures each):");
  for (let i = 1; i <= 4; i++) {
    console.log(`  -- attempt #${i} --`);
    await tryLogin(app); // keeps "succeeding" (401), just degraded
    await tryCharge(app); // 503 every time -- fail-closed, no exceptions
  }

  console.log("\nStep 4: restarting Redis (docker compose start redis)...");
  run("docker compose start redis");
  console.log("Waiting for Redis to come back up and the circuit breaker's cooldown to elapse...");
  await new Promise((resolve) => setTimeout(resolve, 4000));

  console.log("\nStep 5: requests after recovery -- back to normal, no manual intervention needed:");
  await tryLogin(app);
  await tryCharge(app);

  await app.close();
  await redis.quit();
}

main().catch((err) => {
  console.error("demo failed:", err);
  process.exit(1);
});
