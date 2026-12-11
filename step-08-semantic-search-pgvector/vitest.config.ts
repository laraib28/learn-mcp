import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

// Where the local Hyperdrive binding connects. It points at nothing on purpose.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgresql://nobody:never-log-this@127.0.0.1:1/none";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = "postgresql://nobody:never-log-this@127.0.0.1:1/none_enterprise";

// Runs the tests inside the Workers runtime, configured like the deployed Worker.
export default defineConfig({
  plugins: [
    cloudflareTest({
      // No Cloudflare login and no network: the AI binding is answered by the test embedder instead.
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      // Fixed values, so tests never depend on your private .dev.vars. The database address points
      // at nothing on purpose: no test run may ever reach your Neon branches.
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "test-only-secret-0123456789-abcdefghijklmnop",
          EMBEDDINGS: "test",
        },
      },
    }),
  ],
  // The first request starts Better Auth, which takes a few seconds on a cold machine.
  // test/db/ needs a real database: it runs with `npm run test:db` (vitest.db.config.ts).
  // test/tenancy/ brings its own databases: `npm test` runs it next, with vitest.tenancy.config.ts.
  // test/eval/ is the retrieval eval, in plain Node with its own in-memory database (vitest.eval.config.ts).
  test: { testTimeout: 30_000, exclude: [...configDefaults.exclude, "test/db/**", "test/tenancy/**", "test/eval/**"] },
});
