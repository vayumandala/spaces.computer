/**
 * Local sign-out cleanup, shared by the menu bar, the desktop and the
 * session watchdog. Clears space credentials, blob URLs, chat caches, the
 * wallpaper pin, the push subscription, the stored session, and the
 * account's drafts and other stored keys. The caller handles token
 * revocation at the host.
 */
import { useAuthStore } from "@/stores/auth";
import { saveWindows, useWindows } from "@/stores/windows";
import { askDiscard } from "@/stores/discard-prompt";
import { signOut } from "@/lib/auth/oauth-client";
import { settleWrites } from "@/lib/spaces/pending-writes";
import { clearCredentialCache, clearNotifyTokens } from "@/lib/spaces/credential";
import { clearBlobUrls } from "@/lib/spaces/blob-url";
import { clearChatCache } from "@/lib/hooks/use-chat-messages";
import { forgetWallpaper } from "@/lib/wallpaper";
import { clearPushLeaving, forgetPush } from "@/lib/push";
import { forgetSyncerFilter } from "@/lib/push-state";
import { ACCENT_KEY, THEME_KEY } from "@/lib/appearance-keys";
import { AUTH_STORAGE_KEY } from "@/lib/auth/constants";
import { discardPageDrafts, HELD_PREFIX } from "@/lib/held-drafts";
import { CHAT_DRAFT_PREFIX } from "@/lib/spaces/chat-draft";

/** UI preferences kept after the last sign-out. None are account data. */
const KEPT_PREFIXES = ["os-view:", "os-drive-folded", THEME_KEY, ACCENT_KEY, AUTH_STORAGE_KEY];

/**
 * localStorage keys to remove on sign-out. Removes the keys for the
 * account's DID and, for the last account, the app's other keys except UI
 * preferences. Keeps editor drafts, and chat drafts if the session expired.
 */
export function keysToForget(
  keys: string[],
  did: string,
  last: boolean,
  opts: { expired?: boolean } = {},
): string[] {
  return keys.filter((k) => {
    if (k.startsWith(HELD_PREFIX)) return false;
    if (opts.expired && k.startsWith(CHAT_DRAFT_PREFIX)) return false;
    // Older keys use at:// space URIs instead of at:space/.
    if (k.endsWith(`:${did}`) || k.includes(`:${did}:at:space/`) || k.includes(`:${did}:at://`)) return true;
    if (!last) return false;
    const ours = k.startsWith("os-") || k.startsWith("atproto-space-");
    return ours && !KEPT_PREFIXES.some((p) => k.startsWith(p));
  });
}

function forgetStoredKeys(did: string, last: boolean, opts: { expired?: boolean }): void {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(
      (k): k is string => k !== null,
    );
    for (const k of keysToForget(keys, did, last, opts)) localStorage.removeItem(k);
  } catch {
    // storage unavailable
  }
}

/**
 * Signed-in account DIDs read from storage, which includes another tab's
 * sign-in before this tab is notified. Falls back to the in-memory list if
 * storage can't be read.
 */
function storedSessionDids(): string[] {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    const sessions = raw ? (JSON.parse(raw) as { state?: { sessions?: { did: string }[] } }).state?.sessions : undefined;
    if (Array.isArray(sessions)) return sessions.map((s) => s.did);
  } catch {
    // Unreadable. Use this tab's list.
  }
  return useAuthStore.getState().sessions.map((s) => s.did);
}

export function forgetLocalSession(did: string, opts: { expired?: boolean } = {}): void {
  const last = storedSessionDids().every((d) => d === did);
  forgetAccountCaches(did, last);
  forgetStoredKeys(did, last, opts);
  useAuthStore.getState().removeSession(did);
}

/**
 * Clears an account's in-memory caches (not its stored session). Runs on
 * sign-out and account switch, because blob URLs, live revs and the
 * wallpaper pin aren't keyed by account.
 */
export function forgetAccountCaches(did: string, last = false): void {
  // Run each step separately so one failure doesn't skip the rest.
  const steps: (() => void)[] = [
    clearCredentialCache,
    forgetWallpaper,
    // Blobs fetched with those credentials are no longer needed.
    clearBlobUrls,
    () => clearChatCache(did),
  ];
  for (const step of steps) {
    try {
      step();
    } catch {
      // Storage unavailable or cache already cleared.
    }
  }
  // Registrations are shared by signed-in accounts. Once none remain,
  // clear the in-memory copy too, or a later hello would write it back.
  if (last) clearNotifyTokens();
}

/**
 * Saves every window before they all close (sign-out, account switch, new
 * sign-in). If one fails, it stays open with its error and the user can
 * discard or cancel. Returns false on cancel, with nothing closed. `did` is
 * the account that owns the windows, since another tab can change the
 * active account while the prompt is open.
 */
export async function windowsReadyToClose(did: string): Promise<boolean> {
  const saved = await saveWindows();
  if (saved.ok) return true;
  // The person already chose to keep their changes at a window's prompt.
  if (saved.cancelled) {
    saved.release();
    return false;
  }
  // Windows that saved stay locked while the user decides.
  const discard = await askDiscard();
  if (!discard) {
    saved.release();
    return false;
  }
  // Also drop this page's stashed drafts, or the next open would restore
  // them, and release the editors so closing writes nothing.
  discardPageDrafts(did);
  return true;
}

/** Resolves when `work` settles or after `ms`, whichever is first. Rejects if `work` rejects first. */
function within(work: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise((resolve) => (timer = setTimeout(resolve, ms)));
  return Promise.race([work, gaveUp]).finally(() => clearTimeout(timer));
}

/**
 * Signs an account out. Windows save and close, and pending writes get a
 * few seconds to finish, before the tokens are revoked and local data is
 * cleared. Returns false if the user cancelled.
 */
export async function endSession(
  did: string,
  opts: { onLocalCleared?: () => void } = {},
): Promise<boolean> {
  // Block new windows. One opened during the waits below could have work
  // that the final close would drop.
  const endLeaving = useWindows.getState().beginLeaving();
  try {
    if (!(await windowsReadyToClose(did))) return false;
    useWindows.getState().closeAll();
    await settleWrites();
    // Save (or prompt about) any window that opened before the lock, before
    // anything is revoked.
    if (!(await windowsReadyToClose(did))) return false;
    useWindows.getState().closeAll();
    // Unsubscribe this device from push while the session can still reach
    // the syncer. Time-limited so an unresponsive host can't block sign-out.
    try {
      await within(forgetPush(did), 5_000);
    } catch {
      // Best effort. The push service drops it on the syncer's next attempt.
    }
    try {
      // Also time-limited so an unresponsive host can't hold the lock.
      await within(signOut(did), 10_000);
    } catch {
      // Revocation is best effort. The local session is cleared regardless.
    } finally {
      useWindows.getState().closeAll();
      forgetLocalSession(did);
      clearPushLeaving(did);
      forgetSyncerFilter(did);
      opts.onLocalCleared?.();
    }
    return true;
  } finally {
    endLeaving();
  }
}

/** localStorage key for this account's cached wallpaper. */
export const wallpaperKey = (did: string) => `os-wallpaper:${did}`;
