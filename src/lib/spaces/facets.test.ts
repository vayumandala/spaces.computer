import { describe, expect, it } from "vitest";
import { detectFacets, LINK, MENTION, segments, type Facet } from "./facets";

const bytes = (s: string) => new TextEncoder().encode(s).length;
const ALICE = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

describe("detectFacets", () => {
  it("finds nothing in plain text", () => {
    expect(detectFacets("just words, no links here.")).toEqual([]);
    expect(detectFacets("")).toEqual([]);
  });

  it("finds a URL mid-sentence and leaves the trailing period", () => {
    const text = "see https://example.com/a/b?x=1. then";
    const [f] = detectFacets(text);
    expect(f.features).toEqual([{ $type: LINK, uri: "https://example.com/a/b?x=1" }]);
    expect(f.index).toEqual({ byteStart: 4, byteEnd: 4 + "https://example.com/a/b?x=1".length });
    expect(text.slice(f.index.byteStart, f.index.byteEnd)).toBe("https://example.com/a/b?x=1");
  });

  it("keeps a balanced paren and drops an unbalanced one", () => {
    const wiki = "https://en.wikipedia.org/wiki/Foo_(bar)";
    expect(detectFacets(wiki)[0].features[0]).toEqual({ $type: LINK, uri: wiki });
    const [f] = detectFacets("(see https://example.com/x)");
    expect(f.features[0]).toEqual({ $type: LINK, uri: "https://example.com/x" });
  });

  it("finds an at:// URI", () => {
    const uri = `at:space/${ALICE}/computer.spaces.chat/3lk2vqm4c7s2n/${ALICE}/computer.spaces.message/3lk2vqm4c7s2o`;
    const [f] = detectFacets(`look at ${uri}, ok?`);
    expect(f.features).toEqual([{ $type: LINK, uri }]);
    expect(f.index.byteStart).toBe(8);
    expect(f.index.byteEnd).toBe(8 + uri.length);
  });

  it("counts UTF-8 bytes, not characters, before a link", () => {
    const text = "héllo wörld 🙂 https://example.com";
    const [f] = detectFacets(text);
    const start = bytes("héllo wörld 🙂 ");
    expect(f.index).toEqual({ byteStart: start, byteEnd: start + bytes("https://example.com") });
    expect(f.index.byteStart).not.toBe(text.indexOf("https"));
  });

  it("makes a mention only for a handle it knows, any case", () => {
    const text = "hi @Alice.test and @nobody.example";
    const facets = detectFacets(text, { "alice.test": ALICE });
    expect(facets).toHaveLength(1);
    expect(facets[0].features).toEqual([{ $type: MENTION, did: ALICE }]);
    expect(text.slice(facets[0].index.byteStart, facets[0].index.byteEnd)).toBe("@Alice.test");
  });

  it("does not read the @ inside a URL as a mention", () => {
    const facets = detectFacets("https://example.com/@alice.test", { "alice.test": ALICE });
    expect(facets).toHaveLength(1);
    expect(facets[0].features[0].$type).toBe(LINK);
  });

  it("orders facets by position", () => {
    const facets = detectFacets("@alice.test see https://example.com", { "alice.test": ALICE });
    expect(facets.map((f) => f.features[0].$type)).toEqual([MENTION, LINK]);
  });
});

describe("segments", () => {
  it("is one plain run without facets", () => {
    expect(segments("hello", undefined)).toEqual([{ text: "hello" }]);
    expect(segments("hello", [])).toEqual([{ text: "hello" }]);
    expect(segments("", [])).toEqual([]);
  });

  it("splits around a facet", () => {
    const text = "see https://example.com now";
    const out = segments(text, detectFacets(text));
    expect(out).toEqual([
      { text: "see " },
      { text: "https://example.com", feature: { $type: LINK, uri: "https://example.com" } },
      { text: " now" },
    ]);
  });

  it("round-trips non-ASCII text through byte offsets", () => {
    const text = "🙂 @alice.test 日本語 https://example.com/ü";
    const out = segments(text, detectFacets(text, { "alice.test": ALICE }));
    expect(out.map((s) => s.text).join("")).toBe(text);
    expect(out[1]).toEqual({ text: "@alice.test", feature: { $type: MENTION, did: ALICE } });
    expect(out[3].feature).toEqual({ $type: LINK, uri: "https://example.com/ü" });
  });

  it("ignores a facet that overlaps an earlier one", () => {
    const text = "abcdefgh";
    const facets: Facet[] = [
      { index: { byteStart: 0, byteEnd: 4 }, features: [{ $type: LINK, uri: "https://a" }] },
      { index: { byteStart: 2, byteEnd: 6 }, features: [{ $type: LINK, uri: "https://b" }] },
    ];
    expect(segments(text, facets)).toEqual([
      { text: "abcd", feature: { $type: LINK, uri: "https://a" } },
      { text: "efgh" },
    ]);
  });

  it("ignores facets out of range, reversed, or inside a code point", () => {
    const text = "🙂 hi";
    const bad: Facet[] = [
      { index: { byteStart: 0, byteEnd: 99 }, features: [{ $type: LINK, uri: "https://a" }] },
      { index: { byteStart: 5, byteEnd: 3 }, features: [{ $type: LINK, uri: "https://a" }] },
      { index: { byteStart: 1, byteEnd: 4 }, features: [{ $type: LINK, uri: "https://a" }] },
      { index: { byteStart: -1, byteEnd: 2 }, features: [{ $type: LINK, uri: "https://a" }] },
    ];
    expect(segments(text, bad)).toEqual([{ text }]);
  });

  it("keeps the text plain when the feature type is unknown", () => {
    const text = "hello world";
    const facets = [
      { index: { byteStart: 0, byteEnd: 5 }, features: [{ $type: "x.y#z", foo: 1 }] },
    ] as unknown as Facet[];
    expect(segments(text, facets)).toEqual([{ text: "hello" }, { text: " world" }]);
  });
});

describe("facets within the message lexicon", () => {
  it("leaves a link over 2048 bytes as plain text, counting bytes", () => {
    const long = `https://example.com/${"é".repeat(1100)}`;
    expect(detectFacets(`see ${long}`)).toEqual([]);
    expect(detectFacets("see https://example.com/a")[0].features[0].$type).toBe("computer.spaces.message#link");
  });

  it("finds no mention inside a link too long to keep", () => {
    const text = `https://example.com/${"a".repeat(2050)}(@alice.test)`;
    expect(detectFacets(text, { "alice.test": "did:plc:alice" })).toEqual([]);
  });

  it("marks at most 100 spans", () => {
    const text = Array.from({ length: 150 }, (_, i) => `https://e${i}.example`).join(" ");
    expect(detectFacets(text)).toHaveLength(100);
  });
});
