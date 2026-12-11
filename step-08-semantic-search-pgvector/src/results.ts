import { errorDetails } from "./log-error";
import { allConnectionStrings } from "./tenant-router";

// The shapes every tool's answer shares.

// Annotations are hints the host uses to decide how much to ask the user before a call.
// openWorldHint is false: the tools only touch this server's own data.
// A tool that adds data. It never deletes or overwrites anything (destructiveHint false), but two
// calls make two orders (idempotentHint false), so a host may ask the user before it runs.
export const adds = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

// A tool that overwrites something, such as settings or a waiting invitation. Calling it twice
// with the same input leaves the same result.
export const changes = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

// A tool that takes something away.
export const removes = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

// The text is for people and for clients that only read text. structuredContent carries the
// same facts for code.
export function result<T extends Record<string, unknown>>(summary: string, structuredContent: T) {
  return { content: [{ type: "text" as const, text: summary }], structuredContent };
}

// isError tells the model the call failed, and the text tells it what to do next.
export function failure(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

// A database can fail. Without this, the model would get the raw exception text, which says
// nothing about what to do next and may quote hosts or stored data. The log gets a scrubbed summary.
export async function recoverably<T>(tool: string, advice: string, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    console.error(`${tool} failed: ${JSON.stringify(errorDetails(error, ...allConnectionStrings()))}`);
    return failure(advice);
  }
}
