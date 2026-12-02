import { describe, expect, it, vi } from "vitest";

vi.mock("@/stores/auth", () => ({ useActiveSession: () => null }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn() }));

import { inTurns, retainedMessages, type ChatMessages } from "./use-chat-messages";

const ME = "did:plc:me";
const THEM = "did:plc:them";
const kept = {
  messages: [
    { author: ME, rkey: "a" },
    { author: THEM, rkey: "b" },
  ],
  failures: [],
  refused: 0,
} as unknown as ChatMessages;

describe("retainedMessages", () => {
  it("keeps the last messages when a read fails, less a writer taken out", () => {
    const access = { state: "ready", repos: [{ did: ME }] } as never;
    expect(retainedMessages(kept, undefined, access)!.messages.map((m) => m.rkey)).toEqual(["a"]);
  });
  it("keeps them all when the access is not ready", () => {
    expect(retainedMessages(kept, undefined, { state: "error" } as never)).toBe(kept);
  });
  it("keeps nothing once the space is gone", () => {
    expect(retainedMessages(kept, undefined, { state: "absent" } as never)).toBeUndefined();
  });
  it("returns a fresh read as it is", () => {
    expect(retainedMessages(kept, kept, { state: "ready", repos: [] } as never)).toBe(kept);
  });
});

describe("inTurns", () => {
  it("runs no more than the limit at once, and keeps the order", async () => {
    let running = 0;
    let most = 0;
    const out = await inTurns([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3, async (n) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 11 - n));
      running -= 1;
      return n * 2;
    });
    expect(most).toBe(3);
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
  });
});
