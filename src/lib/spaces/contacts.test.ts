import { describe, expect, it } from "vitest";
import { contactFromRecord, matchesContact, sortContacts, type Contact } from "./contacts";
import { CONTACT_COLLECTION } from "./home";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";

const ME = "did:plc:me";

function record(over: Partial<SpaceRecord> & { value?: unknown }): SpaceRecord {
  return {
    collection: CONTACT_COLLECTION,
    rkey: "3lk2vqm4c7s2n",
    cid: null,
    rev: "3lk2vqm4c7s2n",
    author: ME,
    value: {
      $type: CONTACT_COLLECTION,
      subject: "did:plc:them",
      createdAt: "2025-03-01T12:00:00.000Z",
    },
    ...over,
  };
}

describe("contactFromRecord", () => {
  it("maps a valid record", () => {
    const c = contactFromRecord(
      record({
        value: {
          $type: CONTACT_COLLECTION,
          subject: "did:plc:them",
          nickname: "Sam",
          note: "met at the meetup",
          createdAt: "2025-03-01T12:00:00.000Z",
        },
      }),
    );
    expect(c).toMatchObject({
      rkey: "3lk2vqm4c7s2n",
      subject: "did:plc:them",
      nickname: "Sam",
      note: "met at the meetup",
      createdAt: "2025-03-01T12:00:00.000Z",
    });
  });

  it("leaves nickname and note out when they are not strings", () => {
    const c = contactFromRecord(
      record({
        value: { subject: "did:web:example.com", nickname: 7, note: null, createdAt: "x" },
      }),
    );
    expect(c).not.toBeNull();
    expect(c).not.toHaveProperty("nickname");
    expect(c).not.toHaveProperty("note");
  });

  it("falls back to the rkey's time when createdAt is missing", () => {
    const c = contactFromRecord(record({ value: { subject: "did:plc:them" } }));
    expect(c).not.toBeNull();
    // A TID rkey encodes its creation time, which is the ISO fallback.
    expect(c!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("rejects another collection", () => {
    expect(contactFromRecord(record({ collection: "computer.spaces.note" }))).toBeNull();
  });

  it("rejects a missing or malformed subject", () => {
    expect(contactFromRecord(record({ value: { createdAt: "x" } }))).toBeNull();
    expect(contactFromRecord(record({ value: { subject: "alice.example.com" } }))).toBeNull();
    expect(contactFromRecord(record({ value: { subject: 42 } }))).toBeNull();
    expect(contactFromRecord(record({ value: "not an object" }))).toBeNull();
    expect(contactFromRecord(record({ value: null }))).toBeNull();
  });
});

const contacts: Contact[] = [
  {
    rkey: "did:plc:older",
    subject: "did:plc:older",
    nickname: "Old Friend",
    createdAt: "2026-09-01T10:00:00.000Z",
  },
  { rkey: "did:plc:newer", subject: "did:plc:newer", createdAt: "2026-09-05T10:00:00.000Z" },
];

describe("sortContacts", () => {
  it("puts the newest createdAt first without touching the input", () => {
    const sorted = sortContacts(contacts);
    expect(sorted.map((c) => c.subject)).toEqual(["did:plc:newer", "did:plc:older"]);
    expect(contacts[0].subject).toBe("did:plc:older");
  });
});

describe("matchesContact", () => {
  const c = contacts[0];
  it("matches everything on an empty filter", () => {
    expect(matchesContact(c, "")).toBe(true);
    expect(matchesContact(c, "   ")).toBe(true);
  });
  it("matches nickname, handle and DID, ignoring case", () => {
    expect(matchesContact(c, "old fr")).toBe(true);
    expect(matchesContact(c, "ALICE", "alice.example.com")).toBe(true);
    expect(matchesContact(c, "plc:older")).toBe(true);
  });
  it("does not match on a handle it was not given", () => {
    expect(matchesContact(c, "alice")).toBe(false);
  });
});
