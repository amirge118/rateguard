import { defineConfig } from "vitest/config";

// A separate config, not the main vitest.config.ts's `exclude` override:
// vitest applies `exclude` even when a test file is named explicitly on
// the CLI, so the main config's exclusion of redisCell.test.ts (so it
// doesn't break `npm run test` for anyone without the opt-in `redis-cell`
// container running) would ALSO block a targeted run of just that file
// under the same config. This config has no such exclusion.
export default defineConfig({
  test: {
    include: ["src/limiters/redisCell.test.ts"],
  },
});
