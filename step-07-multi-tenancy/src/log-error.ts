// What may be written to the log about a failure: enough to find the cause, and nothing secret.

// Removes anything that could be part of a connection string, a host or quoted data.
function scrub(message: string, connectionStrings: string[]): string {
  // A complaint about the address itself might repeat any part of it, so none of it is kept.
  if (/url|connection string/i.test(message)) return "the connection string could not be read";

  let text = message;
  for (const connectionString of connectionStrings) {
    try {
      const { username, password, hostname } = new URL(connectionString);
      for (const part of [password, decodeURIComponent(password), username, hostname]) {
        if (part) text = text.replaceAll(part, "<hidden>");
      }
    } catch {
      // Not a readable URL: the patterns below still apply.
    }
  }
  return text
    .replace(/\S*(:\/\/|@)\S*/g, "<hidden>")
    .replace(/(["'`]).*?\1/g, "<hidden>")
    .replace(/\b[\w-]+(\.[\w-]+)+(:\d+)?\b/g, "<hidden>")
    .slice(0, 160);
}

export function errorDetails(error: unknown, ...connectionStrings: string[]): { name: string; code?: string; reason?: string } {
  if (!(error instanceof Error)) return { name: "unknown" };
  const { code } = error as { code?: unknown };
  const details = { name: error.name, ...(typeof code === "string" ? { code } : {}) };
  // An error from Postgres itself is named "error" and has a code, such as 28P01 for a wrong
  // password. Its message can quote stored data, so only the code is kept.
  if (error.name === "error") return details;
  return { ...details, reason: scrub(error.message, connectionStrings) };
}
