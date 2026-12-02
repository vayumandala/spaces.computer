import { describe, expect, it } from "vitest";
import { plainLabel, stripTrailingPunct } from "./plain-text";

describe("plainLabel", () => {
  it("removes direction overrides, marks and invisible spacers", () => {
    expect(plainLabel("‮moc.elpmaxe")).toBe("moc.elpmaxe");
    expect(plainLabel("ali​ce")).toBe("alice");
    expect(plainLabel("⁦Book club⁩‏")).toBe("Book club");
    expect(plainLabel("﻿Notes⁠")).toBe("Notes");
  });

  it("keeps joiners that scripts and emoji need", () => {
    expect(plainLabel("क्‍ष")).toBe("क्‍ष");
    expect(plainLabel("می‌خواهم")).toBe("می‌خواهم");
  });

  it("puts a name on one line", () => {
    expect(plainLabel("  Book\n\nclub\t ")).toBe("Book club");
  });
});

describe("stripTrailingPunct", () => {
  it("drops the punctuation that ends a word, and only that", () => {
    expect(stripTrailingPunct("done.")).toBe("done");
    expect(stripTrailingPunct("why?!")).toBe("why");
    expect(stripTrailingPunct("a.b")).toBe("a.b");
    expect(stripTrailingPunct("...")).toBe("");
  });

  it("stays fast on a long run of punctuation that does not end the word", () => {
    const word = `${".".repeat(200_000)}x`;
    const start = performance.now();
    expect(stripTrailingPunct(word)).toBe(word);
    expect(performance.now() - start).toBeLessThan(50);
  });
});
