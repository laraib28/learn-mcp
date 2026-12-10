// The tenant router and the list of tenant databases. None of this needs a real database: both
// bindings point at nothing here (see vitest.config.ts).
import { describe, expect, it, vi } from "vitest";
import wranglerConfig from "../wrangler.jsonc?raw";
import companyTools from "../src/company-tools.ts?raw";
import { hyperdriveBindings, tenantDatabases } from "../scripts/tenant-databases";
import salesTools from "../src/sales-tools.ts?raw";
import { allConnectionStrings, connectionFor, placementFromRow, tenantTransaction } from "../src/tenant-router";
import tools from "../src/tools.ts?raw";

describe("which database a company uses", () => {
  it("is the shared one when the company has no row", () => {
    expect(placementFromRow(undefined)).toEqual({ tier: "shared", binding: "HYPERDRIVE" });
  });

  it("is its own for an enterprise company", () => {
    expect(placementFromRow({ tier: "enterprise", database_binding: "HYPERDRIVE_ENTERPRISE" })).toEqual({
      tier: "enterprise",
      binding: "HYPERDRIVE_ENTERPRISE",
    });
  });

  it("is an error, never the shared database, when the row makes no sense", () => {
    const bad = [
      { tier: "enterprise", database_binding: "HYPERDRIVE" },
      { tier: "enterprise", database_binding: "DB" },
      { tier: "shared", database_binding: "HYPERDRIVE_ENTERPRISE" },
      { tier: "gold", database_binding: "HYPERDRIVE" },
    ];
    for (const row of bad) expect(() => placementFromRow(row), JSON.stringify(row)).toThrow("not valid");
  });

  it("has a different address for each binding", () => {
    expect(connectionFor("HYPERDRIVE")).not.toBe(connectionFor("HYPERDRIVE_ENTERPRISE"));
    expect(allConnectionStrings()).toHaveLength(2);
  });

  it("refuses a binding that is not configured, without connecting anywhere", async () => {
    const work = vi.fn(async () => "ran");
    const tenant = { orgId: "orgA", placement: async () => ({ tier: "enterprise" as const, binding: "HYPERDRIVE_MISSING" }) };
    await expect(tenantTransaction(tenant, work)).rejects.toThrow("HYPERDRIVE_MISSING binding is not set");
    expect(work).not.toHaveBeenCalled();
  });
});

describe("tool code", () => {
  it("does not know about tiers or databases: it only calls tenantTransaction", () => {
    for (const source of [tools, salesTools, companyTools]) {
      expect(source).not.toMatch(/\btier\b|placement|HYPERDRIVE|enterprise|forTenant|withDatabase|connectionString/i);
    }
    expect(salesTools).toContain("tenantTransaction(tenant,");
  });
});

describe("the databases that get migrated", () => {
  const env = {
    MIGRATE_DATABASE_URL: "postgresql://owner:S3cret@shared.example.test/neondb",
    MIGRATE_DATABASE_URL_HYPERDRIVE_ENTERPRISE: "postgresql://owner:S3cret@dedicated.example.test/neondb",
  };

  it("are every Hyperdrive binding in wrangler.jsonc", () => {
    expect(hyperdriveBindings(wranglerConfig)).toEqual(["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"]);
    expect(tenantDatabases(wranglerConfig, env).map((d) => d.binding)).toEqual(["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"]);
  });

  it("must all have an address before any is migrated", () => {
    expect(() => tenantDatabases(wranglerConfig, { MIGRATE_DATABASE_URL: env.MIGRATE_DATABASE_URL })).toThrow(
      "MIGRATE_DATABASE_URL_HYPERDRIVE_ENTERPRISE",
    );
  });

  it("must be different databases", () => {
    const same = { ...env, MIGRATE_DATABASE_URL_HYPERDRIVE_ENTERPRISE: "postgresql://x:y@shared-pooler.example.test/neondb" };
    expect(() => tenantDatabases(wranglerConfig, same)).toThrow("same database");
  });

  it("never puts a password in an error", () => {
    const broken = { ...env, MIGRATE_DATABASE_URL: "not a url S3cret" };
    expect(() => tenantDatabases(wranglerConfig, broken)).toThrow(/^MIGRATE_DATABASE_URL is not a valid connection string\.$/);
  });
});
