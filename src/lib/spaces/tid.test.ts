import { describe, expect, it } from "vitest";
import { compareInstants, dateToTid, plausibleRev, recordDate, relativeTime, REV_SKEW_MS, tidToDate } from "./tid";

describe("tidToDate", () => {
  it("decodes a real TID to a plausible date", () => {
    // This TID should land in 2024-2027.
    const d = tidToDate("3lk2vqm4c7s2n");
    expect(d).not.toBeNull();
    expect(d!.getUTCFullYear()).toBeGreaterThan(2020);
    expect(d!.getUTCFullYear()).toBeLessThan(2030);
  });

  it("orders lexically-ordered TIDs chronologically", () => {
    const a = tidToDate("3lk2taaaaaaaa");
    const b = tidToDate("3lk2vqaaaaaaa");
    expect(a!.getTime()).toBeLessThan(b!.getTime());
  });

  it("rejects non-TIDs", () => {
    expect(tidToDate("self")).toBeNull();
    expect(tidToDate("")).toBeNull();
    expect(tidToDate("1lk2vqm4c7s2n")).toBeNull(); // '1' not in charset
    expect(tidToDate("3lk2vqm4c7s2nX")).toBeNull(); // wrong length
  });
});

describe("recordDate", () => {
  it("prefers createdAt in the value", () => {
    const d = recordDate({
      rkey: "self",
      value: { createdAt: "2026-08-20T12:00:00Z" },
    });
    expect(d?.toISOString()).toBe("2026-08-20T12:00:00.000Z");
  });

  it("falls back to a tid rkey", () => {
    expect(recordDate({ rkey: "3lk2vqm4c7s2n", value: {} })).not.toBeNull();
  });

  it("returns null when nothing is datable", () => {
    expect(recordDate({ rkey: "self", value: {} })).toBeNull();
  });
});

describe("relativeTime", () => {
  const now = new Date("2026-08-24T12:00:00Z").getTime();
  it("formats compactly", () => {
    expect(relativeTime(new Date(now - 30_000), now)).toBe("30s");
    expect(relativeTime(new Date(now - 5 * 60_000), now)).toBe("5m");
    expect(relativeTime(new Date(now - 3 * 3600_000), now)).toBe("3h");
    expect(relativeTime(new Date(now - 2 * 86400_000), now)).toBe("2d");
  });
});

describe("compareInstants", () => {
  it("orders times as instants, so a zone offset counts", () => {
    // 06:30 at -04:00 is 10:30Z, after 10:00Z, even though it sorts earlier as text.
    expect(compareInstants("2026-10-23T06:30:00-04:00", "2026-10-23T10:00:00Z")).toBeGreaterThan(0);
    expect(compareInstants("2026-10-23T10:00:00Z", "2026-10-23T10:00:00.000Z")).toBe(0);
  });

  it("falls back to the text when a time does not read as one", () => {
    expect(compareInstants("", "2026-10-23T10:00:00Z")).toBeLessThan(0);
    expect(compareInstants("b", "a")).toBeGreaterThan(0);
  });
});

describe("plausibleRev", () => {
  const now = Date.parse("2026-11-20T12:00:00Z");
  it("takes a TID up to a little past now", () => {
    expect(plausibleRev(dateToTid(new Date(now - 86_400_000)), now)).toBe(true);
    expect(plausibleRev(dateToTid(new Date(now + REV_SKEW_MS - 1_000)), now)).toBe(true);
  });
  it("does not take one from far ahead, or anything that is not a TID", () => {
    expect(plausibleRev(dateToTid(new Date(now + 3_600_000)), now)).toBe(false);
    expect(plausibleRev("zzzzzzzzzzzzz", now)).toBe(false);
    expect(plausibleRev("3mb", now)).toBe(false);
    expect(plausibleRev({ rev: 1 }, now)).toBe(false);
    expect(plausibleRev(undefined, now)).toBe(false);
  });
});
