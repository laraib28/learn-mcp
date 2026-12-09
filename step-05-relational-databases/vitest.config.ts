import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime, configured like the deployed Worker.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Fixed values, so tests never depend on your private .dev.vars. The database address points
      // at nothing on purpose: no test run may ever reach your Neon branches.
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "test-only-secret-0123456789-abcdefghijklmnop",
          DATABASE_URL: "postgresql://nobody:never-log-this@127.0.0.1:1/none",
        },
      },
    }),
  ],
  // The first request starts Better Auth, which takes a few seconds on a cold machine.
  // test/db/ needs a real database: it runs with `npm run test:db` (vitest.db.config.ts).
  test: { testTimeout: 30_000, exclude: [...configDefaults.exclude, "test/db/**"] },
});
