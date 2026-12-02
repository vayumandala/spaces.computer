import { describe, expect, it } from "vitest";
import {
  accessWords,
  capLines,
  columns,
  complete,
  describeLines,
  filterLines,
  formatRecord,
  formatSize,
  locationLabel,
  ownSpaceFromShorthand,
  parseLine,
  resolveLocation,
  ROOT,
  withBlobMarkers,
  promptLabel,
  spaceFromPath,
  suggestCommand,
} from "./commands";

const DID = "did:plc:7gm5ejhut7kia2kzglqfew5b";
const HOME = `at:space/${DID}/computer.spaces.home/self`;
const OTHER = "at:space/did:plc:mdailwqaetwpqnysw6qllqwl/at.atproto.test.board/self";
const whose = { did: DID, home: HOME };

describe("parseLine", () => {
  it("splits words and lowercases the command", () => {
    expect(parseLine("LS  foo bar")).toEqual({ name: "ls", args: ["foo", "bar"], flags: {} });
  });

  it("keeps quoted text together", () => {
    expect(parseLine(`cat "a key" 'and another'`).args).toEqual(["a key", "and another"]);
    expect(parseLine(`cat esc\\ aped`).args).toEqual(["esc aped"]);
    expect(parseLine(`cat "say \\"hi\\""`).args).toEqual([`say "hi"`]);
  });

  it("reads flags", () => {
    const p = parseLine("members add alice.test --read-only --limit=5");
    expect(p.args).toEqual(["add", "alice.test"]);
    expect(p.flags).toEqual({ "read-only": true, limit: "5" });
  });

  it("takes an output filter after a pipe", () => {
    const p = parseLine("ls computer.spaces.note | alice");
    expect(p.name).toBe("ls");
    expect(p.args).toEqual(["computer.spaces.note"]);
    expect(p.filter).toBe("alice");
    expect(parseLine("ls|").filter).toBeUndefined();
  });

  it("is empty for an empty line", () => {
    expect(parseLine("   ")).toEqual({ name: "", args: [], flags: {} });
  });
});

describe("resolveLocation", () => {
  it("goes to the top with nothing and home with ~", () => {
    expect(resolveLocation(ROOT, "~", whose)).toEqual({ ok: true, loc: { space: HOME, collection: null } });
    expect(resolveLocation(ROOT, undefined, whose)).toEqual({ ok: true, loc: ROOT });
    expect(resolveLocation({ space: HOME, collection: "a.b.c" }, "", whose)).toEqual({ ok: true, loc: ROOT });
  });

  it("walks up with .. and to the top with /", () => {
    const inCollection = { space: HOME, collection: "computer.spaces.note" };
    expect(resolveLocation(inCollection, "..", whose)).toEqual({ ok: true, loc: { space: HOME, collection: null } });
    expect(resolveLocation({ space: HOME, collection: null }, "..", whose)).toEqual({ ok: true, loc: ROOT });
    expect(resolveLocation(ROOT, "..", whose)).toEqual({ ok: true, loc: ROOT });
    expect(resolveLocation(inCollection, "/", whose)).toEqual({ ok: true, loc: ROOT });
  });

  it("takes a space URI, a record URI's collection, and type/key under my DID", () => {
    expect(resolveLocation(ROOT, OTHER, whose)).toEqual({ ok: true, loc: { space: OTHER, collection: null } });
    expect(resolveLocation(ROOT, `${HOME}/${DID}/computer.spaces.note/abc`, whose)).toEqual({
      ok: true,
      loc: { space: HOME, collection: "computer.spaces.note" },
    });
    expect(resolveLocation(ROOT, "at.atproto.test.board/self", whose)).toEqual({
      ok: true,
      loc: { space: `at:space/${DID}/at.atproto.test.board/self`, collection: null },
    });
  });

  it("takes a collection only inside a space", () => {
    expect(resolveLocation({ space: HOME, collection: null }, "computer.spaces.note", whose)).toEqual({
      ok: true,
      loc: { space: HOME, collection: "computer.spaces.note" },
    });
    const r = resolveLocation(ROOT, "computer.spaces.note", whose);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/No space at/);
  });

  it("explains a bad target", () => {
    const r = resolveLocation({ space: HOME, collection: null }, "nope", whose);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/No folder named nope/);
    const bad = resolveLocation(ROOT, "at://not a uri", whose);
    expect(bad.ok).toBe(false);
  });
});

describe("ownSpaceFromShorthand", () => {
  it("only accepts nsid/key", () => {
    expect(ownSpaceFromShorthand("computer.spaces.home/self", DID)).toBe(HOME);
    expect(ownSpaceFromShorthand("home/self", DID)).toBeNull();
    expect(ownSpaceFromShorthand("a/b/c", DID)).toBeNull();
  });
});

describe("locationLabel", () => {
  it("names root, home, my spaces and other spaces", () => {
    expect(locationLabel(ROOT, whose)).toBe("/");
    expect(locationLabel({ space: HOME, collection: null }, whose)).toBe("~");
    expect(locationLabel({ space: HOME, collection: "computer.spaces.note" }, whose)).toBe("~/computer.spaces.note");
    expect(locationLabel({ space: `at:space/${DID}/at.atproto.test.board/self`, collection: null }, whose)).toBe(
      "at.atproto.test.board/self",
    );
    expect(locationLabel({ space: OTHER, collection: "a.b.c" }, whose)).toBe(
      "did:plc:mdailwqaetwpqnysw6qllqwl/at.atproto.test.board/self/a.b.c",
    );
    expect(
      locationLabel({ space: OTHER, collection: null }, whose, { "did:plc:mdailwqaetwpqnysw6qllqwl": "friend.test" }),
    ).toBe("friend.test/at.atproto.test.board/self");
  });
});

describe("promptLabel", () => {
  it("shows the last piece or two", () => {
    expect(promptLabel(ROOT, whose)).toBe("/");
    expect(promptLabel({ space: HOME, collection: null }, whose)).toBe("~");
    expect(promptLabel({ space: HOME, collection: "computer.spaces.note" }, whose)).toBe("~/note");
    expect(promptLabel({ space: `at:space/${DID}/at.atproto.test.board/self`, collection: null }, whose)).toBe(
      "board/self",
    );
    const names = { "did:plc:mdailwqaetwpqnysw6qllqwl": "friend.test" };
    expect(promptLabel({ space: OTHER, collection: null }, whose, names)).toBe("friend.test:self");
    expect(promptLabel({ space: OTHER, collection: "a.b.c" }, whose, names)).toBe("friend.test:self/c");
    // Owner and key are shown in full; the prompt wraps.
    expect(promptLabel({ space: OTHER, collection: null }, whose)).toBe("did:plc:mdailwqaetwpqnysw6qllqwl:self");
    const long = `at:space/${DID}/com.gustbin.gustSpace/f10aaa3a-1f21-4e21-b304-3b2a9ce637b7`;
    expect(promptLabel({ space: long, collection: null }, whose)).toBe(
      "gustSpace/f10aaa3a-1f21-4e21-b304-3b2a9ce637b7",
    );
    expect(promptLabel({ space: long, collection: "com.gustbin.gust" }, whose)).toBe(
      "f10aaa3a-1f21-4e21-b304-3b2a9ce637b7/gust",
    );
  });
});

describe("spaceFromPath", () => {
  it("takes type/key for mine and owner/type/key for anyone's", () => {
    expect(spaceFromPath("computer.spaces.home/self", DID)).toBe(HOME);
    expect(spaceFromPath("friend.test/at.atproto.test.board/self", DID)).toBe(
      "at:space/friend.test/at.atproto.test.board/self",
    );
    expect(spaceFromPath("did:plc:abc/at.atproto.test.board/self", DID)).toBe(
      "at:space/did:plc:abc/at.atproto.test.board/self",
    );
    expect(spaceFromPath("nope/at.atproto.test.board/self", DID)).toBeNull();
    expect(spaceFromPath("a/b/c/d", DID)).toBeNull();
  });
});

describe("suggestCommand", () => {
  it("guesses a command from a typo", () => {
    expect(suggestCommand("lss")).toBe("ls");
    expect(suggestCommand("memebrs")).toBe("members");
    expect(suggestCommand("zzzzzz")).toBeNull();
  });
});

describe("output shaping", () => {
  it("aligns columns", () => {
    expect(columns([["a", "bb", "c"], ["dddd", "e", "f"]])).toEqual(["a     bb  c", "dddd  e   f"]);
  });

  it("caps long output with a count", () => {
    const lines = Array.from({ length: 503 }, (_, i) => `line ${i}`);
    const out = capLines(lines);
    expect(out).toHaveLength(501);
    expect(out[500]).toBe("3 more lines. Add | text to filter.");
    expect(capLines(["a"])).toEqual(["a"]);
  });

  it("filters case-insensitively", () => {
    expect(filterLines(["Alice", "bob", "ALICE b"], "alice")).toEqual(["Alice", "ALICE b"]);
    expect(filterLines(["a"], undefined)).toEqual(["a"]);
  });

  it("shows blobs as markers", () => {
    const value = {
      text: "hi",
      image: { $type: "blob", ref: { $link: "bafyabc" }, mimeType: "image/png", size: 2048 },
      list: [{ cid: "bafyold", mimeType: "text/plain" }],
    };
    expect(withBlobMarkers(value)).toEqual({
      text: "hi",
      image: "[blob image/png 2.0 KB bafyabc]",
      list: ["[blob text/plain ? bafyold]"],
    });
    expect(formatRecord({ a: 1 })).toEqual(["{", '  "a": 1', "}"]);
  });

  it("formats sizes", () => {
    expect(formatSize(12)).toBe("12 B");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
  });

  it("describes a space", () => {
    expect(
      describeLines(HOME, {
        kind: "member",
        policy: "member-list",
        writePolicy: "public",
        allowedApps: ["https://a.example/client"],
        raw: {},
      }),
    ).toEqual([
      `space         ${HOME}`,
      "policy        memberspace",
      "read policy   member list",
      "write policy  public",
      "app access    allow list (1 client)",
    ]);
    expect(
      describeLines(HOME, {
        kind: "managed",
        policy: "managing-app",
        writePolicy: "managing-app",
        managingApp: "did:web:app.example#app",
        raw: {},
      }),
    ).toEqual([
      `space         ${HOME}`,
      "policy        managedspace",
      "read policy   managing app",
      "write policy  managing app",
      "managing app  did:web:app.example#app",
    ]);
  });

  it("words the access flags", () => {
    expect(accessWords({ read: true, write: true })).toBe("read write");
    expect(accessWords({ read: true, write: false })).toBe("read");
    expect(accessWords({ read: false, write: false })).toBe("none");
  });
});

describe("complete", () => {
  it("fills the one match or the shared prefix", () => {
    expect(complete("wh", ["whoami", "help"])).toEqual({ text: "whoami", matches: ["whoami"] });
    expect(complete("c", ["cat", "cd", "clear"])).toEqual({ text: "c", matches: ["cat", "cd", "clear"] });
    expect(complete("computer.spaces.h", ["computer.spaces.home/self", "computer.spaces.home/other"])).toEqual({
      text: "computer.spaces.home/",
      matches: ["computer.spaces.home/self", "computer.spaces.home/other"],
    });
    expect(complete("zz", ["cat"])).toEqual({ text: "zz", matches: [] });
  });
});
