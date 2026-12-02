/** Reading and saving the user's Spaces and Pebble notes. */
import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import { editSpaceRecord, type RecordVersion, type SpaceInfo } from "./client";
import type { SessionFetch } from "./credential";
import { homeSpaceUri, NOTE_COLLECTION } from "./home";
import { parseAtIdentifier } from "./uri";

export const PEBBLE_NOTE_COLLECTION = "pebble.voice.note";
export const PEBBLE_NOTES_TYPE = "pebble.voice.notes";

export interface NoteTarget {
  spaceUri: string;
  author: string;
  collection: string;
  rkey: string;
}

export interface NoteRecord extends SpaceRecord, NoteTarget {
  id: string;
  source: "spaces" | "pebble";
}

export interface NoteValue {
  $type?: string;
  title?: string;
  text?: string;
  createdAt?: string;
  updatedAt?: string;
  tags?: string[];
}

export interface NoteDraft {
  title: string;
  text: string;
  tags?: string[];
}

/** A note's id. Uses the full address so equal rkeys in different sources do not collide. */
export function noteId(target: NoteTarget): string {
  return JSON.stringify([target.spaceUri, target.author, target.collection, target.rkey]);
}

function recordObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/** The note's display fields. Malformed fields are skipped and the record is left as is. */
export function valueOfNote(note: Pick<SpaceRecord, "value">): NoteValue {
  const raw = recordObject(note.value);
  const value: NoteValue = {};
  for (const field of ["$type", "title", "text", "createdAt", "updatedAt"] as const) {
    if (typeof raw[field] === "string") value[field] = raw[field];
  }
  if (Array.isArray(raw.tags)) {
    value.tags = raw.tags.filter((tag): tag is string => typeof tag === "string");
  }
  return value;
}

/** The record to save. Changes only the fields Notes edits and keeps everything else. */
export function noteRecordForSave(
  original: NoteRecord,
  draft: NoteDraft,
  savedAt = new Date().toISOString(),
): Record<string, unknown> {
  const raw = recordObject(original.value);
  const next: Record<string, unknown> = { ...raw, text: draft.text, updatedAt: savedAt };
  if (original.collection === NOTE_COLLECTION) {
    next.$type = NOTE_COLLECTION;
    if (draft.title.trim()) next.title = draft.title.trim();
    else delete next.title;
    if (typeof raw.createdAt !== "string") next.createdAt = savedAt;
    if (draft.tags !== undefined) {
      next.tags = [...new Set(draft.tags.map((tag) => tag.trim()).filter(Boolean))].slice(0, 20);
    }
  } else if (original.collection === PEBBLE_NOTE_COLLECTION) {
    // Voice notes require only text and createdAt. Keep their other fields,
    // and set a title only if the record already has one.
    if (typeof raw.title === "string") next.title = draft.title;
  } else {
    throw new Error("This note collection cannot be edited in Notes.");
  }
  return next;
}

/**
 * Save against the version the editor opened. `saved` is the base for the
 * next edit, and `over` is the version on the host that this save replaced.
 */
export async function saveNoteDraft(
  fetch: SessionFetch,
  original: NoteRecord,
  draft: NoteDraft,
): Promise<{ saved: NoteRecord; over?: RecordVersion }> {
  const next = noteRecordForSave(original, draft);
  const out = await editSpaceRecord(fetch, original.spaceUri, original, next, { generatedUpdatedAt: true, noun: "note" });
  return { saved: { ...original, value: out.value, cid: out.cid ?? null }, over: out.over };
}

/** The spaces to read notes from: the home space plus the user's Pebble notes spaces. */
export function discoverNoteSpaces(
  did: string,
  spaces: readonly SpaceInfo[],
  target?: NoteTarget,
): string[] {
  const home = homeSpaceUri(did);
  const sources = new Set([home]);
  for (const entry of spaces) {
    if (typeof entry?.uri !== "string") continue;
    const parsed = parseAtIdentifier(entry.uri);
    if (parsed.kind === "space" && parsed.spaceType === PEBBLE_NOTES_TYPE) sources.add(parsed.uri);
  }
  if (target?.author === did &&
      (target.collection === PEBBLE_NOTE_COLLECTION ||
        (target.collection === NOTE_COLLECTION && target.spaceUri === home))) {
    const parsed = parseAtIdentifier(target.spaceUri);
    if (parsed.kind === "space") sources.add(parsed.uri);
  }
  return [...sources];
}

/** A NoteRecord, or null if the record is not a supported note by this account. */
export function noteFromRecord(did: string, spaceUri: string, record: SpaceRecord): NoteRecord | null {
  if (record.author !== did) return null;
  const source = record.collection === NOTE_COLLECTION && spaceUri === homeSpaceUri(did)
    ? "spaces"
    : record.collection === PEBBLE_NOTE_COLLECTION ? "pebble" : null;
  if (!source) return null;
  const target = { spaceUri, author: record.author, collection: record.collection, rkey: record.rkey };
  return { ...record, ...target, source, id: noteId(target) };
}

/**
 * Drop drafts that match the last saved value, so an edit that was undone
 * does not block closing or sign-out. Returns the dropped ids.
 */
export function dropSavedDrafts(
  drafts: Map<string, NoteDraft>,
  lastSaved: Map<string, string>,
  records?: Map<string, unknown>,
): string[] {
  const dropped: string[] = [];
  for (const [id, value] of [...drafts]) {
    if (lastSaved.get(id) !== JSON.stringify(value)) continue;
    drafts.delete(id);
    records?.delete(id);
    dropped.push(id);
  }
  return dropped;
}
