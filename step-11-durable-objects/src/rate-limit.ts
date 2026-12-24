import { failure } from "./results";
import { withTenant, type TenantContext } from "./tenant";
import { userState, WRITE_LIMIT, WRITE_WINDOW_MS } from "./user-state";

// A cap on how fast one user can change things: at most WRITE_LIMIT write-tool calls in any
// WRITE_WINDOW_MS (20 a minute). A model in a loop, or a script holding a stolen token, could
// otherwise create orders or rewrite settings as fast as the server answers.
//
// The count lives in the user's own UserState object (a Durable Object), not in a variable and not
// in Workers KV. An object runs one request at a time, so two parallel calls can never both read
// "19" and both go ahead, which KV (up to a minute out of date) and Cloudflare's rate-limiting
// binding (approximate, counted per location) cannot promise.

// Wraps a WRITE tool's handler. Use it in place of withTenant for every tool that is not read-only:
// the check is the first thing the tool does, so a refused call has done nothing.
// test/rate-limit.test.ts fails if a write tool is added without it.
export function withWriteLimit<Args extends unknown[], Result>(
  handler: (tenant: TenantContext, ...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result | ReturnType<typeof failure>> {
  return withTenant(async (tenant: TenantContext, ...args: Args): Promise<Result | ReturnType<typeof failure>> => {
    const limited = await checkWriteLimit(tenant);
    if (limited) return limited;
    return handler(tenant, ...args);
  });
}

// Null when the call may go ahead, or the error to return instead. Only the verified user's own
// object is asked, and a refused call is not counted, so waiting the time given always works.
async function checkWriteLimit(tenant: TenantContext): Promise<ReturnType<typeof failure> | null> {
  try {
    const slot = await userState(tenant).takeWriteSlot();
    if (slot.allowed) return null;
    const seconds = Math.max(1, Math.ceil(slot.retryAfterMs / 1000));
    return failure(
      `Rate limit reached: at most ${WRITE_LIMIT} changes per ${WRITE_WINDOW_MS / 1000} seconds for each user. Nothing was done. ` +
        `Wait ${seconds} second${seconds === 1 ? "" : "s"}, then call this tool again with the same input. Reading tools still work meanwhile. ` +
        "If you were repeating a change many times, tell the user what is left to do instead of looping.",
    );
  } catch (error) {
    // Closed, not open: if the count cannot be read, a write waits rather than going unchecked.
    console.error(`write rate limit check failed: ${error instanceof Error ? error.name : "error"}`);
    return failure("The rate limit could not be checked just now. Nothing was done. Wait a few seconds, then call this tool again with the same input.");
  }
}
