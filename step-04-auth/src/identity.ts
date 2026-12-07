import { AsyncLocalStorage } from "node:async_hooks";

// Who is making the current request. It is built once per request from the verified token and
// the membership table (see mcp-auth.ts), and it is the only way tools learn who is calling.
// Tools never accept a user or company as an argument, because a model can be talked into
// sending any value, while this comes from the token and the database.
export type Role = "member" | "admin";

export type Identity = {
  userId: string;
  // The company chosen when the user connected, read from the verified token.
  orgId: string;
  // Looked up in the database on this request, so a demotion applies on the next call.
  role: Role;
};

// Each request runs inside its own store, so two requests that overlap never see each other's
// identity, and nothing is kept in a variable between requests.
const storage = new AsyncLocalStorage<Identity>();

export function runAsUser<T>(identity: Identity, work: () => T): T {
  return storage.run(identity, work);
}

// Call this inside a tool handler. It throws if there is no signed-in user, which cannot happen
// for requests that passed the /mcp guard, so a throw means a tool ran outside a request.
export function currentIdentity(): Identity {
  const identity = storage.getStore();
  if (!identity) throw new Error("No signed-in user for this request.");
  return identity;
}
