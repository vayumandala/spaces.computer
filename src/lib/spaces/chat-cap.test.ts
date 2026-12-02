import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_GRAPHEMES, messageTooLong, tooLongError } from "./chat";

describe("messageTooLong", () => {
  it("holds a message to the lexicon's 3000 graphemes and 10000 bytes", () => {
    expect(messageTooLong("a".repeat(MAX_MESSAGE_GRAPHEMES))).toBe(false);
    expect(messageTooLong("a".repeat(MAX_MESSAGE_GRAPHEMES + 1))).toBe(true);
    // One grapheme of four code points and 12 bytes, so the byte limit is hit first.
    const cluster = "\u0915\u094D\u0937\u093F";
    expect(messageTooLong(cluster.repeat(833))).toBe(false);
    expect(messageTooLong(cluster.repeat(834))).toBe(true);
  });
});

describe("tooLongError", () => {
  it("names the cap the message is over", () => {
    expect(tooLongError("a".repeat(MAX_MESSAGE_GRAPHEMES))).toBeNull();
    expect(tooLongError("a".repeat(MAX_MESSAGE_GRAPHEMES + 1))).toBe("Messages can be up to 3,000 characters.");
    expect(tooLongError("\u{1F469}\u200D\u{1F469}\u200D\u{1F467}".repeat(834))).toBe("Messages can be up to 10,000 bytes.");
  });
});
