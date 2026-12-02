import { describe, expect, it } from "vitest";
import {
  firstDrawn,
  attachmentsOf,
  authorityOf,
  conversationFromRecord,
  exportConversation,
  messageUri,
  parseMessageUri,
  conversationKey,
  spacePointerKey,
} from "./chat";

const ALICE = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const BOB = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const CHAT = `at:space/${ALICE}/computer.spaces.chat/3lk2vqm4c7s2n`;

describe("authorityOf", () => {
  it("is the first path segment", () => {
    expect(authorityOf(CHAT)).toBe(ALICE);
    expect(authorityOf(`at:/${ALICE}/space/x.y.z/self`)).toBe(ALICE);
    expect(authorityOf("")).toBe("");
  });
});

describe("messageUri", () => {
  it("places the record inside the chat space and parses back", () => {
    const uri = messageUri(CHAT, BOB, "3lk2vqm4c7s2o");
    expect(uri).toBe(`${CHAT}/${BOB}/computer.spaces.message/3lk2vqm4c7s2o`);
    expect(parseMessageUri(uri)).toEqual({ space: CHAT, author: BOB, rkey: "3lk2vqm4c7s2o" });
  });

  it("rejects anything that is not a message in a chat", () => {
    expect(parseMessageUri(CHAT)).toBeNull();
    expect(parseMessageUri(`${CHAT}/${BOB}/computer.spaces.file/3lk2vqm4c7s2o`)).toBeNull();
    expect(
      parseMessageUri(
        `at:space/${ALICE}/computer.spaces.home/self/${BOB}/computer.spaces.message/3lk2vqm4c7s2o`,
      ),
    ).toBeNull();
    expect(parseMessageUri("https://example.com")).toBeNull();
    expect(parseMessageUri("")).toBeNull();
  });
});

describe("conversationFromRecord", () => {
  it("accepts a well-formed record", () => {
    const c = conversationFromRecord({
      rkey: "3lk2vqm4c7s2n",
      value: { space: CHAT, peer: BOB, createdAt: "2026-09-01T10:00:00.000Z" },
    });
    expect(c).toEqual({
      rkey: "3lk2vqm4c7s2n",
      space: CHAT,
      peer: BOB,
      createdAt: "2026-09-01T10:00:00.000Z",
    });
  });

  it("dates an undated record by its tid key", () => {
    const c = conversationFromRecord({
      rkey: "3lk2vqm4c7s2n",
      value: { space: CHAT, peer: BOB },
    });
    expect(c?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("rejects a space that is not a chat space", () => {
    const value = { peer: BOB, createdAt: "2026-09-01T10:00:00.000Z" };
    // Wrong space type.
    expect(
      conversationFromRecord({
        rkey: "a",
        value: { ...value, space: `at:space/${ALICE}/computer.spaces.home/self` },
      }),
    ).toBeNull();
    // Not a space URI at all.
    expect(
      conversationFromRecord({ rkey: "a", value: { ...value, space: `at://${ALICE}` } }),
    ).toBeNull();
    // Not at:// at all.
    expect(
      conversationFromRecord({ rkey: "a", value: { ...value, space: "https://example.com" } }),
    ).toBeNull();
    // A record URI inside a chat space is not the space.
    expect(
      conversationFromRecord({
        rkey: "a",
        value: { ...value, space: `${CHAT}/${BOB}/computer.spaces.message/3lk2vqm4c7s2n` },
      }),
    ).toBeNull();
  });

  it("rejects a peer that is not a DID", () => {
    expect(
      conversationFromRecord({ rkey: "a", value: { space: CHAT, peer: "bob.example.com" } }),
    ).toBeNull();
    expect(conversationFromRecord({ rkey: "a", value: { space: CHAT } })).toBeNull();
  });

  it("rejects a value that is not an object", () => {
    expect(conversationFromRecord({ rkey: "a", value: null })).toBeNull();
    expect(conversationFromRecord({ rkey: "a", value: "nope" })).toBeNull();
  });
});

describe("exportConversation", () => {
  const msg = (author: string, rkey: string, text: string, createdAt: string) => ({
    author,
    rkey,
    value: { $type: "computer.spaces.message", text, createdAt },
  });
  const handles = { [ALICE]: "alice.example.com" };
  const utc = { timeZone: "UTC" };

  it("is one line per message, oldest first, stamped and named", () => {
    const out = exportConversation(
      [
        msg(BOB, "3lk2vqm4c7s2o", "second", "2026-09-01T10:05:00.000Z"),
        msg(ALICE, "3lk2vqm4c7s2n", "first", "2026-09-01T10:00:00.000Z"),
      ],
      handles,
      utc,
    );
    expect(out).toBe(
      `[2026-09-01 10:00] @alice.example.com: first\n` +
        `[2026-09-01 10:05] ${BOB}: second\n`,
    );
  });

  it("indents the continuation lines of a multi-line message", () => {
    const out = exportConversation(
      [msg(ALICE, "3lk2vqm4c7s2n", "one\ntwo\nthree", "2026-09-01T10:00:00.000Z")],
      handles,
      utc,
    );
    expect(out).toBe(
      "[2026-09-01 10:00] @alice.example.com: one\n    two\n    three\n",
    );
  });

  it("names a writer by DID when the handle is unknown or unresolved", () => {
    const out = exportConversation(
      [msg(BOB, "3lk2vqm4c7s2n", "hi", "2026-09-01T10:00:00.000Z")],
      // useResolvedHandles returns the DID when resolution fails.
      { [BOB]: BOB },
      utc,
    );
    expect(out).toBe(`[2026-09-01 10:00] ${BOB}: hi\n`);
  });

  it("uses midnight-based 24-hour time", () => {
    const out = exportConversation(
      [msg(ALICE, "3lk2vqm4c7s2n", "late", "2026-09-01T23:59:00.000Z")],
      handles,
      utc,
    );
    expect(out.startsWith("[2026-09-01 23:59]")).toBe(true);
    const midnight = exportConversation(
      [msg(ALICE, "3lk2vqm4c7s2n", "early", "2026-09-02T00:01:00.000Z")],
      handles,
      utc,
    );
    expect(midnight.startsWith("[2026-09-02 00:01]")).toBe(true);
  });

  it("is empty for no messages", () => {
    expect(exportConversation([], handles, utc)).toBe("");
  });
});

describe("attachmentsOf", () => {
  const blob = (cid: string, mimeType = "image/png", size = 1234) => ({
    $type: "blob" as const,
    ref: { $link: cid },
    mimeType,
    size,
  });

  it("reads the attachments off a message value", () => {
    const out = attachmentsOf({
      text: "here",
      attachments: [
        { file: blob("bafyimage"), name: "photo.png", alt: "a photo" },
        { file: blob("bafyfile", "application/pdf", 9000), name: "notes.pdf" },
        { file: blob("bafybare") },
      ],
    });
    expect(out).toEqual([
      { file: blob("bafyimage"), name: "photo.png", alt: "a photo" },
      { file: blob("bafyfile", "application/pdf", 9000), name: "notes.pdf" },
      { file: blob("bafybare") },
    ]);
  });

  it("drops entries without a blob ref and keeps the rest", () => {
    const out = attachmentsOf({
      attachments: [
        null,
        "not an attachment",
        { name: "no file" },
        { file: "cid-as-string" },
        { file: { ref: {} } },
        { file: blob("bafyok"), name: 42, alt: null },
      ],
    });
    expect(out).toEqual([{ file: blob("bafyok") }]);
  });

  it("is empty for a message without attachments, or a value that is not one", () => {
    expect(attachmentsOf({ text: "plain" })).toEqual([]);
    expect(attachmentsOf({ attachments: "nope" })).toEqual([]);
    expect(attachmentsOf({ attachments: {} })).toEqual([]);
    expect(attachmentsOf(null)).toEqual([]);
    expect(attachmentsOf(undefined)).toEqual([]);
    expect(attachmentsOf("text")).toEqual([]);
  });
});

describe("conversationKey", () => {
  it("names the room by its key and its owner, so equal keys under two owners differ", () => {
    const a = conversationKey("at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/computer.spaces.chat/3mv2abc");
    const b = conversationKey("at:space/did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/computer.spaces.chat/3mv2abc");
    expect(a).toBe("3mv2abc.aaaaaaaaaaaaaaaaaaaaaaaa");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9._~:-]+$/);
  });
  it("keeps did:web authorities apart that differ only in a colon or a dash", () => {
    const x = conversationKey("at:space/did:web:example.com:user/computer.spaces.chat/k");
    const y = conversationKey("at:space/did:web:example.com-user/computer.spaces.chat/k");
    expect(x).not.toBe(y);
    for (const k of [x, y]) expect(k).toMatch(/^[A-Za-z0-9._~:-]+$/);
    const z = conversationKey("at:space/did:web:example.com%3A8080/computer.spaces.chat/k");
    expect(z).toMatch(/^[A-Za-z0-9._~:-]+$/);
    expect(z).not.toBe(x);
  });
  it("escapes a room key a record key cannot carry, and keeps the owner when the key is long", () => {
    const odd = conversationKey("at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/computer.spaces.chat/a!b*c(d)");
    expect(odd).toMatch(/^[A-Za-z0-9._~:-]+$/);
    const long = "s".repeat(512);
    const a = conversationKey(`at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/computer.spaces.chat/${long}`);
    const b = conversationKey(`at:space/did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/computer.spaces.chat/${long}`);
    expect(a.length).toBeLessThanOrEqual(512);
    expect(a).not.toBe(b);
    expect(a.endsWith(".aaaaaaaaaaaaaaaaaaaaaaaa")).toBe(true);
    // Same owner, two long keys that differ only after the cut point.
    const c = conversationKey(`at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/computer.spaces.chat/${long}x`);
    expect(c).not.toBe(a);
    expect(c.length).toBeLessThanOrEqual(512);
    expect(c).toMatch(/^[A-Za-z0-9._~:-]+$/);
  });
  it("keeps a key within 512 characters for an overlong did:web owner, and owners apart", () => {
    const path = Array.from({ length: 120 }, (_, i) => `seg${i}`).join(":");
    const x = conversationKey(`at:space/did:web:example.com:${path}/computer.spaces.chat/${"k".repeat(300)}`);
    const y = conversationKey(`at:space/did:web:example.com:${path}:more/computer.spaces.chat/${"k".repeat(300)}`);
    for (const k of [x, y]) {
      expect(k.length).toBeLessThanOrEqual(512);
      expect(k.length).toBeGreaterThan(0);
      expect(k).toMatch(/^[A-Za-z0-9._~:-]+$/);
    }
    expect(x).not.toBe(y);
  });
  it("still names a room with a plain short key as <key>.<owner>", () => {
    expect(conversationKey("at:space/did:plc:abc123/computer.spaces.chat/3mabcdefghij2")).toBe("3mabcdefghij2.abc123");
    expect(conversationKey("at:space/did:web:priya.example.com/computer.spaces.chat/3mabcdefghij2")).toBe(
      "3mabcdefghij2.priya.example.com",
    );
  });
});

describe("spacePointerKey", () => {
  const OWNER = "did:plc:abc123";
  const SKEY = "3mabcdefghij2";
  const CALENDAR = `at:space/${OWNER}/computer.spaces.calendar/${SKEY}`;
  const LIST = `at:space/${OWNER}/computer.spaces.list/${SKEY}`;

  it("keeps a calendar and a list apart that share an owner and a key", () => {
    expect(spacePointerKey(CALENDAR)).toBe("calendar.3mabcdefghij2.abc123");
    expect(spacePointerKey(LIST)).toBe("list.3mabcdefghij2.abc123");
    expect(spacePointerKey(CALENDAR)).not.toBe(spacePointerKey(LIST));
  });

  it("gives the same space the same key, however the URI is written", () => {
    const key = spacePointerKey(CALENDAR);
    expect(spacePointerKey(CALENDAR)).toBe(key);
    expect(spacePointerKey(`at:/${OWNER}/space/computer.spaces.calendar/${SKEY}/`)).toBe(key);
    expect(spacePointerKey(`  ${CALENDAR}  `)).toBe(key);
  });

  it("keeps two owners apart under the same key", () => {
    expect(spacePointerKey(CALENDAR)).not.toBe(
      spacePointerKey(`at:space/did:plc:priya456/computer.spaces.calendar/${SKEY}`),
    );
  });

  it("puts the type in front for a chat too, leaving conversationKey as it was", () => {
    const chat = `at:space/${OWNER}/computer.spaces.chat/${SKEY}`;
    expect(spacePointerKey(chat)).toBe("chat.3mabcdefghij2.abc123");
    expect(conversationKey(chat)).toBe("3mabcdefghij2.abc123");
  });

  it("stays a record key within 512 characters for a long key and an escaped did:web owner", () => {
    const long = "k".repeat(512);
    const a = spacePointerKey(`at:space/did:web:localhost%3A2583/computer.spaces.list/${long}`);
    const b = spacePointerKey(`at:space/did:web:localhost%3A2583/computer.spaces.list/${long.slice(1)}x`);
    for (const k of [a, b]) {
      expect(k.length).toBeLessThanOrEqual(512);
      expect(k).toMatch(/^[A-Za-z0-9._~:-]+$/);
      expect(k.endsWith(".localhost~25~3A2583")).toBe(true);
    }
    expect(a).not.toBe(b);
  });

  it("is a fresh TID for anything that is not a space", () => {
    for (const s of [`${CALENDAR}/${OWNER}/computer.spaces.event/3mabcdefghik2`, `at://${OWNER}`, "https://example.com", ""]) {
      expect(spacePointerKey(s)).toMatch(/^[2-7a-z]{13}$/);
    }
  });
});

describe("firstDrawn", () => {
  it("draws the newest page when following the end", () => {
    expect(firstDrawn(5000, null, 200)).toBe(4800);
    expect(firstDrawn(150, null, 200)).toBe(0);
  });

  it("keeps a pinned start as messages arrive", () => {
    expect(firstDrawn(5000, 4600, 200)).toBe(4600);
    expect(firstDrawn(5100, 4600, 200)).toBe(4600);
  });

  it("still draws a whole page after messages are removed", () => {
    expect(firstDrawn(300, 250, 200)).toBe(100);
    expect(firstDrawn(100, 250, 200)).toBe(0);
  });
});
