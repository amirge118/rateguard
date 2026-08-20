import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Flush the shared test Redis DB exactly once before the whole run,
    // not once per test file — see testUtils/globalSetup.ts for why that
    // distinction matters.
    globalSetup: ["./src/testUtils/globalSetup.ts"],
    // redisCell.test.ts needs the OPT-IN `redis-cell` compose service
    // (`docker compose --profile tools up -d redis-cell`), unlike every
    // other test file, which only needs the always-on `redis` service.
    // Excluded from the default run so `npm run test` doesn't fail for
    // anyone who hasn't started that container -- run it explicitly with
    // `npm run test:redis-cell` (ADR 0009). Vitest's own default excludes
    // (node_modules, dist, .git, etc.) are spread in rather than replaced,
    // so overriding this array doesn't accidentally un-exclude them.
    exclude: [...configDefaults.exclude, "src/limiters/redisCell.test.ts"],
  },
});
