import { env } from "cloudflare:workers";
import { z } from "zod";
import { errorDetails } from "./log-error";
import { tenantKey, type TenantContext } from "./tenant";
import { tenantTransaction } from "./tenant-router";

// A company's settings. Neon holds the real values (under row-level security); Workers KV keeps a
// copy under a key that starts with the company, so most reads don't touch the database.

export const settingsSchema = z.object({
  currency: z.string().nullable().describe("Three-letter currency code, such as PKR. Null if never set."),
  fiscalYearStartMonth: z.number().int().nullable().describe("The month the fiscal year starts, 1 (January) to 12. Null if never set."),
  salesThreshold: z.number().nullable().describe("The company's sales threshold, in its currency. Null if never set."),
});
export type Settings = z.infer<typeof settingsSchema>;
export type SettingsChange = { currency?: string; fiscalYearStartMonth?: number; salesThreshold?: number };

const NOT_SET: Settings = { currency: null, fiscalYearStartMonth: null, salesThreshold: null };
const COLUMNS = `currency, fiscal_year_start_month as "fiscalYearStartMonth", sales_threshold::float8 as "salesThreshold"`;

// Clearing the cache reaches other Cloudflare locations within about a minute, and a read that
// overlaps an update can put the old value back. This limit is the longest either can last.
const CACHE_SECONDS = 300;

// The cache is only a shortcut: if KV fails, the database still answers.
async function cache<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    console.error(JSON.stringify({ event: "settings_cache_error", ...errorDetails(error) }));
    return undefined;
  }
}

export async function getSettings(tenant: TenantContext): Promise<Settings> {
  const key = tenantKey(tenant, "settings");
  const cached = settingsSchema.safeParse(await cache(() => env.SETTINGS.get(key, "json")));
  if (cached.success) return cached.data;

  const { rows } = await tenantTransaction(
    tenant,
    (db) => db.query<Settings>(`select ${COLUMNS} from public.company_settings where org_id = $1`, [tenant.orgId]),
    { readOnly: true },
  );
  const settings = rows[0] ?? NOT_SET;
  await cache(() => env.SETTINGS.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS }));
  return settings;
}

// Changes only the values given. The caller has already checked that the user is an admin.
export async function updateSettings(tenant: TenantContext, change: SettingsChange): Promise<Settings> {
  const { rows } = await tenantTransaction(tenant, (db) =>
    db.query<Settings>(
      `insert into public.company_settings as s (org_id, currency, fiscal_year_start_month, sales_threshold)
       values ($1, $2, $3, $4)
       on conflict (org_id) do update set
         currency = coalesce(excluded.currency, s.currency),
         fiscal_year_start_month = coalesce(excluded.fiscal_year_start_month, s.fiscal_year_start_month),
         sales_threshold = coalesce(excluded.sales_threshold, s.sales_threshold),
         updated_at = now()
       returning ${COLUMNS}`,
      [tenant.orgId, change.currency ?? null, change.fiscalYearStartMonth ?? null, change.salesThreshold ?? null],
    ),
  );
  // After the commit, so the next read fetches the new values.
  await cache(() => env.SETTINGS.delete(tenantKey(tenant, "settings")));
  return rows[0]!;
}
