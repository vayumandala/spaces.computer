import { describe, expect, it } from "vitest";
import {
  formatSpaceRecordUri,
  formatSpaceUri,
  identifierFromHash,
  identifierFromPasted,
  identifierFromRouteSegments,
  isDid,
  linkPath,
  normalizeSpaceUri,
  spaceAuthority,
  isNsid,
  isRecordKey,
  parseAtIdentifier,
} from "./uri";

const DID = "did:plc:7gm5ejhut7kia2kzglqfew5b";
const AUTHOR = "did:plc:mdailwqaetwpqnysw6qllqwl";

describe("parseAtIdentifier", () => {
  it("parses a space URI", () => {
    const r = parseAtIdentifier(
      `at:space/${DID}/at.atproto.test.board/self`,
    );
    expect(r.kind).toBe("space");
    if (r.kind !== "space") return;
    expect(r.authority.raw).toBe(DID);
    expect(r.authority.isDid).toBe(true);
    expect(r.spaceType).toBe("at.atproto.test.board");
    expect(r.skey).toBe("self");
    expect(r.uri).toBe(`at:space/${DID}/at.atproto.test.board/self`);
  });

  it("parses a 7-segment space record URI", () => {
    const r = parseAtIdentifier(
      `at:space/${DID}/at.atproto.test.board/self/${AUTHOR}/at.atproto.test.post/3lk2vqm4c7s2n`,
    );
    expect(r.kind).toBe("space-record");
    if (r.kind !== "space-record") return;
    expect(r.author.raw).toBe(AUTHOR);
    expect(r.collection).toBe("at.atproto.test.post");
    expect(r.rkey).toBe("3lk2vqm4c7s2n");
    expect(r.space).toBe(`at:space/${DID}/at.atproto.test.board/self`);
  });

  it("parses an ordinary at-uri", () => {
    const r = parseAtIdentifier(`at://${DID}/app.bsky.feed.post/3lk2v`);
    expect(r.kind).toBe("at-uri");
    if (r.kind !== "at-uri") return;
    expect(r.collection).toBe("app.bsky.feed.post");
    expect(r.rkey).toBe("3lk2v");
  });

  it("parses a bare authority", () => {
    const r = parseAtIdentifier(`at://${DID}`);
    expect(r.kind).toBe("at-uri");
  });

  it("accepts a handle authority", () => {
    const r = parseAtIdentifier(
      "at:space/alice.example.com/at.atproto.test.board/self",
    );
    expect(r.kind).toBe("space");
    if (r.kind !== "space") return;
    expect(r.authority.isDid).toBe(false);
  });

  it("accepts the browser-collapsed at:/ form of an old link", () => {
    const r = parseAtIdentifier(
      `at:/${DID}/space/at.atproto.test.board/self`,
    );
    expect(r.kind).toBe("space");
  });

  it("reads the old form and prints the new one", () => {
    const space = parseAtIdentifier(`at://${DID}/space/at.atproto.test.board/self`);
    expect(space.kind === "space" && space.uri).toBe(`at:space/${DID}/at.atproto.test.board/self`);
    const record = parseAtIdentifier(
      `at://${DID}/space/at.atproto.test.board/self/${AUTHOR}/at.atproto.test.post/3lk2vqm4c7s2n`,
    );
    expect(record.kind === "space-record" && record.uri).toBe(
      `at:space/${DID}/at.atproto.test.board/self/${AUTHOR}/at.atproto.test.post/3lk2vqm4c7s2n`,
    );
    expect(record.kind === "space-record" && record.space).toBe(`at:space/${DID}/at.atproto.test.board/self`);
  });

  it("tolerates a trailing slash", () => {
    const r = parseAtIdentifier(
      `at:space/${DID}/at.atproto.test.board/self/`,
    );
    expect(r.kind).toBe("space");
  });

  it("rejects wrong space segment counts", () => {
    expect(
      parseAtIdentifier(`at:space/${DID}/app.bulleted.space`).kind,
    ).toBe("invalid");
    expect(
      parseAtIdentifier(
        `at:space/${DID}/app.bulleted.space/self/${AUTHOR}/app.bulleted.node`,
      ).kind,
    ).toBe("invalid");
  });

  it("rejects empty segments", () => {
    expect(parseAtIdentifier(`at://${DID}//space/x.y.z/self`).kind).toBe(
      "invalid",
    );
    expect(parseAtIdentifier(`at:space/${DID}//x.y.z/self`).kind).toBe("invalid");
    expect(parseAtIdentifier("at:space/").kind).toBe("invalid");
  });

  it("does not take a space path after at:// without the old marker", () => {
    expect(parseAtIdentifier(`at://${DID}/at.atproto.test.board/self/${AUTHOR}`).kind).toBe("invalid");
  });

  it("rejects a non-NSID space type", () => {
    expect(parseAtIdentifier(`at:space/${DID}/notansid/self`).kind).toBe(
      "invalid",
    );
  });

  it("rejects non at:// input", () => {
    expect(parseAtIdentifier("https://example.com").kind).toBe("invalid");
    expect(parseAtIdentifier("").kind).toBe("invalid");
  });

  it("rejects too many segments without a space marker", () => {
    expect(
      parseAtIdentifier(`at://${DID}/app.bsky.feed.post/3lk2v/extra`).kind,
    ).toBe("invalid");
  });
});

describe("formatters", () => {
  it("round-trips through the parser", () => {
    const space = formatSpaceUri(DID, "at.atproto.test.board", "self");
    const record = formatSpaceRecordUri(
      space,
      AUTHOR,
      "at.atproto.test.post",
      "3abc",
    );
    expect(parseAtIdentifier(space).kind).toBe("space");
    expect(parseAtIdentifier(record).kind).toBe("space-record");
  });
});

describe("identifierFromRouteSegments", () => {
  it("handles the preserved double slash", () => {
    const uri = identifierFromRouteSegments([
      "at:",
      "",
      DID,
      "space",
      "at.atproto.test.board",
      "self",
    ]);
    expect(uri).toBe(`at://${DID}/space/at.atproto.test.board/self`);
    const parsed = parseAtIdentifier(uri!);
    expect(parsed.kind === "space" && parsed.uri).toBe(`at:space/${DID}/at.atproto.test.board/self`);
  });

  it("takes an at:space/ link", () => {
    const uri = identifierFromRouteSegments(["at:space", DID, "at.atproto.test.board", "self"]);
    expect(uri).toBe(`at:space/${DID}/at.atproto.test.board/self`);
    expect(parseAtIdentifier(uri!).kind).toBe("space");
    expect(identifierFromRouteSegments([encodeURIComponent(`at:space/${DID}/at.atproto.test.board/self`)])).toBe(
      `at:space/${DID}/at.atproto.test.board/self`,
    );
  });

  it("handles the collapsed single slash", () => {
    const uri = identifierFromRouteSegments([
      "at:",
      DID,
      "space",
      "at.atproto.test.board",
      "self",
    ]);
    expect(parseAtIdentifier(uri!).kind).toBe("space");
  });

  it("handles percent-encoded segments", () => {
    const uri = identifierFromRouteSegments([
      "at:",
      "",
      encodeURIComponent(DID),
      "space",
      "at.atproto.test.board",
      "self",
    ]);
    expect(parseAtIdentifier(uri!).kind).toBe("space");
  });

  it("treats a bare authority as an identifier", () => {
    const uri = identifierFromRouteSegments(["alice.example.com"]);
    expect(uri).toBe("at://alice.example.com");
  });
});

describe("a link to a space", () => {
  const space = `at:space/${DID}/at.atproto.test.board/self`;
  const record = `${space}/${DID}/at.atproto.test.item/3jzfcijpj2z2a`;

  it("keeps the address after the #, where a browser does not send it", () => {
    const link = new URL(linkPath(space), "https://spaces.example.test");
    // What the request carries: the path and the query. Neither names the space.
    expect(link.pathname + link.search).toBe("/");
    expect(link.hash).toBe(`#${space}`);
  });

  it("reads back what it wrote, for a space, a record and a did:web owner", () => {
    const web = "at:space/did:web:localhost%3A3000/at.atproto.test.board/a b";
    for (const identifier of [space, record, web]) {
      const link = new URL(linkPath(identifier), "https://spaces.example.test");
      expect(identifierFromHash(link.hash)).toBe(identifier);
    }
    expect(identifierFromHash(`#${encodeURIComponent(space)}`)).toBe(space);
  });

  it("leaves alone a # that holds something else", () => {
    expect(identifierFromHash("")).toBeNull();
    expect(identifierFromHash("#")).toBeNull();
    expect(identifierFromHash("#record=b64:abc")).toBeNull();
    expect(identifierFromHash("#section")).toBeNull();
    expect(identifierFromHash("#%E0%A4%A")).toBeNull();
  });
});

describe("identifierFromPasted", () => {
  const space = `at:space/${DID}/at.atproto.test.board/self`;
  const record = `${space}/${DID}/at.atproto.test.item/3jzfcijpj2z2a`;

  it("reads a link that carries the address after its #", () => {
    expect(identifierFromPasted(`https://spaces.example.test${linkPath(space)}`)).toBe(space);
    expect(identifierFromPasted(`  https://spaces.example.test${linkPath(record)}\n`)).toBe(record);
    expect(identifierFromPasted("https://example.test/page#section")).toBe("https://example.test/page#section");
  });

  it("takes the identifier from a Copy link web address", () => {
    expect(identifierFromPasted(`https://spaces.example.test/uri/${space}`)).toBe(space);
    expect(identifierFromPasted(`  https://spaces.example.test/uri/${record}\n`)).toBe(record);
    expect(parseAtIdentifier(identifierFromPasted(`https://spaces.example.test/uri/${record}`)).kind).toBe(
      "space-record",
    );
  });

  it("takes an old-form link", () => {
    const pasted = identifierFromPasted(`https://spaces.example.test/uri/at://${DID}/space/at.atproto.test.board/self`);
    const parsed = parseAtIdentifier(pasted);
    expect(parsed.kind === "space" && parsed.uri).toBe(space);
  });

  it("passes identifiers and other addresses through", () => {
    expect(identifierFromPasted(` ${space} `)).toBe(space);
    expect(identifierFromPasted("https://example.test/profile")).toBe("https://example.test/profile");
  });
});

describe("normalizeSpaceUri and spaceAuthority", () => {
  it("move an old-form space or record URI to the new form, and leave the rest", () => {
    expect(normalizeSpaceUri(`at://${DID}/space/computer.spaces.chat/k`)).toBe(`at:space/${DID}/computer.spaces.chat/k`);
    expect(normalizeSpaceUri(`at:space/${DID}/computer.spaces.chat/k`)).toBe(`at:space/${DID}/computer.spaces.chat/k`);
    expect(normalizeSpaceUri(`at://${DID}/space/computer.spaces.chat/k/${AUTHOR}/computer.spaces.message/3k`)).toBe(
      `at:space/${DID}/computer.spaces.chat/k/${AUTHOR}/computer.spaces.message/3k`,
    );
    // Public at-uris, handles and invalid input are unchanged.
    for (const v of [`at://${DID}/app.bsky.feed.post/3k`, "at://alice.example/space/x.y.z/k", "nope", ""]) {
      expect(normalizeSpaceUri(v)).toBe(v);
    }
  });
  it("name the DID a space hangs from, in either form", () => {
    expect(spaceAuthority(`at:space/${DID}/computer.spaces.chat/k`)).toBe(DID);
    expect(spaceAuthority(`at://${DID}/space/computer.spaces.chat/k`)).toBe(DID);
    expect(spaceAuthority(`at://${DID}/app.bsky.feed.post/3k`)).toBe("");
  });
});

describe("isDid", () => {
  it("takes a DID as atproto writes one, did:web ports and paths included", () => {
    for (const d of [DID, "did:web:example.com", "did:web:example.com%3A8080", "did:web:example.com:user:alice"]) {
      expect(isDid(d)).toBe(true);
    }
  });

  it("refuses one that ends in a colon or a percent sign, has an upper-case method, or is too long", () => {
    for (const d of ["did:web:example.com:", "did:plc:abc%", "did:PLC:abc", "did:plc:", "plc:abc", `did:plc:${"a".repeat(2048)}`]) {
      expect(isDid(d)).toBe(false);
    }
  });
});

describe("isNsid and isRecordKey", () => {
  it("take atproto's syntax", () => {
    for (const nsid of ["computer.spaces.note", "com.atproto.memberspace.member", "com.example-host.fooBar"]) {
      expect(isNsid(nsid)).toBe(true);
    }
    for (const key of ["3mabcdefghij2", "self", "a:b", "a_b~c.d-e"]) expect(isRecordKey(key)).toBe(true);
  });
  it("turn away what only looks like one", () => {
    for (const nsid of ["com.example.3", "com.example.foo-bar", "com.example", `com.${"a".repeat(64)}.x`, 7, null]) {
      expect(isNsid(nsid)).toBe(false);
    }
    const authority = (n: number) => [..."abcd"].map((c) => c.repeat(63)).join(".").slice(0, n);
    expect(isNsid(`${authority(253)}.${"x".repeat(63)}`)).toBe(true);
    expect(isNsid(`${authority(254)}.x`)).toBe(false);
    for (const key of ["any+space", "a%2Fb", ".", "..", "", "a".repeat(513), { k: 1 }]) expect(isRecordKey(key)).toBe(false);
  });
});
