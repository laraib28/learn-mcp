import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime, configured like the deployed Worker.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // A fixed secret, so tests never depend on your private .dev.vars.
      miniflare: { bindings: { BETTER_AUTH_SECRET: "test-only-secret-0123456789-abcdefghijklmnop" } },
    }),
  ],
  // The first request starts Better Auth, which takes a few seconds on a cold machine.
  test: { testTimeout: 30_000 },
});
