import type { ServerNotifier } from "@modelcontextprotocol/server";

// The tools run inside a server that is built fresh for every request, but the notify controls
// belong to the one handler created in index.ts. This small holder connects the two, so tools
// can announce a change without importing the handler (which imports the server: a cycle).
let notifier: ServerNotifier | undefined;

export function setNotifier(value: ServerNotifier): void {
  notifier = value;
}

// Call after a note is created or deleted. The notification is only a hint to list again, so a
// failure to send it must never make a saved or deleted note look like a failed call.
//
// Since step 4 notes belong to one user, but the notifier tells every open subscription, which
// would tell other people that someone else's notes changed. So it sends nothing for now; a
// later step can send it to the owner's own subscription only.
const BROADCAST_NOTE_CHANGES = false;

export function notesChanged(): void {
  if (!BROADCAST_NOTE_CHANGES) return;
  try {
    notifier?.resourcesChanged();
  } catch (error) {
    console.error(`resourcesChanged failed: ${error instanceof Error ? error.name : "unknown error"}`);
  }
}
