// Which databases there are: one for each Hyperdrive binding in wrangler.jsonc. Reading them from
// there means a new dedicated database can't be forgotten when migrating. No imports, so the
// tests can run these functions too.

export type TenantDatabase = { binding: string; url: string };

export function hyperdriveBindings(wranglerConfig: string): string[] {
  // Comment lines are skipped, so an example in a comment is not mistaken for a real binding.
  const code = wranglerConfig.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
  const found = [...code.matchAll(/"binding"\s*:\s*"(HYPERDRIVE(?:_[A-Z0-9]+)*)"/g)].map((match) => match[1]!);
  if (found.length === 0) throw new Error("No Hyperdrive binding found in wrangler.jsonc.");
  return found;
}

// The shared database keeps the name step 6 used. Dedicated ones add their binding's name.
export function migrateVariable(binding: string): string {
  return binding === "HYPERDRIVE" ? "MIGRATE_DATABASE_URL" : `MIGRATE_DATABASE_URL_${binding}`;
}

// Where a connection string points, without the user or password, safe to print. A Neon host
// with and without "-pooler" is the same database.
export function whereIs(url: string, variable: string): string {
  try {
    const { hostname, pathname } = new URL(url);
    return `${hostname.replace("-pooler", "")}${pathname}`;
  } catch {
    // The parser's own error would quote the whole string, password included.
    throw new Error(`${variable} is not a valid connection string.`);
  }
}

// Every database with its owner connection string. It checks them all before returning, so a
// run never migrates some databases and then finds it can't reach the list of the others.
export function tenantDatabases(wranglerConfig: string, env: Record<string, string | undefined>): TenantDatabase[] {
  const bindings = hyperdriveBindings(wranglerConfig);
  const missing = bindings.map(migrateVariable).filter((variable) => !env[variable]);
  if (missing.length > 0) throw new Error(`Set ${missing.join(" and ")} in .env.migrate (see .env.example).`);

  const seen = new Map<string, string>();
  return bindings.map((binding) => {
    const variable = migrateVariable(binding);
    const url = env[variable]!;
    const target = whereIs(url, variable);
    // Two bindings on one database would mean the "dedicated" company is not apart at all.
    const other = seen.get(target);
    if (other) throw new Error(`${variable} and ${other} point at the same database.`);
    seen.set(target, variable);
    return { binding, url };
  });
}
