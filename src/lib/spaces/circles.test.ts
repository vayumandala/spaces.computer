import { describe, expect, it } from "vitest";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import { MAX_CIRCLE_MEMBERS, circleFromRecord } from "./circles";
import { CIRCLE_COLLECTION, CONTACT_COLLECTION, MOUNT_COLLECTION } from "./home";

const PRIYA = "did:plc:priya456";
const SAM = "did:plc:sam789";
const ROW = "did:web:row.example.com";
const RKEY = "3mabcdefghij2";
const memberDid = (i: number) => `did:plc:member${String(i).padStart(4, "0")}`;

function circle(value: unknown, over: Partial<Pick<SpaceRecord, "collection" | "rkey">> = {}) {
  return circleFromRecord({ collection: CIRCLE_COLLECTION, rkey: RKEY, value, ...over });
}

describe("circleFromRecord", () => {
  it("reads a circle", () => {
    expect(
      circle({
        $type: CIRCLE_COLLECTION,
        name: "Family",
        members: [PRIYA, SAM],
        createdAt: "2026-10-01T12:00:00.000Z",
        updatedAt: "2026-10-20T09:30:00.000Z",
      }),
    ).toMatchObject({
      rkey: RKEY,
      name: "Family",
      members: [PRIYA, SAM],
      createdAt: "2026-10-01T12:00:00.000Z",
      updatedAt: "2026-10-20T09:30:00.000Z",
    });
  });

  it("is null for a record in another collection", () => {
    const value = { name: "Family", members: [PRIYA], createdAt: "2026-10-01T12:00:00.000Z" };
    expect(circle(value, { collection: CONTACT_COLLECTION })).toBeNull();
    expect(circle(value, { collection: MOUNT_COLLECTION })).toBeNull();
  });

  it("is null without a name", () => {
    for (const name of ["", "   ", "\n\t", undefined, null, 42, ["Family"]]) {
      expect(circle({ name, members: [PRIYA] })).toBeNull();
    }
  });

  it("is null for a value that is not an object", () => {
    expect(circle(null)).toBeNull();
    expect(circle("Family")).toBeNull();
  });

  it("trims the name", () => {
    expect(circle({ name: "  Climbing crew  ", members: [] })?.name).toBe("Climbing crew");
  });

  it("drops members that are not DIDs", () => {
    const c = circle({
      name: "Family",
      members: [PRIYA, "priya.example.com", "@sam.example.com", 42, null, { did: SAM }, "", "DID:PLC:SHOUTY", ROW],
    });
    expect(c?.members).toEqual([PRIYA, ROW]);
  });

  it("folds repeats, keeping each person where they first appear", () => {
    expect(circle({ name: "Family", members: [SAM, PRIYA, SAM, ROW, PRIYA] })?.members).toEqual([SAM, PRIYA, ROW]);
  });

  it("is an empty circle when members is missing or not a list", () => {
    expect(circle({ name: "Family" })?.members).toEqual([]);
    expect(circle({ name: "Family", members: PRIYA })?.members).toEqual([]);
    expect(circle({ name: "Family", members: { 0: PRIYA } })?.members).toEqual([]);
  });

  it("keeps the first 500 members and no more", () => {
    expect(MAX_CIRCLE_MEMBERS).toBe(500);
    const many = Array.from({ length: 600 }, (_, i) => memberDid(i));
    const c = circle({ name: "Everyone", members: many });
    expect(c?.members).toHaveLength(500);
    expect(c?.members).toEqual(many.slice(0, 500));
  });

  it("folds repeats and drops non-DIDs before counting to the cap", () => {
    const unique = Array.from({ length: 500 }, (_, i) => memberDid(i));
    const noisy = unique.flatMap((d) => [d, "someone.example.com", d]);
    expect(circle({ name: "Everyone", members: noisy })?.members).toEqual(unique);
  });

  it("leaves createdAt empty and updatedAt out when the record has none it can read", () => {
    const bare = circle({ name: "Family", members: [PRIYA] });
    expect(bare?.createdAt).toBe("");
    expect(bare).not.toHaveProperty("updatedAt");
    const odd = circle({ name: "Family", members: [PRIYA], createdAt: 1759320000000, updatedAt: "" });
    expect(odd?.createdAt).toBe("");
    expect(odd).not.toHaveProperty("updatedAt");
  });
});

describe("circleFromRecord, the record's content id", () => {
  it("keeps the content id it was read with, so a write can tell when it is read back", () => {
    expect(circleFromRecord({ collection: CIRCLE_COLLECTION, rkey: RKEY, value: { name: "Family" }, cid: "bafy1" })?.cid).toBe("bafy1");
    expect(circleFromRecord({ collection: CIRCLE_COLLECTION, rkey: RKEY, value: { name: "Family" }, cid: null })).not.toHaveProperty("cid");
  });
});
