import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { addContactRecord, updateContact, contactFromRecord } from "./contacts";
import { addCircle, saveCircle, circleFromRecord } from "./circles";
import { CIRCLE_COLLECTION, CONTACT_COLLECTION } from "./home";
import { recordJson } from "./client";
import type { SessionFetch } from "./credential";

vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: async () => ({ pds: "https://example.test" }) }));
vi.mock("./credential", async (load) => ({
  ...await load<typeof import("./credential")>(),
  getSpaceCredential: async (_did: string, fetch: SessionFetch) => ({ fetch }),
}));

const OWNER = "did:plc:owner";
const PEER = "did:plc:peer";
const OTHER = "did:plc:other";
const date = "2026-11-20T00:00:00.000Z";
const extension = { custom: ["other client"] };
const contactValue = { $type: CONTACT_COLLECTION, subject: PEER, nickname: " Alex ", note: "Met yesterday", createdAt: date, extension };
const circleValue = { $type: CIRCLE_COLLECTION, name: " Team ", members: [PEER, PEER], createdAt: date, extension };
const contact = contactFromRecord({ collection: CONTACT_COLLECTION, rkey: PEER, value: contactValue })!;
const circle = circleFromRecord({ collection: CIRCLE_COLLECTION, rkey: "team", value: circleValue })!;

let current: Record<string, unknown> | null;
let cid: string | undefined;
let writes = 0;
let loseReply = false;
let addRace = false;

beforeEach(() => {
  addRace = false;
  writes = 0;
  current = null;
  cid = undefined;
  loseReply = false;
  vi.mocked(getSessionFetch).mockResolvedValue(async (path, init) => {
    if (String(path).includes("listRecords")) {
      return Response.json({ records: current ? [{ rkey: PEER, collection: CONTACT_COLLECTION, value: current, cid, rev: "rev" }] : [] });
    }
    if (String(path).includes("createRecord")) {
      if (addRace) {
        current = contactValue;
        cid = "created-elsewhere";
        return Response.json({ error: "RecordAlreadyExists" }, { status: 400 });
      }
      current = JSON.parse(String(init?.body)).record;
      cid = `saved-${++writes}`;
      return Response.json({ uri: "at://did:plc:owner/computer.spaces.circle/team", cid });
    }
    if (String(path).includes("getRecord")) {
      return current ? Response.json({ value: current, cid }) : Response.json({ error: "RecordNotFound" }, { status: 400 });
    }
    if (!String(path).includes("putRecord")) throw new Error(String(path));
    current = JSON.parse(String(init?.body)).record;
    cid = `saved-${++writes}`;
    if (loseReply) {
      loseReply = false;
      throw new Error("Lost reply");
    }
    return Response.json({ cid });
  });
});

describe("ordinary contact and circle edits", () => {
  it("opens a newly added or previously saved contact at its actual stored version", async () => {
    const made = await addContactRecord(OWNER, { subject: PEER, nickname: "Alex" });
    expect(made).toMatchObject({ rkey: PEER, cid: "saved-1", storedValue: current });
    const edited = await updateContact(OWNER, made, { note: "Hello" });
    expect(edited).toMatchObject({ note: "Hello", cid: "saved-2" });
    const known = await addContactRecord(OWNER, { subject: PEER });
    expect(known).toEqual(edited);
    expect(writes).toBe(2);
  });

  it("keeps a contact added by another device between listing and creation", async () => {
    addRace = true;
    const known = await addContactRecord(OWNER, { subject: PEER });
    expect(known).toMatchObject({ cid: "created-elsewhere", note: contactValue.note, storedValue: contactValue });
    expect(writes).toBe(0);
  });

  it("can add members to a freshly created circle before a list refresh", async () => {
    const made = await addCircle(OWNER, "Team");
    expect(made).toMatchObject({ rkey: "team", cid: "saved-1", storedValue: current });
    const edited = await saveCircle(OWNER, { ...made, members: [PEER] }, made);
    expect(edited).toMatchObject({ name: "Team", members: [PEER], cid: "saved-2" });
    expect(writes).toBe(2);
  });

  it("keeps a newer contact note and a deleted contact untouched", async () => {
    current = { ...contactValue, note: "Another device" };
    await expect(updateContact(OWNER, contact, { nickname: "Lex" })).rejects.toThrow(/changed/);
    expect(current.note).toBe("Another device");
    current = null;
    await expect(updateContact(OWNER, contact, { nickname: "Lex" })).rejects.toThrow(/deleted/);
    expect(writes).toBe(0);
  });

  it("keeps another device's circle membership and refuses to re-create a deleted circle", async () => {
    current = { ...circleValue, members: [OTHER] };
    const rename = () => saveCircle(OWNER, { ...circle, name: "Work" }, circle);
    await expect(rename()).rejects.toThrow(/changed/);
    expect(current.members).toEqual([OTHER]);
    current = null;
    await expect(rename()).rejects.toThrow(/deleted/);
    expect(writes).toBe(0);
  });

  it("compares exact CID-less contact records, keeps extensions and recovers a lost reply", async () => {
    current = contactValue;
    loseReply = true;
    await expect(updateContact(OWNER, contact, { nickname: "Lex" })).rejects.toThrow();
    const recovered = await updateContact(OWNER, contact, { nickname: "Lex" });
    expect(recovered).toMatchObject({ nickname: "Lex", cid: "saved-1", storedValue: current });
    await updateContact(OWNER, recovered, { note: "Later" });
    expect(current).toMatchObject({ nickname: "Lex", note: "Later", extension });
    expect(writes).toBe(2);
  });

  it("compares the raw membership list and reuses the host timestamp on a circle retry", async () => {
    current = circleValue;
    loseReply = true;
    const rename = () => saveCircle(OWNER, { ...circle, name: "Work" }, circle);
    await expect(rename()).rejects.toThrow();
    const accepted = recordJson(current);
    const recovered = await rename();
    expect(recordJson(recovered.storedValue)).toBe(accepted);
    expect(recovered.cid).toBe("saved-1");
    await saveCircle(OWNER, { ...recovered, members: [PEER, OTHER] }, recovered);
    expect(current).toMatchObject({ name: "Work", members: [PEER, OTHER], extension });
    expect(writes).toBe(2);
  });
});
