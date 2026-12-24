import { defineConfig } from "vitest/config";

// The retrieval eval, part of `npm test`. It runs in plain Node, not the Workers runtime, because it
// uses an in-memory Postgres (PGlite). It uses the test embedder, so it needs no network.
export default defineConfig({
  test: {
    include: ["test/eval/**/*.test.ts"],
    // Each test builds a database, and the files share one port.
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
