import { describe, expect, it } from "vitest";
import { legacyKeyToNew, moveLegacySpaceKeys, resetLegacySpaceKeys } from "./legacy-space-keys";

function storage(init: Record<string, string>): Storage {
  const m = new Map(Object.entries(init));
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  };
}

const ME = "did:plc:me";
const OLD = "at://did:plc:owner/space/computer.spaces.chat/k";
const NEW = "at:space/did:plc:owner/computer.spaces.chat/k";

describe("moveLegacySpaceKeys", () => {
  it("moves chat drafts and held drafts keyed by an old-form space to the new form", () => {
    resetLegacySpaceKeys();
    const s = storage({
      [`os-chat-draft:${ME}:${OLD}`]: '{"box":"hi","sending":{}}',
      [`os-unsaved:${ME} tasks ${OLD.replace("chat", "list")} 3k`]: "{}",
      "os-icons:did:plc:me": "{}",
    });
    moveLegacySpaceKeys(s);
    expect(s.getItem(`os-chat-draft:${ME}:${NEW}`)).toBe('{"box":"hi","sending":{}}');
    expect(s.getItem(`os-chat-draft:${ME}:${OLD}`)).toBeNull();
    expect(s.getItem(`os-unsaved:${ME} tasks ${NEW.replace("chat", "list")} 3k`)).toBe("{}");
    expect(s.getItem("os-icons:did:plc:me")).toBe("{}");
  });

  it("keeps a draft already under the new key, and runs once per page", () => {
    resetLegacySpaceKeys();
    const s = storage({ [`os-chat-draft:${ME}:${OLD}`]: "old", [`os-chat-draft:${ME}:${NEW}`]: "new" });
    moveLegacySpaceKeys(s);
    expect(s.getItem(`os-chat-draft:${ME}:${NEW}`)).toBe("new");
    expect(s.length).toBe(1);
    s.setItem(`os-chat-draft:${ME}:${OLD}`, "again");
    moveLegacySpaceKeys(s);
    expect(s.getItem(`os-chat-draft:${ME}:${OLD}`)).toBe("again");
  });

  it("does nothing, without throwing, where storage is denied", () => {
    resetLegacySpaceKeys();
    const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
    try {
      expect(() => moveLegacySpaceKeys()).not.toThrow();
    } finally {
      if (desc) Object.defineProperty(globalThis, "localStorage", desc);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  it("rewrites every old-form space in a key and leaves public URIs", () => {
    expect(legacyKeyToNew(`x ${OLD}/did:plc:a/computer.spaces.message/3k`)).toBe(`x ${NEW}/did:plc:a/computer.spaces.message/3k`);
    expect(legacyKeyToNew("x at://did:plc:a/app.bsky.feed.post/3k")).toBe("x at://did:plc:a/app.bsky.feed.post/3k");
  });
});
