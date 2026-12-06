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
export function notesChanged(): void {
  try {
    notifier?.resourcesChanged();
  } catch (error) {
    console.error(`resourcesChanged failed: ${error instanceof Error ? error.name : "unknown error"}`);
  }
}
