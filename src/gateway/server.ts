import { createRedisClient } from "../redis/client.js";
import { buildApp } from "./app.js";

/**
 * The actual runnable entrypoint: `npm run gateway`, then e.g.
 *   curl -i http://localhost:4000/health
 *   curl -i -X POST http://localhost:4000/charges \
 *     -H 'Content-Type: application/json' \
 *     -H 'Idempotency-Key: demo-key-1' \
 *     -H 'x-api-key: demo-merchant' \
 *     -d '{"customerId":"cus_1","amount":500}'
 */
async function main() {
  const redis = createRedisClient();
  const app = buildApp(redis);

  const port = Number(process.env.PORT ?? 4000);
  await app.listen({ port, host: "0.0.0.0" });
  console.log(`RateGuard gateway listening on http://localhost:${port}`);
  console.log("Routes: GET /health, POST /login, POST /charges");
}

main().catch((err) => {
  console.error("gateway failed to start:", err);
  process.exit(1);
});
