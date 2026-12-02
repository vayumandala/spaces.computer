import { beforeEach, describe, expect, it } from "vitest";
import { useInvites } from "./invites";

const invite = (id: string) => ({ id, from: "did:plc:from", space: `at:space/did:plc:from/computer.spaces.chat/${id}`, at: 1 });

describe("invites store", () => {
  beforeEach(() => useInvites.getState().clear());

  it("takes a batch at once, skipping what it already holds, in one change", () => {
    useInvites.getState().receive(invite("a"));
    useInvites.getState().request(invite("b"));
    let changes = 0;
    const stop = useInvites.subscribe(() => {
      changes += 1;
    });
    useInvites.getState().receiveMany([invite("a"), invite("b"), invite("c"), invite("c"), invite("d")]);
    stop();
    expect(changes).toBe(1);
    expect(useInvites.getState().pending.map((p) => p.id)).toEqual(["a", "c", "d"]);
    expect(useInvites.getState().requests.map((r) => r.id)).toEqual(["b"]);
  });

  it("changes nothing for a batch with nothing new", () => {
    useInvites.getState().receive(invite("a"));
    const before = useInvites.getState();
    useInvites.getState().receiveMany([invite("a")]);
    expect(useInvites.getState()).toBe(before);
  });

  it("holds an invite it gave up on, with why, until it is tried again", () => {
    useInvites.getState().receive(invite("a"));
    useInvites.getState().note("a", "The space host did not answer.");
    useInvites.getState().stick("a");
    expect(useInvites.getState().stuck).toEqual({ a: true });
    expect(useInvites.getState().pending.map((p) => p.id)).toEqual(["a"]);
    expect(useInvites.getState().trouble).toEqual({ a: "The space host did not answer." });
    useInvites.getState().unstick("a");
    expect(useInvites.getState().stuck).toEqual({});
    expect(useInvites.getState().pending.map((p) => p.id)).toEqual(["a"]);
  });

  it("checks a held invite again when it is delivered again", () => {
    useInvites.getState().receiveMany([invite("a"), invite("b")]);
    useInvites.getState().stick("a");
    useInvites.getState().stick("b");
    useInvites.getState().receiveMany([invite("a"), invite("c")]);
    expect(useInvites.getState().stuck).toEqual({ b: true });
    expect(useInvites.getState().pending.map((p) => p.id)).toEqual(["a", "b", "c"]);
    useInvites.getState().receive(invite("b"));
    expect(useInvites.getState().stuck).toEqual({});
  });

  it("does not hold an invite it does not have", () => {
    const before = useInvites.getState();
    useInvites.getState().stick("nowhere");
    expect(useInvites.getState()).toBe(before);
  });

  it("lets every held invite be tried again at once", () => {
    useInvites.getState().receiveMany([invite("a"), invite("b")]);
    useInvites.getState().stick("a");
    useInvites.getState().stick("b");
    useInvites.getState().unstickAll();
    expect(useInvites.getState().stuck).toEqual({});
    const before = useInvites.getState();
    useInvites.getState().unstickAll();
    expect(useInvites.getState()).toBe(before);
  });

  it("forgets that an invite was held once it is settled, saved as a request, or the account leaves", () => {
    useInvites.getState().receiveMany([invite("a"), invite("b"), invite("c")]);
    for (const id of ["a", "b", "c"]) useInvites.getState().stick(id);
    useInvites.getState().remove("a");
    useInvites.getState().request(invite("b"));
    expect(useInvites.getState().stuck).toEqual({ c: true });
    useInvites.getState().clear();
    expect(useInvites.getState().stuck).toEqual({});
  });

  it("brings a request it holds up to date, where it stands, when the same one comes again", () => {
    useInvites.getState().request(invite("a"));
    useInvites.getState().request(invite("b"));
    useInvites.getState().request({ ...invite("a"), at: 9 });
    expect(useInvites.getState().requests.map((r) => [r.id, r.at])).toEqual([
      ["a", 9],
      ["b", 1],
    ]);
  });
});

describe("dismissed invites", () => {
  beforeEach(() => useInvites.getState().clear());

  it("stay gone when the syncer sends them again", () => {
    useInvites.getState().receive(invite("a"));
    useInvites.getState().dismiss("a");
    expect(useInvites.getState().pending).toEqual([]);
    useInvites.getState().receive(invite("a"));
    expect(useInvites.getState().pending).toEqual([]);
    useInvites.getState().clear();
    useInvites.getState().receive(invite("a"));
    expect(useInvites.getState().pending.map((p) => p.id)).toEqual(["a"]);
  });
});
