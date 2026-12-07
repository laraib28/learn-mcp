import { env } from "cloudflare:workers";
import { currentIdentity, type Identity } from "./identity";

// Notes live in Workers KV, never in a variable here: the next call may reach another copy
// of the Worker, which cannot see this one's memory.

export const CATEGORIES = ["call", "visit", "email", "follow_up", "general"] as const;

export type Category = (typeof CATEGORIES)[number];

// What list_notes shows. It is saved as KV metadata, so listing never reads note bodies.
export type NoteSummary = {
  title: string;
  category: Category;
  createdAt: string;
};

export type Note = NoteSummary & { id: string; body: string };

export const ID_PATTERN = /^\d{13}-[0-9a-f]{12}$/;

// Every key starts with the company and the owner: org:<orgId>:user:<userId>:note:<noteId>.
// The company and user come from the verified sign-in (identity.ts), never from tool input, so a
// tool can only ever reach keys under its own caller's prefix. Listing uses the same prefix.
const SAFE_PART = /^[A-Za-z0-9_-]+$/;

export function notePrefix({ orgId, userId }: Pick<Identity, "orgId" | "userId">): string {
  // A colon or wildcard in an ID would let one user's prefix reach into another's.
  if (!SAFE_PART.test(orgId) || !SAFE_PART.test(userId)) throw new Error("Unexpected characters in an ID.");
  return `org:${orgId}:user:${userId}:note:`;
}

export function noteKey(identity: Pick<Identity, "orgId" | "userId">, noteId: string): string {
  return notePrefix(identity) + noteId;
}

// KV lists keys in alphabetical order. Counting down from a large number makes newer notes
// sort first, and the random part keeps two notes from the same millisecond apart.
function newId(now: number): string {
  const countdown = String(10_000_000_000_000 - now).padStart(13, "0");
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  return `${countdown}-${random}`;
}

export async function saveNote(input: { title: string; body: string; category: Category }): Promise<Note> {
  const now = Date.now();
  const note: Note = { id: newId(now), ...input, createdAt: new Date(now).toISOString() };
  const metadata: NoteSummary = { title: note.title, category: note.category, createdAt: note.createdAt };

  await env.NOTES.put(noteKey(currentIdentity(), note.id), JSON.stringify(note), { metadata });
  return note;
}

export function readNote(id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(noteKey(currentIdentity(), id), "json");
}

export async function listNoteSummaries(limit: number, cursor?: string) {
  const prefix = notePrefix(currentIdentity());
  const page = await env.NOTES.list<NoteSummary>({ prefix, limit, cursor });

  return {
    // saveNote always writes metadata; a key without it wasn't saved by this server, so skip it.
    notes: page.keys.flatMap((key) =>
      key.metadata ? [{ id: key.name.slice(prefix.length), ...key.metadata }] : [],
    ),
    nextCursor: page.list_complete ? null : page.cursor,
  };
}

// KV reports success even when the key never existed, so look first and tell the caller.
export async function removeNote(id: string): Promise<Note | null> {
  const note = await readNote(id);
  if (note) await env.NOTES.delete(noteKey(currentIdentity(), id));
  return note;
}
