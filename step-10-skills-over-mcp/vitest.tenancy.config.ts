import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { databaseUrl, DEDICATED_PORT, SHARED_PORT } from "./test/tenancy/fixtures.ts";

// The cross-tenant tests, part of `npm test`. Unlike the other tests they need real SQL, so they
// get two Postgres databases that run on this computer only (test/tenancy/global-setup.ts).
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = databaseUrl(SHARED_PORT);
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = databaseUrl(DEDICATED_PORT);

export default defineConfig({
  plugins: [
    cloudflareTest({
      // No Cloudflare login and no network: the AI binding is answered by the test embedder instead.
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "test-only-secret-0123456789-abcdefghijklmnop",
          EMBEDDINGS: "test",
        },
      },
    }),
  ],
  test: {
    include: ["test/tenancy/**/*.test.ts"],
    globalSetup: ["test/tenancy/global-setup.ts"],
    // The files share the two databases, so they run one after another.
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
