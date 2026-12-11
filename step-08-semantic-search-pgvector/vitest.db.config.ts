import { randomBytes } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testDatabaseUrl } from "./test/db/target.ts";

// `npm run test:db`: tests that run real SQL on a Neon branch made only for tests.
const owner = testDatabaseUrl();

// The Worker under test connects as the read-only role, as it will when deployed. Its password is
// new for every run, set by global-setup.ts and removed afterwards. It is never written down.
const password = `Aa1-${randomBytes(24).toString("hex")}`;
process.env.TEST_APP_PASSWORD = password;
const app = new URL(owner);
app.username = "stockroom_app";
app.password = password;

// The Worker under test reaches the test database through the HYPERDRIVE binding.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = app.href;
// These tests use no enterprise company, so its binding points at nothing.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = "postgresql://nobody:unused@127.0.0.1:1/none";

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
          TEST_OWNER_URL: owner.href,
        },
      },
    }),
  ],
  test: {
    include: ["test/db/**/*.test.ts"],
    globalSetup: ["test/db/global-setup.ts"],
    // The files share one database, so they run one after another.
    fileParallelism: false,
    // A sleeping Neon branch takes a few seconds to wake.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
