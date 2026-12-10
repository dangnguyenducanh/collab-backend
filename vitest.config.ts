import { defineConfig } from "vitest/config";

// Integration tests share one Postgres and one Redis and several have timing
// assertions, so files run one after another in a single fork.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
