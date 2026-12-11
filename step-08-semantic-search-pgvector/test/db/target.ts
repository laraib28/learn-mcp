// Decides which database the database tests may use. Every run DELETES everything in it, so
// this refuses anything that could be your dev or step-08 data.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

const root = join(import.meta.dirname, "..", "..");

function envFile(name: string): Record<string, string | undefined> {
  const path = join(root, name);
  return existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
}

// A Neon host with and without "-pooler" is the same branch.
function branchHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).hostname.replace("-pooler", "");
  } catch {
    return undefined;
  }
}

export function testDatabaseUrl(): URL {
  const value = envFile(".env.test").TEST_DATABASE_URL;
  if (!value) throw new Error("Set TEST_DATABASE_URL in .env.test (see .env.example). The database tests were not run.");

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // The parser's own error would print the whole string, password included.
    throw new Error("TEST_DATABASE_URL is not a valid connection string.");
  }
  // Guard 1: the database is named for tests. Neon's default database, neondb, is refused.
  if (!url.pathname.endsWith("_test")) {
    throw new Error(`Refusing database "${url.pathname.slice(1)}": the test database's name must end in _test.`);
  }
  // Guard 2: not the branch you migrate or run the Worker against.
  // That covers every tenant database named in those files, shared and dedicated.
  const inUse = [
    ...Object.entries(envFile(".env.migrate")).filter(([name]) => name.startsWith("MIGRATE_DATABASE_URL")),
    ...Object.entries(envFile(".env")).filter(([name]) => name.startsWith("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_")),
  ].map(([, url]) => branchHost(url));
  if (inUse.includes(branchHost(url.href))) {
    throw new Error("Refusing: TEST_DATABASE_URL is on the same branch as .env.migrate or .env.");
  }
  if (url.hostname.includes("-pooler")) throw new Error("Use the direct connection string (host without -pooler).");

  url.searchParams.set("sslmode", "verify-full");
  return url;
}
