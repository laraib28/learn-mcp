import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { withDatabase } from "../../src/db";

// A connection as the owner, for preparing data and checking constraints.
export function asOwner<T>(work: (db: Client) => Promise<T>): Promise<T> {
  return withDatabase(work, (env as unknown as { TEST_OWNER_URL: string }).TEST_OWNER_URL);
}
