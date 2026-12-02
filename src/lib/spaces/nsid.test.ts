import { describe, expect, it } from "vitest";
import { isValidNsid } from "./nsid";

describe("isValidNsid", () => {
  it("accepts ordinary NSIDs", () => {
    for (const nsid of [
      "com.example.thing",
      "app.bsky.feed.post",
      "computer.spaces.home",
      "at.atproto.test.membersonly",
      "com.example.deeply.nested.name",
      "com.4example.thing", // a digit may start a later authority segment
      "com.ex-ample.thing", // hyphens inside a segment are fine
    ]) {
      expect(isValidNsid(nsid), nsid).toBe(true);
    }
  });

  it("rejects malformed authority segments", () => {
    for (const nsid of [
      "com.-example.thing", // leading hyphen
      "com.example-.thing", // trailing hyphen
      "4com.example.thing", // first segment starts with a digit
      "com..thing", // empty segment
      ".com.example.thing", // empty leading segment
      "com.exa_mple.thing", // underscore
      "com.exámple.thing", // non-ASCII
    ]) {
      expect(isValidNsid(nsid), nsid).toBe(false);
    }
  });

  it("rejects malformed name segments", () => {
    for (const nsid of [
      "com.example.thing2", // digits
      "com.example.thing-two", // hyphen
      "com.example.", // empty name
      "com.example.thing.", // trailing dot
    ]) {
      expect(isValidNsid(nsid), nsid).toBe(false);
    }
  });

  it("requires an authority plus a name", () => {
    expect(isValidNsid("com.example")).toBe(false);
    expect(isValidNsid("example")).toBe(false);
    expect(isValidNsid("")).toBe(false);
  });

  it("enforces length limits", () => {
    const seg63 = "a".repeat(63);
    expect(isValidNsid(`com.${seg63}.thing`)).toBe(true);
    expect(isValidNsid(`com.${"a".repeat(64)}.thing`)).toBe(false);
    expect(isValidNsid(`com.example.${"a".repeat(63)}`)).toBe(true);
    expect(isValidNsid(`com.example.${"a".repeat(64)}`)).toBe(false);

    // Authority over 253 chars, and the whole NSID over 317.
    const longAuthority = ["com", ...Array(5).fill(seg63)].join(".");
    expect(isValidNsid(`${longAuthority}.thing`)).toBe(false);
  });
});
