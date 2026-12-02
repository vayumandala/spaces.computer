"use client";

/**
 * Automatic processing of Pebble voice notes. Receipts are stored apart
 * from the tasks and events they create, so editing or deleting those does
 * not cause the note to be processed again.
 */
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { useAuthStore } from "@/stores/auth";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import {
  applySpaceWrites, createSpace, getRecord, putSpaceRecord, type SpaceWrite,
} from "./client";
import type { SessionFetch } from "./credential";
import { XrpcError, isSpaceAbsent } from "./errors";
import { EVENT_COLLECTION, HOME_TYPE, TASK_COLLECTION, homeSpaceUri } from "./home";
import { isTimeZone, noteCapturedAt } from "./note-actions";
import { PEBBLE_NOTE_COLLECTION, type NoteRecord } from "./notes";
import type { NoteIntent } from "./note-intent";
import { canWriteSpaces } from "./scopes";
import { dateToTid } from "./tid";
import { formatSpaceRecordUri, parseAtIdentifier } from "./uri";

export const NOTE_AUTOMATION_COLLECTION = "computer.spaces.noteautomation";
export const NOTE_RECEIPT_COLLECTION = "computer.spaces.notereceipt";
export const NOTE_PARSER_VERSION = 1;

export interface NoteAutomation {
  enabled: boolean;
  timeZone: string;
  createdAt: string;
  updatedAt?: string;
}

export interface NoteOutput { collection: string; rkey: string }

export interface NoteReceipt {
  rkey: string;
  source: string;
  sourceCid?: string;
  capturedAt?: string;
  timeZone: string;
  kind: "note" | "task" | "event";
  reason?: string;
  parserVersion: number;
  createdAt: string;
  target?: NoteOutput;
}

/** Called before each request. Returning false or throwing cancels processing. */
export type NoteProcessingGuard = () => boolean | void;

export class NoteProcessingCancelled extends Error {
  constructor(message = "Voice note processing stopped because the account or settings changed.") {
    super(message);
    this.name = "NoteProcessingCancelled";
  }
}

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const datetime = (value: unknown): value is string =>
  typeof value === "string" && !!noteCapturedAt({ rkey: "", value: { createdAt: value } });
const nativeKind = (collection: string): "task" | "event" | null =>
  collection === TASK_COLLECTION ? "task" : collection === EVENT_COLLECTION ? "event" : null;

function automationValue(value: unknown): NoteAutomation | null {
  const v = object(value);
  if (!v || typeof v.enabled !== "boolean" || typeof v.timeZone !== "string" ||
      !isTimeZone(v.timeZone) || !datetime(v.createdAt) ||
      (v.updatedAt !== undefined && !datetime(v.updatedAt))) return null;
  return { enabled: v.enabled, timeZone: v.timeZone, createdAt: v.createdAt,
    ...(typeof v.updatedAt === "string" ? { updatedAt: v.updatedAt } : {}) };
}

function receiptValue(value: unknown, rkey: string, did: string): NoteReceipt | null {
  const v = object(value);
  if (!v || !/^[a-f0-9]{64}$/.test(rkey) || typeof v.source !== "string" ||
      typeof v.timeZone !== "string" || !isTimeZone(v.timeZone) || !datetime(v.createdAt) ||
      !Number.isInteger(v.parserVersion) || Number(v.parserVersion) < 1 ||
      !["note", "task", "event"].includes(String(v.kind))) return null;
  const source = parseAtIdentifier(v.source);
  if (source.kind !== "space-record" || source.author.raw !== did || source.collection !== PEBBLE_NOTE_COLLECTION) return null;
  const t = object(v.target);
  let target: NoteOutput | undefined;
  if (v.kind !== "note") {
    if (!t || typeof t.collection !== "string" || nativeKind(t.collection) !== v.kind || typeof t.rkey !== "string") return null;
    const parsed = parseAtIdentifier(formatSpaceRecordUri(homeSpaceUri(did), did, t.collection, t.rkey));
    if (parsed.kind !== "space-record") return null;
    target = { collection: t.collection, rkey: t.rkey };
  } else if (v.target !== undefined) return null;
  if (v.capturedAt !== undefined && !datetime(v.capturedAt)) return null;
  if (v.sourceCid !== undefined && typeof v.sourceCid !== "string") return null;
  if (v.reason !== undefined && typeof v.reason !== "string") return null;
  return {
    rkey, source: v.source, kind: v.kind as NoteReceipt["kind"], timeZone: v.timeZone,
    parserVersion: Number(v.parserVersion), createdAt: v.createdAt,
    ...(typeof v.sourceCid === "string" ? { sourceCid: v.sourceCid } : {}),
    ...(typeof v.capturedAt === "string" ? { capturedAt: v.capturedAt } : {}),
    ...(typeof v.reason === "string" ? { reason: v.reason } : {}),
    ...(target ? { target } : {}),
  };
}

/** Read the automation settings. `records` must be the contents of this account's home space. */
export function readNoteAutomation(records: readonly SpaceRecord[], did: string): NoteAutomation | null {
  const record = records.find((r) => r.author === did && r.collection === NOTE_AUTOMATION_COLLECTION && r.rkey === "self");
  return record ? automationValue(record.value) : null;
}

export function readNoteReceipts(records: readonly SpaceRecord[], did: string): Map<string, NoteReceipt> {
  const receipts = new Map<string, NoteReceipt>();
  for (const record of records) {
    if (record.author !== did || record.collection !== NOTE_RECEIPT_COLLECTION) continue;
    const receipt = receiptValue(record.value, record.rkey, did);
    if (receipt) receipts.set(receipt.source, receipt);
  }
  return receipts;
}

/** An existing task or event made from this note, so it is linked instead of duplicated. */
export function findNoteOutput(records: readonly SpaceRecord[], did: string, source: string): NoteOutput | undefined {
  const record = records.find((r) => r.author === did && nativeKind(r.collection) && object(r.value)?.source === source);
  return record ? { collection: record.collection, rkey: record.rkey } : undefined;
}

/**
 * The receipt rkey, a SHA-256 of the source URI. Stable across parser
 * versions, edits and output deletion.
 */
export async function noteReceiptKey(source: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function assertActive(did: string, guard?: NoteProcessingGuard): void {
  const auth = useAuthStore.getState();
  const session = auth.sessions.find((s) => s.did === auth.activeSessionDid);
  if (!session || session.did !== did || session.mode === "read-only" || !canWriteSpaces(session.grantedScopes) || guard?.() === false) {
    throw new NoteProcessingCancelled();
  }
}

async function ownFetch(did: string, guard?: NoteProcessingGuard): Promise<SessionFetch> {
  assertActive(did, guard);
  const session = await getSessionFetch(did);
  if (!session) throw new XrpcError(401, "SessionExpired", "Sign in again to process notes.");
  return (path, init) => {
    // Check on every request, including home space creation, since the
    // session can change between awaits.
    assertActive(did, guard);
    return session(path, init);
  };
}

const isConflict = (error: unknown) => error instanceof XrpcError && error.error === "RecordAlreadyExists";
const isMissing = (error: unknown) => error instanceof XrpcError && error.error === "RecordNotFound";

async function readOwnRecord(fetch: SessionFetch, did: string, collection: string, rkey: string): Promise<unknown | null> {
  try {
    const result = await getRecord(fetch, null, { space: homeSpaceUri(did), repo: did, collection, rkey });
    if (!object(result.value)) throw new XrpcError(502, "InvalidRecord", "The host returned an invalid record.");
    return result.value;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readConfig(fetch: SessionFetch, did: string): Promise<NoteAutomation | null> {
  const raw = await readOwnRecord(fetch, did, NOTE_AUTOMATION_COLLECTION, "self");
  if (raw === null) return null;
  const config = automationValue(raw);
  if (!config) throw new XrpcError(502, "InvalidRecord", "The saved voice note settings are invalid.");
  return config;
}

async function readConfigWithHome(fetch: SessionFetch, did: string): Promise<NoteAutomation | null> {
  try { return await readConfig(fetch, did); }
  catch (error) {
    if (!isSpaceAbsent(error)) throw error;
    try {
      await createSpace(fetch, { type: HOME_TYPE, skey: "self", policy: { kind: "members" } });
    } catch (createError) {
      if (!(createError instanceof XrpcError && createError.error === "SpaceAlreadyExists")) throw createError;
    }
    return readConfig(fetch, did);
  }
}

export async function ensureNoteAutomation(did: string, zone: string, guard?: NoteProcessingGuard): Promise<NoteAutomation> {
  if (!isTimeZone(zone)) throw new Error("Choose a valid time zone for voice notes.");
  const fetch = await ownFetch(did, guard);
  const existing = await readConfigWithHome(fetch, did);
  if (existing) return existing;
  const config: NoteAutomation = { enabled: true, timeZone: zone, createdAt: new Date().toISOString() };
  try {
    await applySpaceWrites(fetch, { space: homeSpaceUri(did), repo: did, writes: [{
      $type: "com.atproto.space.applyWrites#create", collection: NOTE_AUTOMATION_COLLECTION,
      rkey: "self", value: { $type: NOTE_AUTOMATION_COLLECTION, ...config },
    }] });
    return config;
  } catch (error) {
    if (!isConflict(error)) throw error;
    const winner = await readConfig(fetch, did);
    if (!winner) throw error;
    return winner;
  }
}

export async function saveNoteAutomation(did: string, config: NoteAutomation, guard?: NoteProcessingGuard): Promise<NoteAutomation> {
  if (!automationValue(config)) throw new Error("Invalid voice note settings.");
  const fetch = await ownFetch(did, guard);
  const existing = await readConfigWithHome(fetch, did);
  const next = { ...config, createdAt: existing?.createdAt ?? config.createdAt, updatedAt: new Date().toISOString() };
  await putSpaceRecord(fetch, { space: homeSpaceUri(did), repo: did, collection: NOTE_AUTOMATION_COLLECTION,
    rkey: "self", record: { $type: NOTE_AUTOMATION_COLLECTION, ...next } });
  return next;
}

async function readReceipt(fetch: SessionFetch, did: string, source: string, rkey: string): Promise<NoteReceipt | null> {
  const raw = await readOwnRecord(fetch, did, NOTE_RECEIPT_COLLECTION, rkey);
  if (raw === null) return null;
  const receipt = receiptValue(raw, rkey, did);
  if (!receipt || receipt.source !== source) {
    throw new XrpcError(409, "ReceiptMismatch", "The processing record does not match the voice note.");
  }
  return receipt;
}

/**
 * Process a voice note. The receipt and any new task or event are written
 * together. A note with a receipt is not processed again.
 */
export async function processPebbleNote(
  did: string,
  note: NoteRecord,
  decision: NoteIntent,
  zone: string,
  guard?: NoteProcessingGuard,
  existingOutput?: NoteOutput,
): Promise<NoteReceipt> {
  if (note.author !== did || note.collection !== PEBBLE_NOTE_COLLECTION || note.source !== "pebble") {
    throw new Error("Only this account's Pebble voice notes can be processed.");
  }
  const source = formatSpaceRecordUri(note.spaceUri, note.author, note.collection, note.rkey);
  if (parseAtIdentifier(source).kind !== "space-record") throw new Error("The voice note has an invalid address.");
  if (!isTimeZone(zone)) throw new Error("Choose a valid time zone for voice notes.");
  const rkey = await noteReceiptKey(source);
  const fetch = await ownFetch(did, guard);
  const previous = await readReceipt(fetch, did, source, rkey);
  if (previous) return previous;

  let kind = decision.kind;
  let target = existingOutput;
  let reason = decision.kind === "note" ? decision.reason : undefined;
  let output: SpaceWrite | undefined;
  if (target) {
    const adoptedKind = nativeKind(target.collection);
    const address = parseAtIdentifier(formatSpaceRecordUri(homeSpaceUri(did), did, target.collection, target.rkey));
    if (!adoptedKind || address.kind !== "space-record") throw new Error("The linked item has an invalid address.");
    const existing = await readOwnRecord(fetch, did, target.collection, target.rkey);
    if (existing !== null && object(existing)?.source !== source) {
      throw new XrpcError(409, "SourceMismatch", "The existing item belongs to another source note.");
    }
    // If the linked item was deleted since, the note still counts as
    // handled. Do not recreate it.
    kind = adoptedKind;
    reason = "Linked to an existing item created from this note.";
  } else if (decision.kind !== "note") {
    const collection = decision.kind === "task" ? TASK_COLLECTION : EVENT_COLLECTION;
    target = { collection, rkey: dateToTid(new Date(), crypto.getRandomValues(new Uint16Array(1))[0]) };
    output = { $type: "com.atproto.space.applyWrites#create", ...target,
      value: { ...decision.record, $type: collection, source } };
  }
  const capturedAt = noteCapturedAt(note)?.toISOString();
  const receipt: NoteReceipt = {
    rkey, source, ...(note.cid ? { sourceCid: note.cid } : {}),
    ...(capturedAt ? { capturedAt } : {}), timeZone: zone, kind,
    reason: reason ?? (kind === "note" ? "Kept as a note." : "Created from the voice note."),
    parserVersion: NOTE_PARSER_VERSION, createdAt: new Date().toISOString(),
    ...(target ? { target } : {}),
  };
  const config = await readConfig(fetch, did);
  if (!config?.enabled || config.timeZone !== zone) throw new NoteProcessingCancelled();
  // Re-read the note in case it changed during the requests above. This
  // narrows the race but cannot close it, since applyWrites cannot check
  // the source CID.
  const fresh = await getRecord(fetch, null, { space: note.spaceUri, repo: did,
    collection: note.collection, rkey: note.rkey });
  if (note.cid ? fresh.cid !== note.cid : JSON.stringify(fresh.value) !== JSON.stringify(note.value)) {
    throw new XrpcError(409, "SourceChanged", "The voice note changed before it could be processed. Refresh and try again.");
  }
  const { rkey: receiptKey, ...value } = receipt;
  const writes: SpaceWrite[] = [{ $type: "com.atproto.space.applyWrites#create",
    collection: NOTE_RECEIPT_COLLECTION, rkey: receiptKey, value: { $type: NOTE_RECEIPT_COLLECTION, ...value } }];
  if (output) writes.push(output);
  try {
    await applySpaceWrites(fetch, { space: homeSpaceUri(did), repo: did, writes });
    return receipt;
  } catch (error) {
    if (!isConflict(error)) throw error;
    const winner = await readReceipt(fetch, did, source, rkey);
    if (!winner) throw error; // The conflict was on the output key, not the receipt.
    return winner;
  }
}
