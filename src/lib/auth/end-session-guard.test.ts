import { beforeEach, describe, expect, it, vi } from "vitest";

const saveWindows = vi.hoisted(() => vi.fn());
const closeAll = vi.hoisted(() => vi.fn());
const release = vi.hoisted(() => vi.fn());
const signOut = vi.hoisted(() => vi.fn(async () => {}));
const removeSession = vi.hoisted(() => vi.fn());
const endLeaving = vi.hoisted(() => vi.fn());
const beginLeaving = vi.hoisted(() => vi.fn());
vi.mock("@/stores/auth", () => ({
  useAuthStore: { getState: () => ({ sessions: [{ did: "did:plc:me" }], activeSessionDid: "did:plc:me", removeSession }) },
}));
vi.mock("@/stores/windows", () => ({ useWindows: { getState: () => ({ closeAll, beginLeaving }) }, saveWindows }));
vi.mock("@/lib/auth/oauth-client", () => ({ signOut }));
vi.mock("@/lib/spaces/pending-writes", () => ({ settleWrites: async () => {} }));
vi.mock("@/lib/spaces/credential", () => ({ clearCredentialCache: () => {}, clearNotifyTokens: () => {} }));
vi.mock("@/lib/spaces/blob-url", () => ({ clearBlobUrls: () => {} }));
vi.mock("@/lib/hooks/use-chat-messages", () => ({ clearChatCache: () => {} }));
vi.mock("@/lib/wallpaper", () => ({ forgetWallpaper: () => {} }));
vi.mock("@/lib/push", () => ({ forgetPush: async () => {}, clearPushLeaving: () => {} }));

import { useDiscardPrompt } from "@/stores/discard-prompt";
import { endSession, windowsReadyToClose } from "./end-session";
import { HeldDrafts, stashDraft, stashedDraft } from "@/lib/held-drafts";

const ME = "did:plc:me";
const OTHER = "did:plc:other";
const answer = (discard: boolean) => useDiscardPrompt.getState().answer!(discard);

beforeEach(() => {
  vi.clearAllMocks();
  beginLeaving.mockReturnValue(endLeaving);
  useDiscardPrompt.setState({ answer: null });
});

describe("windowsReadyToClose", () => {
  it("is ready without asking when every window saved", async () => {
    saveWindows.mockResolvedValue({ ok: true, release });
    expect(await windowsReadyToClose(ME)).toBe(true);
    expect(useDiscardPrompt.getState().answer).toBeNull();
  });

  it("asks when one could not save, and goes on only if the person discards", async () => {
    saveWindows.mockResolvedValue({ ok: false, release });
    const discarding = windowsReadyToClose(ME);
    await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
    answer(true);
    expect(await discarding).toBe(true);

    const cancelling = windowsReadyToClose(ME);
    await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
    answer(false);
    expect(await cancelling).toBe(false);
    // Cancel unlocks the windows that saved. A discard leaves them to close.
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("windowsReadyToClose and stashed drafts", () => {
  it("forgets this page's drafts for the account on a discard, and only then", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return store.size;
      },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      // An open journal window has the draft.
      const editor = new HeldDrafts<string>("journal", ME);
      editor.hold("2026-11-17", "unsaved");
      stashDraft(OTHER, "journal", "2026-11-17", "theirs");
      saveWindows.mockResolvedValue({ ok: false, release });
      const cancelling = windowsReadyToClose(ME);
      await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
      answer(false);
      expect(await cancelling).toBe(false);
      expect(stashedDraft(ME, "journal", "2026-11-17", "")).toBe("unsaved");
      expect(editor.entries()).toEqual([["2026-11-17", "unsaved"]]);

      const discarding = windowsReadyToClose(ME);
      await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
      answer(true);
      expect(await discarding).toBe(true);
      expect(stashedDraft(ME, "journal", "2026-11-17", "")).toBeUndefined();
      // After the discard, the closing window has nothing to save.
      expect(editor.entries()).toEqual([]);
      // Uses the windows' account, not whichever account is active by then.
      expect(stashedDraft(OTHER, "journal", "2026-11-17", "")).toBe("theirs");

      const other = windowsReadyToClose(OTHER);
      await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
      answer(true);
      expect(await other).toBe(true);
      expect(stashedDraft(OTHER, "journal", "2026-11-17", "")).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("endSession with unsaved work", () => {
  it("signs out untouched when every window saved", async () => {
    saveWindows.mockResolvedValue({ ok: true, release });
    expect(await endSession(ME)).toBe(true);
    expect(signOut).toHaveBeenCalledWith(ME);
    expect(removeSession).toHaveBeenCalledWith(ME);
  });

  it("keeps the session and the windows when the person cancels", async () => {
    saveWindows.mockResolvedValue({ ok: false, release });
    const ending = endSession(ME);
    await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
    answer(false);
    expect(await ending).toBe(false);
    expect(closeAll).not.toHaveBeenCalled();
    expect(signOut).not.toHaveBeenCalled();
    expect(removeSession).not.toHaveBeenCalled();
  });

  it("signs out when the person discards", async () => {
    saveWindows.mockResolvedValue({ ok: false, release });
    const ending = endSession(ME);
    await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
    answer(true);
    // The window still can't save, so the check before revoking prompts again.
    await vi.waitFor(() => expect(saveWindows).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
    answer(true);
    expect(await ending).toBe(true);
    expect(signOut).toHaveBeenCalledWith(ME);
    expect(removeSession).toHaveBeenCalledWith(ME);
  });
});

describe("endSession leaving state", () => {
  it("locks new windows for the whole sign-out and unlocks at the end", async () => {
    saveWindows.mockResolvedValue({ ok: true, release });
    await endSession(ME);
    expect(beginLeaving).toHaveBeenCalledTimes(1);
    expect(endLeaving).toHaveBeenCalledTimes(1);
    // Locked before the first save check, unlocked after the last close.
    expect(beginLeaving.mock.invocationCallOrder[0]).toBeLessThan(saveWindows.mock.invocationCallOrder[0]);
    expect(endLeaving.mock.invocationCallOrder[0]).toBeGreaterThan(removeSession.mock.invocationCallOrder[0]);
  });

  it("unlocks when the person cancels", async () => {
    saveWindows.mockResolvedValue({ ok: false, release });
    const ending = endSession(ME);
    await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
    answer(false);
    await ending;
    expect(endLeaving).toHaveBeenCalledTimes(1);
  });

  it("checks again before revoking, and keeps the session when that check is cancelled", async () => {
    saveWindows
      .mockResolvedValueOnce({ ok: true, release })
      .mockResolvedValueOnce({ ok: false, release });
    const ending = endSession(ME);
    await vi.waitFor(() => expect(useDiscardPrompt.getState().answer).not.toBeNull());
    answer(false);
    expect(await ending).toBe(false);
    expect(saveWindows).toHaveBeenCalledTimes(2);
    expect(signOut).not.toHaveBeenCalled();
    expect(removeSession).not.toHaveBeenCalled();
    expect(endLeaving).toHaveBeenCalledTimes(1);
  });

  it("saves a window that slipped in before revoking", async () => {
    saveWindows.mockResolvedValue({ ok: true, release });
    await endSession(ME);
    expect(saveWindows).toHaveBeenCalledTimes(2);
    expect(saveWindows.mock.invocationCallOrder[1]).toBeLessThan(signOut.mock.invocationCallOrder[0]);
  });

  it("goes on to local cleanup and releases the lock when the host never answers the sign-out", async () => {
    saveWindows.mockResolvedValue({ ok: true, release });
    signOut.mockImplementationOnce(() => new Promise<void>(() => {}));
    vi.useFakeTimers();
    try {
      const ending = endSession(ME);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await ending).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(removeSession).toHaveBeenCalledWith(ME);
    expect(endLeaving).toHaveBeenCalledTimes(1);
  });
});
