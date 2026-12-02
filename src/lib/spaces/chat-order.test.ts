import { describe, expect, it } from "vitest";
import { attachmentsOf, compareMessages, editedMessageRecord, MAX_ATTACHMENTS } from "./chat";
import { dateToTid } from "./tid";

describe("compareMessages", () => {
  const at = (iso: string) => dateToTid(new Date(iso));
  it("keeps an edited message where it was sent, though its commit is newer", () => {
    const first = { rkey: at("2026-01-01T10:00:00Z"), rev: at("2026-01-01T12:00:00Z"), value: { createdAt: "2026-01-01T10:00:00.000Z" } };
    const second = { rkey: at("2026-01-01T11:00:00Z"), rev: at("2026-01-01T11:00:00Z"), value: { createdAt: "2026-01-01T11:00:00.000Z" } };
    expect([second, first].sort(compareMessages)).toEqual([first, second]);
  });
  it("orders by the key's time when there is no createdAt", () => {
    const a = { rkey: at("2026-01-01T10:00:00Z"), rev: "z", value: {} };
    const b = { rkey: at("2026-01-01T11:00:00Z"), rev: "a", value: {} };
    expect([b, a].sort(compareMessages)).toEqual([a, b]);
  });
});

describe("editedMessageRecord", () => {
  it("keeps createdAt, other fields and drops facets that are gone", () => {
    const out = editedMessageRecord(
      { text: "old", createdAt: "c", replyTo: "at://x", facets: [{}], pinned: true },
      "new", undefined, "c", "e",
    );
    expect(out).toEqual({
      $type: "computer.spaces.message", text: "new", createdAt: "c", editedAt: "e", replyTo: "at://x", pinned: true,
    });
  });
});

describe("attachmentsOf", () => {
  it("reads no more than a message may hold", () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ file: { ref: { $link: `cid${i}` } } }));
    expect(attachmentsOf({ attachments: many })).toHaveLength(MAX_ATTACHMENTS);
  });
});

describe("compareMessages with equal times", () => {
  it("settles by key, so a newer edit does not move a message", () => {
    const value = { createdAt: "2026-01-01T10:00:00.000Z" };
    const a = { rkey: "aaa", rev: "r3", value };
    const b = { rkey: "bbb", rev: "r2", value };
    expect([b, a].sort(compareMessages)).toEqual([a, b]);
  });
});

describe("compareMessages with a time past now", () => {
  const now = Date.parse("2026-11-20T12:00:00Z");
  const at = (ms: number, createdAt: string) => ({ rkey: dateToTid(new Date(ms)), value: { createdAt } });
  it("places it by its key, not below every message still to come", () => {
    const early = at(now - 60_000, new Date(now - 60_000).toISOString());
    const pinned = at(now - 30_000, "2099-01-01T00:00:00Z");
    const later = at(now - 10_000, new Date(now - 10_000).toISOString());
    expect([later, pinned, early].sort((a, b) => compareMessages(a, b, now))).toEqual([early, pinned, later]);
  });
  it("puts one with no time it can be held to first", () => {
    const pinned = { rkey: "x", rev: "zzzzzzzzzzzzz", value: { createdAt: "2099-01-01T00:00:00Z" } };
    const real = at(now - 10_000, new Date(now - 10_000).toISOString());
    expect([real, pinned].sort((a, b) => compareMessages(a, b, now))).toEqual([pinned, real]);
  });
  it("gives one order when some messages have no time at all", () => {
    const a = { rkey: "x", rev: "bad", value: { createdAt: "2099-01-01T00:00:00Z" } };
    const b = at(now - 10_000, new Date(now - 10_000).toISOString());
    const c = { rkey: "m", rev: "bad", value: {} };
    type M = { rkey: string; rev?: string; value?: unknown };
    const cmp = (p: M, q: M) => Math.sign(compareMessages(p, q, now));
    // Transitive: no a < b < c < a.
    for (const [p, q, r] of [[a, b, c], [b, c, a], [c, a, b]] as M[][]) {
      if (cmp(p, q) < 0 && cmp(q, r) < 0) expect(cmp(p, r)).toBeLessThan(0);
    }
    expect(([b, a, c] as M[]).sort((p, q) => compareMessages(p, q, now))).toEqual([c, a, b]);
  });
});
