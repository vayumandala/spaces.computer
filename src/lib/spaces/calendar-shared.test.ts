/**
 * RSVPs to events in a shared calendar: event addresses inside the space,
 * RSVP record keys, and reading RSVPs back as one per person per event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import type { SessionFetch } from "./credential";

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return { ...actual, putSpaceRecord: vi.fn(), createSpaceRecord: vi.fn(), deleteSpaceRecord: vi.fn(), getRecord: vi.fn(), listWriters: vi.fn() };
});
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn() }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("./credential", () => ({ getSpaceCredential: vi.fn(), forgetSpaceCredential: vi.fn() }));

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { getSpaceCredential } from "./credential";
import {
  EVENT_TITLE_MAX,
  RSVP_ANSWERS,
  RSVP_COLLECTION,
  answerEvent,
  clearAnswer,
  eventUriIn,
  eventFromRecord,
  moveEvent,
  rsvpKey,
  rsvpsByEvent,
  saveEvent,
  type CalEvent,
} from "./calendar";
import { createSpaceRecord, deleteSpaceRecord, getRecord, listWriters, putSpaceRecord } from "./client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { XrpcError } from "./errors";
import { EVENT_COLLECTION } from "./home";
import { recordUriIn } from "./shared";
import { parseAtIdentifier } from "./uri";

const OWNER = "did:plc:abc123";
const PRIYA = "did:plc:priya456";
const SAM = "did:plc:sam789";
const CALENDAR = `at:space/${OWNER}/computer.spaces.calendar/3mabcdefghij2`;
const HOME = `at:space/${OWNER}/computer.spaces.home/self`;

const isHome = (space: string) => space.endsWith("/computer.spaces.home/self");
/** The original in the home space, as a move's checks read it. */
const SOURCE = { value: {}, cid: "src" };

/**
 * My repo's records per space. Anything else is not found. A move's checks
 * read the home original as `source` (null when gone). After a failed
 * delete, the next read of it comes from `held`.
 */
function recordsAt(held: Record<string, unknown>, source: { value: unknown; cid: string } | null = SOURCE) {
  const failedDeletes = () => vi.mocked(deleteSpaceRecord).mock.settledResults.filter((r) => r.type === "rejected").length;
  let answered = failedDeletes();
  vi.mocked(getRecord).mockImplementation(async (_f, _host, { space }) => {
    if (isHome(space)) {
      const failed = failedDeletes();
      const afterFailedDelete = failed > answered;
      answered = failed;
      if (!afterFailedDelete && source) return source;
      if (!afterFailedDelete) throw new XrpcError(400, "RecordNotFound", "Could not locate record");
    }
    if (space in held) return { value: held[space], cid: "held" };
    throw new XrpcError(400, "RecordNotFound", "Could not locate record");
  });
}
const EVENT_RKEY = "3mabcdefghik2";
/** Priya's event in the owner's calendar. */
const EVENT = `${CALENDAR}/${PRIYA}/computer.spaces.event/${EVENT_RKEY}`;
/** The owner's own event in the same calendar. */
const OTHER_EVENT = `${CALENDAR}/${OWNER}/computer.spaces.event/3mabcdefghil2`;
const T1 = "2026-10-20T09:00:00.000Z";
const T2 = "2026-10-21T18:30:00.000Z";

/** An RSVP record in its writer's repo in the calendar. */
function rsvp(author: string, value: unknown, rkey = rsvpKey(PRIYA, EVENT_RKEY)): SpaceRecord {
  return { collection: RSVP_COLLECTION, rkey, cid: null, rev: "3mabcdefghim2", author, value };
}

/** An RSVP to EVENT made at `at` and never changed. */
function answer(a: unknown, at: string, more: Record<string, unknown> = {}) {
  return { $type: RSVP_COLLECTION, event: EVENT, answer: a, createdAt: at, updatedAt: at, ...more };
}

describe("eventUriIn", () => {
  it("is the event's address inside the calendar space, and parses back", () => {
    const uri = eventUriIn(CALENDAR, PRIYA, EVENT_RKEY);
    expect(uri).toBe(EVENT);
    const parsed = parseAtIdentifier(uri);
    expect(parsed.kind).toBe("space-record");
    if (parsed.kind !== "space-record") return;
    expect(parsed.space).toBe(CALENDAR);
    expect(parsed.author.raw).toBe(PRIYA);
    expect(parsed.collection).toBe(EVENT_COLLECTION);
    expect(parsed.rkey).toBe(EVENT_RKEY);
  });

  it("is the address recordUriIn gives the same event", () => {
    expect(eventUriIn(CALENDAR, PRIYA, EVENT_RKEY)).toBe(recordUriIn(CALENDAR, PRIYA, EVENT_COLLECTION, EVENT_RKEY));
  });
});

describe("rsvpKey", () => {
  it("is the event's key and its writer", () => {
    expect(rsvpKey(PRIYA, EVENT_RKEY)).toBe("3mabcdefghik2.priya456");
    expect(rsvpKey("did:web:priya.example.com", EVENT_RKEY)).toBe("3mabcdefghik2.priya.example.com");
  });

  it("is the same every time for the same event", () => {
    expect(rsvpKey(PRIYA, EVENT_RKEY)).toBe(rsvpKey(PRIYA, EVENT_RKEY));
    expect(rsvpKey("did:web:localhost%3A2583", EVENT_RKEY)).toBe(rsvpKey("did:web:localhost%3A2583", EVENT_RKEY));
  });

  it("is different for another event, or for the same key from another writer", () => {
    const keys = [
      rsvpKey(PRIYA, EVENT_RKEY),
      rsvpKey(PRIYA, "3mabcdefghil2"),
      rsvpKey(SAM, EVENT_RKEY),
      rsvpKey(OWNER, EVENT_RKEY),
      rsvpKey("did:web:priya.example.com", EVENT_RKEY),
      rsvpKey("did:web:example.com", EVENT_RKEY),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("uses only characters a record key may carry", () => {
    for (const author of [
      PRIYA,
      "did:web:priya.example.com",
      "did:web:localhost%3A2583",
      "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK",
    ]) {
      const key = rsvpKey(author, EVENT_RKEY);
      expect(key).toMatch(/^[A-Za-z0-9._:~-]{1,512}$/);
      expect(key).not.toMatch(/^\.{1,2}$/);
    }
  });

  it("is at most 512 characters, the event's key first", () => {
    const longWeb = `did:web:${Array.from({ length: 120 }, (_, i) => `part${i}`).join(".")}.example.com`;
    expect(longWeb.length).toBeGreaterThan(512);
    const key = rsvpKey(longWeb, EVENT_RKEY);
    expect(key.length).toBeLessThanOrEqual(512);
    expect(key.startsWith(`${EVENT_RKEY}.part0.part1.`)).toBe(true);
  });

  // Escaping is one to one, so did:web:localhost%3A2583 and
  // did:web:localhost-3A2583 get different keys.
  it("keeps apart two writers whose DIDs differ only in a percent-escape or a dash", () => {
    expect(rsvpKey("did:web:localhost%3A2583", EVENT_RKEY)).not.toBe(rsvpKey("did:web:localhost-3A2583", EVENT_RKEY));
  });
});

describe("rsvpsByEvent", () => {
  it("files an answer that names its event in the old form under the new one", () => {
    const old = EVENT.replace(/^at:space\/([^/]+)\//, "at://$1/space/");
    const out = rsvpsByEvent([rsvp(SAM, answer("going", T1, { event: old }))]);
    expect([...out.keys()]).toEqual([EVENT]);
    expect(out.get(EVENT)?.[0].event).toBe(EVENT);
  });

  it("gathers each writer's answer under the event it answers", () => {
    const out = rsvpsByEvent([
      rsvp(SAM, answer("going", T1)),
      rsvp(OWNER, answer("maybe", T2, { note: "  bringing the salad  " })),
      rsvp(SAM, answer("no", T1, { event: OTHER_EVENT }), rsvpKey(OWNER, "3mabcdefghil2")),
    ]);
    expect([...out.keys()]).toEqual([EVENT, OTHER_EVENT]);
    expect(out.get(EVENT)).toEqual([
      {
        rkey: rsvpKey(PRIYA, EVENT_RKEY),
        keys: [rsvpKey(PRIYA, EVENT_RKEY)],
        author: SAM,
        event: EVENT,
        answer: "going",
        createdAt: T1,
        updatedAt: T1,
      },
      {
        rkey: rsvpKey(PRIYA, EVENT_RKEY),
        keys: [rsvpKey(PRIYA, EVENT_RKEY)],
        author: OWNER,
        event: EVENT,
        answer: "maybe",
        note: "bringing the salad",
        createdAt: T2,
        updatedAt: T2,
      },
    ]);
    expect(out.get(OTHER_EVENT)).toEqual([
      {
        rkey: rsvpKey(OWNER, "3mabcdefghil2"),
        keys: [rsvpKey(OWNER, "3mabcdefghil2")],
        author: SAM,
        event: OTHER_EVENT,
        answer: "no",
        createdAt: T1,
        updatedAt: T1,
      },
    ]);
  });

  it("takes every answer the lexicon knows", () => {
    const writers = [OWNER, PRIYA, SAM];
    const out = rsvpsByEvent(RSVP_ANSWERS.map((a, i) => rsvp(writers[i], answer(a, T1))));
    expect(out.get(EVENT)?.map((r) => [r.author, r.answer])).toEqual([
      [OWNER, "going"],
      [PRIYA, "maybe"],
      [SAM, "no"],
    ]);
  });

  it("gathers thousands of one writer's answers to one event without slowing to a crawl", () => {
    const many = Array.from({ length: 20_000 }, (_, i) => rsvp(SAM, answer("going", T1), `key-${String(i).padStart(5, "0")}`));
    const started = performance.now();
    const out = rsvpsByEvent(many).get(EVENT)!;
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(out).toHaveLength(1);
    expect(out[0].keys).toHaveLength(20_000);
    expect(out[0].keys[0]).toBe("key-00000");
  });

  it("counts a writer once per event, by the newest answer, in the place they first had", () => {
    // Sam answered from another client under its own key, then changed it here.
    const first = rsvp(SAM, answer("going", T1), "other-client-key");
    const priya = rsvp(PRIYA, answer("maybe", "2026-10-20T10:00:00.000Z"));
    const changed = rsvp(SAM, answer("no", T1, { updatedAt: T2 }));
    expect(rsvpsByEvent([first, priya, changed]).get(EVENT)).toEqual([
      {
        rkey: rsvpKey(PRIYA, EVENT_RKEY),
        keys: ["other-client-key", rsvpKey(PRIYA, EVENT_RKEY)].sort(),
        author: SAM,
        event: EVENT,
        answer: "no",
        createdAt: T1,
        updatedAt: T2,
      },
      {
        rkey: rsvpKey(PRIYA, EVENT_RKEY),
        keys: [rsvpKey(PRIYA, EVENT_RKEY)],
        author: PRIYA,
        event: EVENT,
        answer: "maybe",
        createdAt: "2026-10-20T10:00:00.000Z",
        updatedAt: "2026-10-20T10:00:00.000Z",
      },
    ]);
    // An older RSVP read after a newer one doesn't replace it.
    expect(rsvpsByEvent([changed, priya, first]).get(EVENT)?.map((r) => [r.author, r.answer])).toEqual([
      [SAM, "no"],
      [PRIYA, "maybe"],
    ]);
  });

  it("dates an answer by its createdAt when it was never changed, and leaves createdAt empty when there is none", () => {
    const only = (value: unknown) => rsvpsByEvent([rsvp(SAM, value)]).get(EVENT)?.[0];
    expect(only({ event: EVENT, answer: "going", createdAt: T1 })).toMatchObject({ createdAt: T1, updatedAt: T1 });
    expect(only({ event: EVENT, answer: "going", updatedAt: T2 })).toMatchObject({ createdAt: "", updatedAt: T2 });
    expect(only({ event: EVENT, answer: "going" })).toMatchObject({ createdAt: "", updatedAt: "" });
  });

  it("is the writer whose repo the answer is in, whatever the record says", () => {
    const out = rsvpsByEvent([rsvp(SAM, answer("going", T1, { author: PRIYA }))]);
    expect(out.get(EVENT)?.map((r) => r.author)).toEqual([SAM]);
  });

  it("ignores malformed answers", () => {
    const out = rsvpsByEvent([
      rsvp(SAM, answer("going", T1, { event: 42 })),
      rsvp(SAM, answer("going", T1, { event: undefined })),
      rsvp(SAM, answer("yes", T1)),
      rsvp(SAM, answer("Going", T1)),
      rsvp(SAM, answer("", T1)),
      rsvp(SAM, answer(undefined, T1)),
      rsvp(SAM, { event: EVENT }),
      rsvp(SAM, null),
      rsvp(SAM, "going"),
      { ...rsvp(SAM, answer("going", T1)), collection: EVENT_COLLECTION },
      { ...rsvp(SAM, answer("going", T1)), collection: "computer.spaces.about" },
    ]);
    expect(out.size).toBe(0);
  });

  it("does not let a malformed answer replace a good one", () => {
    const out = rsvpsByEvent([
      rsvp(SAM, answer("going", T1)),
      rsvp(SAM, answer("never", "2026-12-31T00:00:00.000Z"), "other-client-key"),
    ]);
    expect(out.get(EVENT)?.map((r) => r.answer)).toEqual(["going"]);
  });

  it("keeps a note only when it has words, trimmed", () => {
    const withNote = (note: unknown) => rsvpsByEvent([rsvp(SAM, answer("going", T1, { note }))]).get(EVENT)?.[0];
    expect(withNote("  bringing chairs \n")?.note).toBe("bringing chairs");
    expect(withNote("   ")).not.toHaveProperty("note");
    expect(withNote(42)).not.toHaveProperty("note");
  });

  it("is empty when there are no answers", () => {
    expect(rsvpsByEvent([]).size).toBe(0);
  });

  // Datetimes with an offset (allowed by the lexicon) are compared as
  // instants, not as text.
  it("compares answer times as times, not as text", () => {
    // 09:00 at -04:00 is 13:00 UTC, an hour after the 12:00 UTC RSVP.
    const out = rsvpsByEvent([
      rsvp(SAM, answer("going", "2026-10-22T12:00:00.000Z")),
      rsvp(SAM, answer("no", "2026-10-22T09:00:00.000-04:00"), "other-client-key"),
    ]);
    expect(out.get(EVENT)?.map((r) => r.answer)).toEqual(["no"]);
  });
});

describe("answerEvent", () => {
  const NOW = new Date("2026-10-22T15:00:00.000Z");
  const sessionFetch: SessionFetch = async () => new Response();
  const written = () => vi.mocked(putSpaceRecord).mock.calls.map(([, input]) => input);

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    vi.mocked(putSpaceRecord).mockResolvedValue({ uri: `${CALENDAR}/${SAM}/${RSVP_COLLECTION}/k`, cid: "bafyreicid" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes a first answer in my repo in the calendar, under the event's key", async () => {
    await answerEvent(SAM, CALENDAR, { author: PRIYA, rkey: EVENT_RKEY }, "going");
    expect(vi.mocked(putSpaceRecord).mock.calls[0][0]).toBe(sessionFetch);
    expect(written()).toEqual([
      {
        space: CALENDAR,
        repo: SAM,
        collection: RSVP_COLLECTION,
        rkey: rsvpKey(PRIYA, EVENT_RKEY),
        record: {
          $type: RSVP_COLLECTION,
          event: EVENT,
          answer: "going",
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
        },
      },
    ]);
  });

  it("rewrites the answer it changes, keeping its key and when it was first given", async () => {
    // Made on the 20th from another client, changed on the 21st, then changed again now.
    const [previous] = rsvpsByEvent([rsvp(SAM, answer("going", T1, { updatedAt: T2 }), "other-client-key")]).get(EVENT)!;
    await answerEvent(SAM, CALENDAR, { author: PRIYA, rkey: EVENT_RKEY }, "maybe", "  running late  ", previous);
    expect(written()).toEqual([
      {
        space: CALENDAR,
        repo: SAM,
        collection: RSVP_COLLECTION,
        rkey: "other-client-key",
        record: {
          $type: RSVP_COLLECTION,
          event: EVENT,
          answer: "maybe",
          note: "running late",
          createdAt: T1,
          updatedAt: NOW.toISOString(),
        },
      },
    ]);
  });

  it("leaves out a blank note", async () => {
    await answerEvent(SAM, CALENDAR, { author: PRIYA, rkey: EVENT_RKEY }, "no", "   ");
    expect(written()[0].record).not.toHaveProperty("note");
  });

  it("asks to sign in again when there is no session", async () => {
    vi.mocked(getSessionFetch).mockResolvedValue(null);
    await expect(answerEvent(SAM, CALENDAR, { author: PRIYA, rkey: EVENT_RKEY }, "going")).rejects.toMatchObject({
      status: 401,
      error: "SessionExpired",
    });
    expect(putSpaceRecord).not.toHaveBeenCalled();
  });

  // The rsvp lexicon limits a note to 300 graphemes and 3000 bytes. Writes
  // are not validated, so answerEvent cuts the note itself.
  it("keeps a note within the lexicon's 300 graphemes", async () => {
    await answerEvent(SAM, CALENDAR, { author: PRIYA, rkey: EVENT_RKEY }, "going", "Bringing chairs. ".repeat(60));
    const note = (written()[0].record as { note?: string }).note ?? "";
    const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(note)].length;
    expect(graphemes).toBeLessThanOrEqual(300);
  });
});

describe("saveEvent in a shared calendar", () => {
  const initial = { $type: EVENT_COLLECTION, title: "Dinner", day: "2026-10-24", createdAt: T1 };
  const origin = (value: object = initial, cid: string | null = "first"): CalEvent => ({
    ...eventFromRecord({ collection: EVENT_COLLECTION, rkey: EVENT_RKEY, cid, rev: "", author: SAM, value })!,
    recordRkey: EVENT_RKEY,
    space: CALENDAR,
    author: SAM,
  });

  function host(value: object | null = initial, cid: string | null = "first") {
    const writes: { space: string; repo: string; collection: string; rkey: string; record: typeof initial & Record<string, unknown> }[] = [];
    const fetch: SessionFetch = async (path, init) => {
      if (path.startsWith("/xrpc/com.atproto.space.getRecord?")) {
        return value ? Response.json({ value, cid }) : Response.json({ error: "RecordNotFound" }, { status: 400 });
      }
      expect(path).toBe("/xrpc/com.atproto.space.putRecord");
      writes.push(JSON.parse(String(init?.body)));
      return Response.json({ cid: "second" });
    };
    vi.mocked(getSessionFetch).mockResolvedValue(fetch);
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    return writes;
  }

  it("writes nothing into a calendar that no longer lets me in", async () => {
    const writes = host();
    vi.mocked(getSpaceCredential).mockRejectedValue(new Error("NotAuthorized"));
    await expect(saveEvent(SAM, origin(), CALENDAR)).rejects.toThrow("NotAuthorized");
    expect(writes).toHaveLength(0);
  });

  it("checks the opened event, writes into its author's repo, and returns the fitted values", async () => {
    const stored = { ...initial, roomId: 17 };
    const writes = host(stored);
    const original = origin(stored);
    const { saved: written } = await saveEvent(SAM, { ...original, title: "Dinner ".repeat(600), location: " " }, CALENDAR, original);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ space: CALENDAR, repo: SAM, collection: EVENT_COLLECTION, rkey: EVENT_RKEY });
    const record = writes[0].record;
    expect([...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(record.title)].length).toBe(EVENT_TITLE_MAX.graphemes);
    expect(record).toMatchObject({ roomId: 17, day: initial.day, createdAt: T1 });
    expect(record).not.toHaveProperty("location");
    expect(written).toMatchObject({ title: record.title, storedValue: record, cid: "second", space: CALENDAR, author: SAM, recordRkey: EVENT_RKEY });
    expect(written).not.toHaveProperty("location");
  });

  it("compares the raw version on hosts without CIDs, including fields normalized for display", async () => {
    const stored = { ...initial, title: "  Dinner ", roomId: 17 };
    const writes = host(stored, null);
    const original = origin(stored, null);
    expect(original.title).toBe("Dinner");
    await saveEvent(SAM, { ...original, day: "2026-10-25" }, CALENDAR, original);
    expect(writes[0].record).toMatchObject({ title: "Dinner", day: "2026-10-25", roomId: 17 });
  });

  it.each([
    ["the date changed", { ...initial, day: "2026-10-26" }],
    ["another client changed an unknown field", { ...initial, roomId: 22 }],
    ["the event was deleted", null],
  ] as const)("keeps another client's changes when %s", async (_why, value) => {
    const original = origin(initial, null);
    const writes = host(value, null);
    await expect(saveEvent(SAM, { ...original, notes: "Bring chairs" }, CALENDAR, original)).rejects.toThrow(/changed|deleted/);
    expect(writes).toHaveLength(0);
  });

  it("recovers an acknowledged event and its timestamp after losing the write response", async () => {
    const original = origin();
    const writes = host({ ...initial, title: "Supper", updatedAt: T2 }, "acknowledged");
    const { saved: recovered, over } = await saveEvent(SAM, { ...original, title: "Supper" }, CALENDAR, original);
    expect(recovered).toMatchObject({ cid: "acknowledged", updatedAt: T2 });
    // Nothing was written this time, so nothing was replaced.
    expect(over).toBeUndefined();
    expect(writes).toHaveLength(0);
  });
});

describe("clearAnswer", () => {
  const sessionFetch: SessionFetch = async () => new Response();
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
  });

  it("deletes every answer of mine to the event, under any key, so it does not come back", async () => {
    const [mine] = rsvpsByEvent([
      rsvp(SAM, answer("going", T1), "other-client-key"),
      rsvp(SAM, answer("maybe", T2)),
    ]).get(EVENT)!;
    await clearAnswer(SAM, CALENDAR, { author: PRIYA, rkey: EVENT_RKEY }, mine);
    const deleted = vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => [at.space, at.repo, at.collection, at.rkey]);
    expect(deleted.map((d) => d[3]).sort()).toEqual(["other-client-key", rsvpKey(PRIYA, EVENT_RKEY)].sort());
    expect(deleted.every((d) => d[0] === CALENDAR && d[1] === SAM && d[2] === RSVP_COLLECTION)).toBe(true);
  });

  it("deletes the key answerEvent writes when nothing was read back yet", async () => {
    await clearAnswer(SAM, CALENDAR, { author: PRIYA, rkey: EVENT_RKEY });
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.rkey)).toEqual([rsvpKey(PRIYA, EVENT_RKEY)]);
  });

  it("counts a key that holds nothing as cleared, and still fails on any other error", async () => {
    const [mine] = rsvpsByEvent([rsvp(SAM, answer("going", T1), "other-client-key")]).get(EVENT)!;
    vi.mocked(deleteSpaceRecord).mockImplementation(async (_f, at) => {
      if (at.rkey === rsvpKey(PRIYA, EVENT_RKEY)) throw new XrpcError(400, "RecordNotFound", "Could not locate record");
    });
    await expect(clearAnswer(SAM, CALENDAR, { author: PRIYA, rkey: EVENT_RKEY }, mine)).resolves.toBeUndefined();

    vi.mocked(deleteSpaceRecord).mockRejectedValue(new XrpcError(500, "InternalServerError", "boom"));
    await expect(clearAnswer(SAM, CALENDAR, { author: PRIYA, rkey: EVENT_RKEY }, mine)).rejects.toMatchObject({
      status: 500,
    });
  });
});

describe("moveEvent into a shared calendar", () => {
  const sessionFetch: SessionFetch = async () => new Response();
  const HOME_RKEY = "3mhomeevent22";
  const event = (over: Partial<CalEvent> = {}): CalEvent => ({
    rkey: HOME_RKEY,
    title: "Dinner",
    day: "2026-10-24",
    createdAt: T1,
    tz: "America/New_York",
    cid: "src",
    ...over,
  });
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    vi.mocked(createSpaceRecord).mockResolvedValue({ uri: `${CALENDAR}/${OWNER}/${EVENT_COLLECTION}/${HOME_RKEY}`, cid: "c" });
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    recordsAt({});
  });

  it("writes the copy under the original's key, after asking the calendar's host afresh, then deletes the original", async () => {
    const moved = await moveEvent(OWNER, event(), null, CALENDAR);
    expect(moved).toMatchObject({ rkey: HOME_RKEY, space: CALENDAR, author: OWNER, title: "Dinner" });
    const [, put] = vi.mocked(createSpaceRecord).mock.calls[0];
    expect([put.space, put.rkey]).toEqual([CALENDAR, HOME_RKEY]);
    expect(putSpaceRecord).not.toHaveBeenCalled();
    expect(getSpaceCredential).toHaveBeenCalledWith(OWNER, expect.anything(), CALENDAR, { maxAgeMs: 0 });
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.rkey)).toEqual([HOME_RKEY]);
  });

  it("refuses a move whose copy the shared calendar would cut, before writing anything", async () => {
    await expect(moveEvent(OWNER, event({ notes: "n".repeat(20001) }), null, CALENDAR)).rejects.toMatchObject({
      message: "The notes are too long for a shared calendar.",
    });
    await expect(moveEvent(OWNER, event({ title: "t".repeat(2001) }), null, CALENDAR)).rejects.toMatchObject({
      message: "The title is too long for a shared calendar.",
    });
    expect(createSpaceRecord).not.toHaveBeenCalled();
    expect(deleteSpaceRecord).not.toHaveBeenCalled();
  });

  it("never deletes the copy when the original's delete fails; done only when the original is gone", async () => {
    vi.mocked(deleteSpaceRecord).mockRejectedValue(new Error("host down"));
    recordsAt({ [HOME]: {} });
    await expect(moveEvent(OWNER, event(), null, CALENDAR)).rejects.toThrow("host down");
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.rkey)).toEqual([HOME_RKEY]);

    recordsAt({});
    expect(await moveEvent(OWNER, event(), null, CALENDAR)).toMatchObject({ rkey: HOME_RKEY });
  });

  it("finishes a retried move over the copy from the first try, writing nothing", async () => {
    const first = vi.mocked(createSpaceRecord);
    await moveEvent(OWNER, event(), null, CALENDAR).catch(() => {});
    const copy = first.mock.calls[0][1].record as Record<string, unknown>;
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    // Same content, different times.
    recordsAt({ [CALENDAR]: { ...copy, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" } });
    expect(await moveEvent(OWNER, event(), null, CALENDAR)).toMatchObject({ rkey: HOME_RKEY, space: CALENDAR });
    expect(createSpaceRecord).not.toHaveBeenCalled();
    expect(putSpaceRecord).not.toHaveBeenCalled();
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.rkey)).toEqual([HOME_RKEY]);
  });

  it("keeps both when the copy from the first try was edited since", async () => {
    const first = vi.mocked(createSpaceRecord);
    await moveEvent(OWNER, event(), null, CALENDAR);
    const copy = first.mock.calls[0][1].record as Record<string, unknown>;
    vi.mocked(createSpaceRecord).mockClear();
    vi.mocked(deleteSpaceRecord).mockClear();
    recordsAt({ [CALENDAR]: { ...copy, title: "Dinner at eight" } });
    await expect(moveEvent(OWNER, event(), null, CALENDAR)).rejects.toThrow("Both copies are kept.");
    expect(createSpaceRecord).not.toHaveBeenCalled();
    expect(putSpaceRecord).not.toHaveBeenCalled();
    expect(deleteSpaceRecord).not.toHaveBeenCalled();
  });

  it("moves nothing when the original changed since the editor opened it", async () => {
    vi.mocked(getRecord).mockImplementation(async (_f, _h, { space }) => {
      if (space === HOME) return { value: { title: "Dinner at 8" }, cid: "newer" };
      throw new XrpcError(400, "RecordNotFound", "Could not locate record");
    });
    await expect(moveEvent(OWNER, event({ cid: "opened" }), null, CALENDAR)).rejects.toThrow(
      "The event changed since you opened it. Nothing was moved.",
    );
    expect(createSpaceRecord).not.toHaveBeenCalled();
    expect(deleteSpaceRecord).not.toHaveBeenCalled();
  });

  it("keeps both when the original changes while the copy is written", async () => {
    let cid = "opened";
    vi.mocked(getRecord).mockImplementation(async (_f, _h, { space }) => {
      if (space === HOME) return { value: {}, cid };
      throw new XrpcError(400, "RecordNotFound", "Could not locate record");
    });
    vi.mocked(createSpaceRecord).mockImplementation(async () => {
      cid = "newer";
      return { uri: `${CALENDAR}/${OWNER}/${EVENT_COLLECTION}/${HOME_RKEY}`, cid: "c" };
    });
    await expect(moveEvent(OWNER, event({ cid: "opened" }), null, CALENDAR)).rejects.toThrow(
      "The event changed since you opened it. Both copies are kept.",
    );
    expect(createSpaceRecord).toHaveBeenCalledTimes(1);
    expect(deleteSpaceRecord).not.toHaveBeenCalled();
  });

  it("counts a retry as done when the original is gone and the copy is already there", async () => {
    const first = vi.mocked(createSpaceRecord);
    await moveEvent(OWNER, event(), null, CALENDAR);
    const copy = first.mock.calls[0][1].record;
    first.mockClear();
    vi.mocked(deleteSpaceRecord).mockClear();
    recordsAt({ [CALENDAR]: copy }, null);
    expect(await moveEvent(OWNER, event({ cid: "opened" }), null, CALENDAR)).toMatchObject({ rkey: HOME_RKEY, space: CALENDAR });
    expect(createSpaceRecord).not.toHaveBeenCalled();
    expect(deleteSpaceRecord).not.toHaveBeenCalled();
  });

  it("moves an original this editor saved since opening it", async () => {
    vi.mocked(getRecord).mockImplementation(async (_f, _h, { space }) => {
      if (space === HOME) return { value: {}, cid: "saved" };
      throw new XrpcError(400, "RecordNotFound", "Could not locate record");
    });
    expect(await moveEvent(OWNER, event({ cid: "opened" }), null, CALENDAR, ["opened", "saved"])).toMatchObject({
      space: CALENDAR,
    });
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.rkey)).toEqual([HOME_RKEY]);
  });

  it("creates the copy in a calendar my repo has never written to", async () => {
    vi.mocked(getRecord).mockImplementation(async (_f, _h, { space }) => {
      if (isHome(space)) return SOURCE;
      if (space === CALENDAR) throw new XrpcError(400, "RepoNotFound", "Could not find repo");
      throw new XrpcError(400, "RecordNotFound", "Could not locate record");
    });
    expect(await moveEvent(OWNER, event(), null, CALENDAR)).toMatchObject({ rkey: HOME_RKEY, space: CALENDAR });
    expect(createSpaceRecord).toHaveBeenCalledTimes(1);
  });

  it("takes a create whose answer was lost when the copy there is this one", async () => {
    let placed: unknown = null;
    vi.mocked(getRecord).mockImplementation(async (_f, _h, { space }) => {
      if (isHome(space)) return SOURCE;
      if (space === CALENDAR && placed) return { value: placed, cid: "c2" };
      throw new XrpcError(400, "RecordNotFound", "Could not locate record");
    });
    vi.mocked(createSpaceRecord).mockImplementation(async (_f, input) => {
      placed = input.record;
      throw new Error("connection reset");
    });
    expect(await moveEvent(OWNER, event(), null, CALENDAR)).toMatchObject({ rkey: HOME_RKEY, space: CALENDAR });
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.rkey)).toEqual([HOME_RKEY]);
  });
});

describe("moveEvent into a calendar someone else owns", () => {
  const sessionFetch: SessionFetch = async () => new Response();
  const HOME_RKEY = "3mhomeevent22";
  const event: CalEvent = { rkey: HOME_RKEY, title: "Dinner", day: "2026-10-24", createdAt: T1, tz: "America/New_York", cid: "src" };
  const writersAre = (...dids: string[]) =>
    vi.mocked(listWriters).mockImplementation(async (_f, _host, { cursor }) =>
      cursor
        ? { repos: [], entries: 0 }
        : {
            repos: dids.map((d) => ({ did: d, repoRev: "3mabcdefghim2", data: null, spaceRev: "3mabcdefghim2" })),
            cursor: "next",
            entries: dids.length,
          },
    );
  const deleted = () => vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => [at.space, at.rkey]);
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    vi.mocked(resolveIdentity).mockImplementation(
      async (d) => ({ did: d, pds: "https://pds.example.test", spaceHost: "https://pds.example.test" }) as Awaited<ReturnType<typeof resolveIdentity>>,
    );
    vi.mocked(createSpaceRecord).mockResolvedValue({ uri: `${CALENDAR}/${PRIYA}/${EVENT_COLLECTION}/${HOME_RKEY}`, cid: "c" });
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    recordsAt({ [`at:space/${PRIYA}/computer.spaces.home/self`]: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("deletes the original once the calendar's host lists me as a writer", async () => {
    writersAre(OWNER, PRIYA);
    expect(await moveEvent(PRIYA, event, null, CALENDAR)).toMatchObject({ space: CALENDAR, author: PRIYA });
    expect(deleted()).toEqual([[`at:space/${PRIYA}/computer.spaces.home/self`, HOME_RKEY]]);
  });

  it("keeps the original and the copy when I may only read the calendar", async () => {
    writersAre(OWNER);
    const out = moveEvent(PRIYA, event, null, CALENDAR).catch((e: unknown) => e);
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(1000);
    expect(await out).toMatchObject({ message: "You can't add to that calendar." });
    expect(deleted()).toEqual([]);
  });
});
