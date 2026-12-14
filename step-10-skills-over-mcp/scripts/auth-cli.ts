// Used only by `npx auth generate`, which needs an auth instance to read the plugins' tables from.
// It builds the same config as the Worker, on a stand-in D1 database that answers every query
// with "no rows", so the CLI sees an empty database and writes the SQL for every table.
// Nothing real is touched: the generated SQL depends on the plugins, not on any data.
import { createAuth } from "../src/auth";

const empty = { results: [], success: true, meta: {} };

function statement(): Record<string, unknown> {
  const self = {
    bind: () => self,
    all: async () => empty,
    run: async () => empty,
    first: async () => null,
    raw: async () => [],
  };
  return self;
}

const DB = {
  prepare: () => statement(),
  exec: async () => ({ count: 0, duration: 0 }),
  batch: async () => [],
} as unknown as D1Database;

export const auth = createAuth({ DB, BETTER_AUTH_SECRET: "schema-generation-only-not-a-real-secret-00000000", BETTER_AUTH_URL: "http://localhost:8787", TRUSTED_IDP_ORIGINS: "" });
