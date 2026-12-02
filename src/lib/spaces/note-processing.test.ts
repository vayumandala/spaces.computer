import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import {
  NOTE_AUTOMATION_COLLECTION as SETTINGS, NOTE_RECEIPT_COLLECTION as RECEIPTS,
  NoteProcessingCancelled, ensureNoteAutomation, findNoteOutput, noteReceiptKey,
  processPebbleNote, readNoteAutomation, readNoteReceipts, saveNoteAutomation,
} from "./note-processing";
import { EVENT_COLLECTION, TASK_COLLECTION, homeSpaceUri } from "./home";
import { PEBBLE_NOTE_COLLECTION, type NoteRecord } from "./notes";
import type { NoteIntent } from "./note-intent";
import type { SessionFetch } from "./credential";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import { dateToTid } from "./tid";
import { formatSpaceRecordUri } from "./uri";

const account = vi.hoisted(() => ({ active: "did:plc:me", writable: true }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("@/stores/auth", () => ({
  useActiveSession: () => null,
  useAuthStore: { getState: () => ({ activeSessionDid: account.active, sessions: [{
    did: "did:plc:me", mode: account.writable ? "explorer" : "read-only",
    grantedScopes: ["space:*?authority=*&collection=*&action=create&action=update&action=delete"],
  }] }) },
}));

const DID = "did:plc:me";
const HOME = homeSpaceUri(DID);
const SOURCE_SPACE = `at:space/${DID}/pebble.voice.notes/voice`;
const ZONE = "America/New_York";
const CREATED = "2026-10-01T16:00:00.000Z";
const note: NoteRecord = {
  id: "test", spaceUri: SOURCE_SPACE, source: "pebble", author: DID,
  collection: PEBBLE_NOTE_COLLECTION, rkey: dateToTid(new Date(CREATED)), cid: "source-cid", rev: "",
  value: { $type: PEBBLE_NOTE_COLLECTION, text: "Call Alex tomorrow", createdAt: CREATED },
};
const SOURCE = formatSpaceRecordUri(SOURCE_SPACE, DID, note.collection, note.rkey);
const task: NoteIntent = { kind: "task", record: { $type: TASK_COLLECTION, text: "Call Alex", due: "2026-10-02", createdAt: CREATED } };

type Row = { value: Record<string, unknown>; cid: string };
type Write = { $type: string; collection: string; rkey: string; value: Record<string, unknown> };

/** Fake PDS where preconditions and writes run in one transaction, as the real one does. */
function pds(withSettings = true) {
  const rows = new Map<string, Row>();
  const key = (space: string, collection: string, rkey: string) => JSON.stringify([space, collection, rkey]);
  const put = (space: string, collection: string, rkey: string, value: Record<string, unknown>, cid = "saved-cid") => {
    rows.set(key(space, collection, rkey), { value: structuredClone(value), cid });
  };
  const get = (collection: string, rkey: string) => rows.get(key(HOME, collection, rkey));
  const calls: { method: string; collection?: string; writes?: Write[] }[] = [];
  const controls: {
    homePresent: boolean; failBatch: boolean; loseReply: boolean; outputConflict: boolean;
    beforeApply?: (writes: Write[]) => Promise<void> | void;
    afterRead?: (collection: string) => void;
    readFailure?: string;
  } = { homePresent: true, failBatch: false, loseReply: false, outputConflict: false };
  put(SOURCE_SPACE, note.collection, note.rkey, note.value as Record<string, unknown>, note.cid!);
  if (withSettings) put(HOME, SETTINGS, "self", { $type: SETTINGS, enabled: true, timeZone: ZONE, createdAt: CREATED });
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch: SessionFetch = async (path, init) => {
    const url = new URL(path, "https://pds.test");
    const method = url.pathname.split("/").pop()!;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === "com.atproto.space.getRecord") {
      const collection = url.searchParams.get("collection")!;
      calls.push({ method, collection });
      if (controls.readFailure) return response({ error: controls.readFailure }, 403);
      const space = url.searchParams.get("space")!;
      if (space === HOME && !controls.homePresent) return response({ error: "SpaceNotFound" }, 400);
      const row = rows.get(key(space, collection, url.searchParams.get("rkey")!));
      controls.afterRead?.(collection);
      return row ? response(row) : response({ error: "RecordNotFound" }, 400);
    }
    calls.push({ method, writes: body?.writes });
    expect(body.repo ?? DID).toBe(DID);
    if (method === "com.atproto.space.createSpace") {
      if (controls.homePresent) return response({ error: "SpaceAlreadyExists" }, 400);
      controls.homePresent = true;
      return response({ space: HOME });
    }
    if (method === "com.atproto.space.putRecord") {
      put(body.space, body.collection, body.rkey, body.record);
      return response({ uri: "saved" });
    }
    expect(method).toBe("com.atproto.space.applyWrites");
    expect(body.space).toBe(HOME);
    expect(body.validate).toBe(false);
    await controls.beforeApply?.(body.writes);
    const transaction = new Map(rows);
    for (const write of body.writes as Write[]) {
      expect(write.$type).toBe("com.atproto.space.applyWrites#create");
      const k = key(body.space, write.collection, write.rkey);
      if (transaction.has(k) || (controls.outputConflict && write.collection !== RECEIPTS)) {
        return response({ error: "RecordAlreadyExists" }, 400);
      }
      transaction.set(k, { value: structuredClone(write.value), cid: "saved-cid" });
    }
    if (controls.failBatch) { controls.failBatch = false; return response({ error: "UpstreamFailure" }, 500); }
    rows.clear();
    for (const [k, v] of transaction) rows.set(k, v);
    if (controls.loseReply) { controls.loseReply = false; throw new TypeError("Connection lost after commit"); }
    return response({ results: body.writes.map(() => ({ $type: "com.atproto.space.applyWrites#createResult", uri: "saved", cid: "saved-cid" })) });
  };
  const records = (): SpaceRecord[] => [...rows].flatMap(([k, row]) => {
    const [space, collection, rkey] = JSON.parse(k);
    return space === HOME ? [{ collection, rkey, author: DID, rev: "", ...row }] : [];
  });
  return { fetch, rows, key, put, get, records, controls, calls,
    batches: () => calls.filter((call) => call.method === "com.atproto.space.applyWrites") };
}

beforeEach(() => { account.active = DID; account.writable = true; vi.clearAllMocks(); });
function use(host: ReturnType<typeof pds>) { vi.mocked(getSessionFetch).mockResolvedValue(host.fetch); }

describe("automation settings", () => {
  it("creates once; a paused configuration and its zone survive another browser's initialization", async () => {
    const host = pds(false); use(host);
    const first = await ensureNoteAutomation(DID, ZONE);
    const saved = await saveNoteAutomation(DID, { ...first, enabled: false, timeZone: "Europe/London" });
    expect(await ensureNoteAutomation(DID, "Asia/Tokyo")).toEqual(saved);
    expect(saved.createdAt).toBe(first.createdAt);
    expect(host.batches()).toHaveLength(1);
    expect(readNoteAutomation(host.records(), DID)).toEqual(saved);
  });

  it("returns the actual singleton winner when two browsers create different zones", async () => {
    const host = pds(false); use(host);
    const results = await Promise.all([ensureNoteAutomation(DID, ZONE), ensureNoteAutomation(DID, "Asia/Tokyo")]);
    expect(results[0]).toEqual(results[1]);
    expect(host.records()).toHaveLength(1);
    expect(results[0]).toEqual(readNoteAutomation(host.records(), DID));
  });

  it("creates the private home only on an explicit space-absent response", async () => {
    const host = pds(false); host.controls.homePresent = false; use(host);
    await ensureNoteAutomation(DID, ZONE);
    expect(host.calls.filter((call) => call.method === "com.atproto.space.createSpace")).toHaveLength(1);
    const denied = pds(false); denied.controls.readFailure = "NotAuthorized"; use(denied);
    await expect(ensureNoteAutomation(DID, ZONE)).rejects.toMatchObject({ error: "NotAuthorized" });
    expect(denied.batches()).toHaveLength(0);
  });

  it("does not replace malformed saved settings with enabled defaults", async () => {
    const host = pds(); use(host);
    host.put(HOME, SETTINGS, "self", { enabled: false, timeZone: "not-a-zone", createdAt: CREATED });
    await expect(ensureNoteAutomation(DID, ZONE)).rejects.toMatchObject({ error: "InvalidRecord" });
    expect(host.batches()).toHaveLength(0);
  });
});

describe("atomic note processing", () => {
  it("creates the receipt and task together, preserving source provenance and the capture timestamp", async () => {
    const host = pds(); use(host);
    const receipt = await processPebbleNote(DID, note, task, ZONE);
    expect(receipt).toMatchObject({ source: SOURCE, sourceCid: note.cid, capturedAt: CREATED, kind: "task", timeZone: ZONE, parserVersion: 1 });
    expect(receipt.rkey).toBe(await noteReceiptKey(SOURCE));
    expect(receipt.rkey).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.target?.rkey).toMatch(/^[2-7a-z]{13}$/);
    expect(host.batches()).toHaveLength(1);
    expect(host.batches()[0].writes).toHaveLength(2);
    expect(host.get(TASK_COLLECTION, receipt.target!.rkey)?.value).toMatchObject({ ...task.record, source: SOURCE });
    expect(readNoteReceipts(host.records(), DID).get(SOURCE)).toEqual(receipt);
  });

  it("two browsers with different decisions produce exactly one shared result", async () => {
    const host = pds(); use(host);
    let arrivals = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    host.controls.beforeApply = async () => { if (++arrivals === 2) release(); await gate; };
    const event: NoteIntent = { kind: "event", record: { title: "Alex", day: "2026-10-02", createdAt: CREATED } };
    const results = await Promise.all([processPebbleNote(DID, note, task, ZONE), processPebbleNote(DID, note, event, ZONE)]);
    expect(results[0]).toEqual(results[1]);
    expect(host.records().filter((r) => r.collection === RECEIPTS)).toHaveLength(1);
    expect(host.records().filter((r) => [TASK_COLLECTION, EVENT_COLLECTION].includes(r.collection))).toHaveLength(1);
  });

  it("a failed transaction leaves neither receipt nor output, allowing a safe retry", async () => {
    const host = pds(); use(host); host.controls.failBatch = true;
    await expect(processPebbleNote(DID, note, task, ZONE)).rejects.toMatchObject({ error: "UpstreamFailure" });
    expect(host.records().filter((r) => r.collection !== SETTINGS)).toHaveLength(0);
    await processPebbleNote(DID, note, task, ZONE);
    expect(host.records().filter((r) => r.collection !== SETTINGS)).toHaveLength(2);
  });

  it("recovers a lost acknowledgement by reading the committed receipt on retry", async () => {
    const host = pds(); use(host); host.controls.loseReply = true;
    await expect(processPebbleNote(DID, note, task, ZONE)).rejects.toThrow("Connection lost");
    const receipt = await processPebbleNote(DID, note, task, ZONE);
    expect(receipt.kind).toBe("task");
    expect(host.batches()).toHaveLength(1);
  });

  it("does not rewrite an edited output or recreate a deleted one, even after the note is edited", async () => {
    const host = pds(); use(host);
    const receipt = await processPebbleNote(DID, note, task, ZONE);
    host.put(HOME, TASK_COLLECTION, receipt.target!.rkey, { text: "My edited task", source: SOURCE, createdAt: CREATED });
    expect(await processPebbleNote(DID, note, { kind: "note" }, ZONE)).toEqual(receipt);
    expect(host.get(TASK_COLLECTION, receipt.target!.rkey)?.value.text).toBe("My edited task");
    host.rows.delete(host.key(HOME, TASK_COLLECTION, receipt.target!.rkey));
    expect(await processPebbleNote(DID, { ...note, cid: "edited" }, task, ZONE)).toEqual(receipt);
    expect(host.get(TASK_COLLECTION, receipt.target!.rkey)).toBeUndefined();
    expect(host.batches()).toHaveLength(1);
  });

  it("keeps ordinary notes in place with a receipt only", async () => {
    const host = pds(); use(host);
    const receipt = await processPebbleNote(DID, note, { kind: "note", reason: "Ambiguous time." }, ZONE);
    expect(receipt).toMatchObject({ kind: "note", reason: "Ambiguous time." });
    expect(receipt.target).toBeUndefined();
    expect(host.batches()[0].writes).toHaveLength(1);
    expect(host.rows.get(host.key(SOURCE_SPACE, note.collection, note.rkey))?.value).toEqual(note.value);
  });

  it("adopts a manual conversion, including one deleted after it was loaded", async () => {
    const host = pds(); use(host);
    host.put(HOME, EVENT_COLLECTION, "manual", { title: "My chosen event", source: SOURCE, createdAt: CREATED });
    const target = findNoteOutput(host.records(), DID, SOURCE);
    host.rows.delete(host.key(HOME, EVENT_COLLECTION, "manual"));
    const receipt = await processPebbleNote(DID, note, task, ZONE, undefined, target);
    expect(receipt).toMatchObject({ kind: "event", target });
    expect(host.batches()[0].writes).toHaveLength(1);
    expect(host.get(EVENT_COLLECTION, "manual")).toBeUndefined();
  });

  it("does not swallow an unrelated output-key conflict", async () => {
    const host = pds(); use(host); host.controls.outputConflict = true;
    await expect(processPebbleNote(DID, note, task, ZONE)).rejects.toMatchObject({ error: "RecordAlreadyExists" });
    expect(host.get(RECEIPTS, await noteReceiptKey(SOURCE))).toBeUndefined();
  });

  it("rejects a receipt for a different source at the expected key", async () => {
    const host = pds(); use(host);
    host.put(HOME, RECEIPTS, await noteReceiptKey(SOURCE), { source: SOURCE + "wrong", timeZone: ZONE, createdAt: CREATED, parserVersion: 1, kind: "note" });
    await expect(processPebbleNote(DID, note, task, ZONE)).rejects.toMatchObject({ error: "ReceiptMismatch" });
    expect(host.batches()).toHaveLength(0);
  });
});

describe("processing guards", () => {
  it("rejects another author's note before making requests", async () => {
    const host = pds(); use(host);
    await expect(processPebbleNote(DID, { ...note, author: "did:plc:other" }, task, ZONE)).rejects.toThrow("Only this account");
    expect(host.calls).toHaveLength(0);
  });

  it("stops after an account switch during the final source read", async () => {
    const host = pds(); use(host);
    host.controls.afterRead = (collection) => { if (collection === PEBBLE_NOTE_COLLECTION) account.active = "did:plc:other"; };
    await expect(processPebbleNote(DID, note, task, ZONE)).rejects.toBeInstanceOf(NoteProcessingCancelled);
    expect(host.batches()).toHaveLength(0);
  });

  it("checks a caller's pause guard again at the write", async () => {
    const host = pds(); use(host);
    let enabled = true;
    host.controls.afterRead = (collection) => { if (collection === PEBBLE_NOTE_COLLECTION) enabled = false; };
    await expect(processPebbleNote(DID, note, task, ZONE, () => enabled)).rejects.toBeInstanceOf(NoteProcessingCancelled);
    expect(host.batches()).toHaveLength(0);
  });

  it.each([{ enabled: false, timeZone: ZONE }, { enabled: true, timeZone: "Asia/Tokyo" }])(
    "honors freshly changed settings %j", async (changed) => {
      const host = pds(); use(host);
      host.put(HOME, SETTINGS, "self", { ...changed, createdAt: CREATED });
      await expect(processPebbleNote(DID, note, task, ZONE)).rejects.toBeInstanceOf(NoteProcessingCancelled);
      expect(host.batches()).toHaveLength(0);
    },
  );

  it("rejects a changed or deleted source immediately before the commit", async () => {
    const host = pds(); use(host);
    host.put(SOURCE_SPACE, note.collection, note.rkey, { text: "Actually don't call" }, "new-cid");
    await expect(processPebbleNote(DID, note, task, ZONE)).rejects.toMatchObject({ error: "SourceChanged" });
    host.rows.delete(host.key(SOURCE_SPACE, note.collection, note.rkey));
    await expect(processPebbleNote(DID, note, task, ZONE)).rejects.toMatchObject({ error: "RecordNotFound" });
    expect(host.batches()).toHaveLength(0);
  });

  it("does not write even home settings when access is read-only", async () => {
    const host = pds(false); use(host); account.writable = false;
    await expect(ensureNoteAutomation(DID, ZONE)).rejects.toBeInstanceOf(NoteProcessingCancelled);
    expect(host.calls).toHaveLength(0);
  });
});
