import { describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ sessions: [] as { did: string }[], removeSession: () => {} }));
const clearNotifyTokens = vi.hoisted(() => vi.fn());
vi.mock("@/stores/auth", () => ({ useAuthStore: { getState: () => auth } }));
vi.mock("@/stores/windows", () => ({ useWindows: {} }));
vi.mock("@/lib/auth/oauth-client", () => ({ signOut: async () => {} }));
vi.mock("@/lib/spaces/pending-writes", () => ({ settleWrites: async () => {} }));
vi.mock("@/lib/spaces/credential", () => ({ clearCredentialCache: () => {}, clearNotifyTokens }));
vi.mock("@/lib/spaces/blob-url", () => ({ clearBlobUrls: () => {} }));
vi.mock("@/lib/hooks/use-chat-messages", () => ({ clearChatCache: () => {} }));
vi.mock("@/lib/wallpaper", () => ({ forgetWallpaper: () => {} }));
vi.mock("@/lib/push", () => ({ forgetPush: async () => {}, clearPushLeaving: () => {} }));

const { forgetLocalSession, keysToForget } = await import("./end-session");
const { heldKey } = await import("@/lib/held-drafts");

const ME = "did:plc:me";
const OTHER = "did:plc:other";
const keys = [
  `os-chat-draft:${ME}:at:space/x/computer.spaces.chat/a`,
  `os-chat-draft:${OTHER}:at:space/x/computer.spaces.chat/b`,
  `os-wallpaper:${ME}`,
  `os-icons:${OTHER}`,
  `os-push:${ME}`,
  `os-push:${OTHER}`,
  "os-notify-tokens",
  "os-profile-marker",
  "os-view:folder",
  "os-drive-folded",
  "atproto-space-os-theme",
  "atproto-space-auth",
  "unrelated",
];

describe("keysToForget", () => {
  it("removes only the signed-out account's keys while others remain", () => {
    expect(keysToForget(keys, ME, false)).toEqual([keys[0], keys[2], keys[4]]);
  });

  it("removes every app key but UI preferences with the last account", () => {
    expect(keysToForget(keys, ME, true)).toEqual([keys[0], keys[1], keys[2], keys[3], keys[4], keys[5], "os-notify-tokens", "os-profile-marker"]);
  });
});

describe("keysToForget and unsaved drafts", () => {
  const drafts = [heldKey(ME, "tasks home", "3lk2vqm4c7s2n"), heldKey(ME, "notes", `at:space/${ME}/x`), heldKey(OTHER, "journal", "2026-11-17")];

  it("keeps every account's unsaved drafts, signed out or not", () => {
    expect(keysToForget(drafts, ME, false)).toEqual([]);
    expect(keysToForget(drafts, ME, true)).toEqual([]);
  });

  it("still forgets the account's other keys beside them", () => {
    expect(keysToForget([...drafts, `os-wallpaper:${ME}`], ME, false)).toEqual([`os-wallpaper:${ME}`]);
  });
});

describe("keysToForget after an expiry", () => {
  it("keeps unsent chat text, which a sign-out removes", () => {
    const draft = `os-chat-draft:${ME}:at:space/${ME}/computer.spaces.chat/3lk2vqm4c7s2n`;
    const keys = [draft, `os-wallpaper:${ME}`];
    expect(keysToForget(keys, ME, false)).toEqual(keys);
    expect(keysToForget(keys, ME, false, { expired: true })).toEqual([`os-wallpaper:${ME}`]);
    expect(keysToForget(keys, ME, true, { expired: true })).toEqual([`os-wallpaper:${ME}`]);
  });
});

describe("forgetLocalSession", () => {
  it("clears the notify tokens with the last account only", () => {
    auth.sessions = [{ did: ME }, { did: OTHER }];
    forgetLocalSession(ME);
    expect(clearNotifyTokens).not.toHaveBeenCalled();
    auth.sessions = [{ did: ME }];
    forgetLocalSession(ME);
    expect(clearNotifyTokens).toHaveBeenCalledTimes(1);
  });
});
