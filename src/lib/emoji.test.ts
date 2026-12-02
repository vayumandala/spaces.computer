import { describe, expect, it } from "vitest";
import {
  emojiOnly,
  emoticonsToEmoji,
  expandShortcodes,
  shortcodeSuggestions,
} from "./emoji";

describe("expandShortcodes", () => {
  it("replaces known tokens", () => {
    expect(expandShortcodes(":smile:")).toBe("😄");
    expect(expandShortcodes("nice :+1: work :tada:")).toBe("nice 👍 work 🎉");
    expect(expandShortcodes(":smile::grin:")).toBe("😄😁");
    expect(expandShortcodes("(:smile:)")).toBe("(😄)");
    expect(expandShortcodes("ok :100:.")).toBe("ok 💯.");
  });

  it("leaves unknown names alone", () => {
    expect(expandShortcodes(":notathing: and :smile:")).toBe(":notathing: and 😄");
  });

  it("leaves a lone colon and times alone", () => {
    expect(expandShortcodes("note: 12:30")).toBe("note: 12:30");
    expect(expandShortcodes("12:30:45")).toBe("12:30:45");
    expect(expandShortcodes("a:b:")).toBe("a:b:");
    expect(expandShortcodes(":smile:s")).toBe(":smile:s");
    expect(expandShortcodes("x:smile:")).toBe("x:smile:");
  });

  it("is exact on the name", () => {
    expect(expandShortcodes(":Smile:")).toBe(":Smile:");
  });

  it("recovers when an unknown token shares a colon with a known one", () => {
    expect(expandShortcodes(":nope:smile:")).toBe(":nope:smile:");
    expect(expandShortcodes("x:y :smile:")).toBe("x:y 😄");
  });
});

describe("emoticonsToEmoji", () => {
  it("maps standalone emoticons", () => {
    expect(emoticonsToEmoji("hi :)")).toBe("hi 🙂");
    expect(emoticonsToEmoji(":-) (: :( :-(")).toBe("🙂 🙂 🙁 🙁");
    expect(emoticonsToEmoji(":D ;) :P :p <3 </3")).toBe("😀 😉 😛 😛 ❤️ 💔");
    expect(emoticonsToEmoji(":O :o :/ :| xD XD :'( :* B)")).toBe("😮 😮 😕 😐 😆 😆 😢 😘 😎");
    expect(emoticonsToEmoji("a\n:)\tb")).toBe("a\n🙂\tb");
  });

  it("leaves emoticons that touch other text", () => {
    expect(emoticonsToEmoji("great:)")).toBe("great:)");
    expect(emoticonsToEmoji("B)ad")).toBe("B)ad");
    expect(emoticonsToEmoji("(x:)")).toBe("(x:)");
  });

  it("never touches a URL", () => {
    expect(emoticonsToEmoji("https://example.com/:)")).toBe("https://example.com/:)");
    expect(emoticonsToEmoji("http:/")).toBe("http:/");
    expect(emoticonsToEmoji("at://did:plc:x/a.b.c/:D")).toBe("at://did:plc:x/a.b.c/:D");
  });

  it("returns plain text unchanged", () => {
    expect(emoticonsToEmoji("nothing here")).toBe("nothing here");
    expect(emoticonsToEmoji("")).toBe("");
  });
});

describe("shortcodeSuggestions", () => {
  it("lists names by prefix, up to the limit", () => {
    const out = shortcodeSuggestions("sm", 10);
    expect(out.map((s) => s.name)).toEqual(
      expect.arrayContaining(["smile", "smiley", "smirk", "smiling_face_with_three_hearts"]),
    );
    expect(out.every((s) => s.name.startsWith("sm") && s.emoji.length > 0)).toBe(true);
    expect(shortcodeSuggestions("s", 3)).toHaveLength(3);
  });

  it("ignores case in the prefix and finds nothing for nonsense", () => {
    expect(shortcodeSuggestions("TA")[0]).toEqual({ name: "tada", emoji: "🎉" });
    expect(shortcodeSuggestions("zzzzz")).toEqual([]);
  });
});

describe("emojiOnly", () => {
  it("is true for one to three emoji", () => {
    expect(emojiOnly("🙂")).toBe(true);
    expect(emojiOnly("🙂🎉")).toBe(true);
    expect(emojiOnly("🙂 🎉 🚀")).toBe(true);
    expect(emojiOnly("❤️")).toBe(true);
    expect(emojiOnly("👍🏽")).toBe(true);
    expect(emojiOnly("👨‍👩‍👧")).toBe(true);
    expect(emojiOnly("🇯🇵")).toBe(true);
  });

  it("is false for text, mixes, and more than three", () => {
    expect(emojiOnly("")).toBe(false);
    expect(emojiOnly("ok")).toBe(false);
    expect(emojiOnly("ok 🙂")).toBe(false);
    expect(emojiOnly("🙂🙂🙂🙂")).toBe(false);
    expect(emojiOnly("© 2026")).toBe(false);
    expect(emojiOnly("©")).toBe(false);
  });
});
