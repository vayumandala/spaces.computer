import { describe, expect, it } from "vitest";
import { bookmarkFromRecord, bookmarkRecord } from "./bookmarks";
import { eventFromRecord, eventRecord } from "./calendar";
import { circleFromRecord } from "./circles";
import { contactFromRecord } from "./contacts";
import { extraFields } from "./extra";
import { preferencesFromRecord, preferencesRecord } from "./preferences";
import { taskFromRecord, taskRecord } from "./tasks";

const rec = (collection: string, rkey: string, value: Record<string, unknown>) => ({
  collection, rkey, cid: null, rev: "", author: "did:plc:me", value,
});

describe("extraFields", () => {
  it("returns only fields outside the known ones", () => {
    expect(extraFields({ a: 1, b: 2 }, ["a"])).toEqual({ b: 2 });
    expect(extraFields({ a: 1 }, ["a"])).toBeUndefined();
  });
});

describe("saving keeps fields from another client", () => {
  it("task", () => {
    const t = taskFromRecord(rec("computer.spaces.task", "k", { text: "Call", createdAt: "2026-01-01T00:00:00Z", color: "red" }))!;
    expect(taskRecord({ ...t, text: "Call Alex" })).toMatchObject({
      $type: "computer.spaces.task", text: "Call Alex", color: "red",
    });
  });
  it("a known field cleared here stays cleared", () => {
    const t = taskFromRecord(rec("computer.spaces.task", "k", { text: "Call", due: "2026-01-02", createdAt: "x", color: "red" }))!;
    expect(taskRecord({ ...t, due: undefined })).not.toHaveProperty("due");
  });
  it("event", () => {
    const e = eventFromRecord(rec("computer.spaces.event", "k", { title: "Lunch", day: "2026-01-02", createdAt: "x", room: "4" }))!;
    expect(eventRecord(e)).toMatchObject({ title: "Lunch", room: "4" });
  });
  it("contact", () => {
    const c = contactFromRecord(rec("computer.spaces.contact", "did:plc:a", { subject: "did:plc:a", createdAt: "x", phone: "1" }))!;
    expect(c.extra).toEqual({ phone: "1" });
  });
  it("bookmark", () => {
    const b = bookmarkFromRecord(rec("computer.spaces.bookmark", "k", { url: "https://a.example", createdAt: "x", stars: 3 }))!;
    expect(bookmarkRecord(b)).toMatchObject({ url: "https://a.example", stars: 3 });
  });
  it("circle", () => {
    const c = circleFromRecord(rec("computer.spaces.circle", "k", { name: "Team", members: [], createdAt: "x", icon: "star" }))!;
    expect(c.extra).toEqual({ icon: "star" });
  });
  it("preferences", () => {
    const p = preferencesFromRecord({ value: { inviteReach: "nobody", updatedAt: "x", theme: "dark" } });
    expect(preferencesRecord(p)).toMatchObject({ $type: "computer.spaces.preferences", inviteReach: "nobody", theme: "dark" });
  });
});
