import { describe, expect, it, vi } from "vitest";

vi.mock("./home", async (orig) => ({
  ...(await orig<typeof import("./home")>()),
  withHomeSpace: vi.fn(),
  readHomeRecords: vi.fn(),
}));
vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  putSpaceRecord: vi.fn(),
  deleteSpaceRecord: vi.fn(),
}));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { deleteSpaceRecord, putSpaceRecord } from "./client";
import { spacePointerKey } from "./chat";
import { INVITATION_COLLECTION, readHomeRecords, withHomeSpace } from "./home";
import {
  MAX_SAVED_INVITES,
  dropInvitation,
  invitationFromRecord,
  invitationKindOf,
  invitesOverCap,
  inviteToShed,
  nameableUnasked,
  opensOnItsOwn,
  saveInvitation,
  registrableReady,
  senderHolder,
} from "./invitations";

const OWNER = "did:plc:abc123";
const PRIYA = "did:plc:priya456";
const SKEY = "3mabcdefghij2";
const spaceOf = (type: string, authority = OWNER) => `at:space/${authority}/${type}/${SKEY}`;
const CHAT = spaceOf("computer.spaces.chat");
const CALENDAR = spaceOf("computer.spaces.calendar");
const LIST = spaceOf("computer.spaces.list");
const HOME = `at:space/${OWNER}/computer.spaces.home/self`;
const RECEIVED = "2026-10-22T14:05:00.000Z";

describe("invitationKindOf", () => {
  it("knows a chat, a shared calendar, a shared list and a shared folder", () => {
    expect(invitationKindOf(CHAT)).toBe("chat");
    expect(invitationKindOf(CALENDAR)).toBe("calendar");
    expect(invitationKindOf(LIST)).toBe("list");
    expect(invitationKindOf(spaceOf("computer.spaces.folder"))).toBe("folder");
  });

  it("reads the collapsed and trailing-slash forms", () => {
    expect(invitationKindOf(`at:/${OWNER}/space/computer.spaces.calendar/${SKEY}/`)).toBe("calendar");
  });

  it("is null for a home space", () => {
    expect(invitationKindOf(HOME)).toBeNull();
  });

  it("is a space for any other type, opened in the space window", () => {
    expect(invitationKindOf(spaceOf("com.example.calendar"))).toBe("space");
    expect(invitationKindOf(spaceOf("com.example.other"))).toBe("space");
  });

  it("is null for a record inside a space, or anything that is not a space", () => {
    expect(invitationKindOf(`${CHAT}/${PRIYA}/computer.spaces.message/3mabcdefghik2`)).toBeNull();
    expect(invitationKindOf(`at://${OWNER}/computer.spaces.calendar/${SKEY}`)).toBeNull();
    expect(invitationKindOf(`https://atproto.at/uri/${CALENDAR}`)).toBeNull();
    expect(invitationKindOf("")).toBeNull();
  });
});

describe("opensOnItsOwn", () => {
  const REACHES = ["anyone", "contacts", "nobody", "open"] as const;

  it("opens a chat from a contact, and every chat with reach open", () => {
    expect(opensOnItsOwn("chat", "anyone", true)).toBe(true);
    expect(opensOnItsOwn("chat", "contacts", true)).toBe(true);
    expect(opensOnItsOwn("chat", "open", true)).toBe(true);
    expect(opensOnItsOwn("chat", "open", false)).toBe(true);
  });

  it("asks first for a chat from anyone else", () => {
    expect(opensOnItsOwn("chat", "anyone", false)).toBe(false);
    expect(opensOnItsOwn("chat", "contacts", false)).toBe(false);
  });

  it("asks first for every calendar, list and folder, a contact's too", () => {
    for (const kind of ["calendar", "list", "folder"] as const) {
      for (const reach of REACHES) {
        expect(opensOnItsOwn(kind, reach, true)).toBe(false);
        expect(opensOnItsOwn(kind, reach, false)).toBe(false);
      }
    }
  });

  it("opens nothing when nobody may invite", () => {
    expect(opensOnItsOwn("chat", "nobody", true)).toBe(false);
  });
});

describe("nameableUnasked", () => {
  it("names a did:plc sender, never a did:web one or anything else", () => {
    expect(nameableUnasked("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa")).toBe(true);
    expect(nameableUnasked("did:web:example.test")).toBe(false);
    expect(nameableUnasked("example.test")).toBe(false);
  });
});

describe("invitationFromRecord", () => {
  const RKEY = "calendar.3mabcdefghij2.abc123";
  const invite = (value: unknown) => invitationFromRecord({ rkey: RKEY, value });

  it("reads an invite to a shared calendar from its owner", () => {
    expect(
      invite({ $type: INVITATION_COLLECTION, space: CALENDAR, from: OWNER, receivedAt: RECEIVED }),
    ).toEqual({ rkey: RKEY, space: CALENDAR, kind: "calendar", from: OWNER, receivedAt: RECEIVED });
  });

  it("reads invites to a chat and to a list", () => {
    expect(invite({ space: CHAT, from: OWNER, receivedAt: RECEIVED })?.kind).toBe("chat");
    expect(invite({ space: LIST, from: OWNER, receivedAt: RECEIVED })?.kind).toBe("list");
  });

  it("reads an invite from a did:web owner", () => {
    const owner = "did:web:priya.example.com";
    const space = spaceOf("computer.spaces.list", owner);
    expect(invite({ space, from: owner, receivedAt: RECEIVED })).toMatchObject({ space, from: owner, kind: "list" });
  });

  it("gives the space in its canonical form", () => {
    expect(invite({ space: `at:/${OWNER}/space/computer.spaces.calendar/${SKEY}/`, from: OWNER })?.space).toBe(CALENDAR);
  });

  it("rejects an invite from anyone but the space's owner", () => {
    expect(invite({ space: CALENDAR, from: PRIYA, receivedAt: RECEIVED })).toBeNull();
    expect(invite({ space: spaceOf("computer.spaces.calendar", PRIYA), from: OWNER, receivedAt: RECEIVED })).toBeNull();
    expect(invite({ space: spaceOf("computer.spaces.calendar", PRIYA), from: PRIYA, receivedAt: RECEIVED })?.from).toBe(PRIYA);
  });

  it("rejects a sender that is not a DID, even the handle the space is written with", () => {
    const space = spaceOf("computer.spaces.calendar", "priya.example.com");
    expect(invite({ space, from: "priya.example.com", receivedAt: RECEIVED })).toBeNull();
    expect(invite({ space, from: PRIYA, receivedAt: RECEIVED })).toBeNull();
  });

  it("keeps an invite to a space of any other type", () => {
    expect(invite({ space: spaceOf("com.example.calendar"), from: OWNER, receivedAt: RECEIVED })?.kind).toBe("space");
  });

  it("rejects a space this computer does not open", () => {
    expect(invite({ space: HOME, from: OWNER, receivedAt: RECEIVED })).toBeNull();
    expect(
      invite({ space: `${CALENDAR}/${OWNER}/computer.spaces.event/3mabcdefghik2`, from: OWNER, receivedAt: RECEIVED }),
    ).toBeNull();
    expect(invite({ space: "https://example.com", from: OWNER, receivedAt: RECEIVED })).toBeNull();
  });

  it("rejects a record missing its space or its sender", () => {
    expect(invite({ from: OWNER, receivedAt: RECEIVED })).toBeNull();
    expect(invite({ space: CALENDAR, receivedAt: RECEIVED })).toBeNull();
    expect(invite({ space: CALENDAR, from: 42 })).toBeNull();
    expect(invite({ space: [CALENDAR], from: OWNER })).toBeNull();
  });

  it("rejects a value that is not an object", () => {
    expect(invite(null)).toBeNull();
    expect(invite(undefined)).toBeNull();
    expect(invite(CALENDAR)).toBeNull();
  });

  it("leaves the time empty when the record has none it can read", () => {
    expect(invite({ space: CALENDAR, from: OWNER })?.receivedAt).toBe("");
    expect(invite({ space: CALENDAR, from: OWNER, receivedAt: 1761141900000 })?.receivedAt).toBe("");
  });
});

describe("inviteToShed", () => {
  const invite = (from: string, at: number) => ({ from, at });

  it("lets nothing go while there is room", () => {
    expect(inviteToShed([invite("did:plc:a", 1)], 3)).toBeNull();
    expect(inviteToShed([], 3)).toBeNull();
  });

  it("lets go of the oldest from whoever sent the most, once full", () => {
    const saved = [
      invite("did:plc:a", 5),
      invite("did:plc:spam", 9),
      invite("did:plc:spam", 2),
      invite("did:plc:spam", 7),
      invite("did:plc:b", 1),
    ];
    expect(inviteToShed(saved, 5)).toEqual(invite("did:plc:spam", 2));
  });

  it("counts did:web senders under one domain as one sender", async () => {
    await registrableReady();
    const saved = [
      invite("did:plc:a", 5),
      invite("did:plc:a", 6),
      invite("did:web:u1.spam.example", 9),
      invite("did:web:u2.spam.example", 2),
      invite("did:web:spam.example:u:3", 7),
    ];
    expect(inviteToShed(saved, 5)).toEqual(invite("did:web:u2.spam.example", 2));
    expect(senderHolder("did:web:u1.Spam.example%3A8443")).toBe("did:web:spam.example");
    expect(senderHolder("did:plc:a")).toBe("did:plc:a");
    expect(senderHolder("did:web:alice.co.uk")).not.toBe(senderHolder("did:web:bob.co.uk"));
  });

  it("picks the same one whatever order the list is in", () => {
    const tied = [invite("did:plc:b", 4), invite("did:plc:a", 6), invite("did:plc:b", 3), invite("did:plc:a", 3)];
    // a and b sent two each. The tie breaks by sender, then age.
    expect(inviteToShed(tied, 4)).toEqual(invite("did:plc:a", 3));
    expect(inviteToShed([...tied].reverse(), 4)).toEqual(invite("did:plc:a", 3));
  });

  it("finds the ones to let go when another computer saved past the cap", () => {
    const saved = [invite("did:plc:a", 5), invite("did:plc:spam", 9), invite("did:plc:spam", 2), invite("did:plc:b", 1)];
    expect(invitesOverCap(saved, 4)).toEqual([]);
    expect(invitesOverCap(saved, 2)).toEqual([invite("did:plc:spam", 2), invite("did:plc:a", 5)]);
    expect(invitesOverCap([...saved].reverse(), 2)).toEqual([invite("did:plc:spam", 2), invite("did:plc:a", 5)]);
  });

  it("keeps the cap at 50 by default", () => {
    expect(MAX_SAVED_INVITES).toBe(50);
    const full = Array.from({ length: 50 }, (_, i) => invite(`did:plc:p${i % 7}`, i));
    expect(inviteToShed(full.slice(0, 49))).toBeNull();
    expect(inviteToShed(full)).toEqual(invite("did:plc:p0", 0));
  });
});

describe("saveInvitation", () => {
  const sessionFetch = async () => new Response();
  const written = () => vi.mocked(putSpaceRecord).mock.calls.map(([, at]) => at.rkey);

  it("keeps an invite under its space's key, so the same one twice is one record", async () => {
    vi.mocked(withHomeSpace).mockImplementation(async (_did, run) => run({ fetch: sessionFetch, space: HOME }));
    vi.mocked(putSpaceRecord).mockResolvedValue({});
    expect(await saveInvitation(OWNER, { space: CALENDAR, from: PRIYA })).toBe(spacePointerKey(CALENDAR));
    // Saved under another client's key, so it is rewritten there instead of duplicated.
    expect(await saveInvitation(OWNER, { space: CALENDAR, from: PRIYA }, "other-client-key")).toBe("other-client-key");
    expect(written()).toEqual([spacePointerKey(CALENDAR), "other-client-key"]);
  });
});

describe("dropInvitation", () => {
  const sessionFetch = async () => new Response();
  // An invite in my home to Priya's calendar, sent by its owner.
  const PRIYAS = spaceOf("computer.spaces.calendar", PRIYA);
  const record = (rkey: string, receivedAt: string) => ({
    collection: INVITATION_COLLECTION,
    rkey,
    cid: null,
    rev: "",
    value: { $type: INVITATION_COLLECTION, space: PRIYAS, from: PRIYA, receivedAt },
  });

  it("lets go of the invite settled here, and keeps one for the space received after it", async () => {
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch as never);
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    vi.mocked(readHomeRecords).mockResolvedValue([
      record("old-key", "2026-10-23T10:00:00.000Z"),
      record("new-key", "2026-10-23T10:05:00.000Z"),
    ]);
    await dropInvitation(OWNER, PRIYAS, Date.parse("2026-10-23T10:00:00.000Z"));
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.rkey)).toEqual(["old-key"]);
  });
});
