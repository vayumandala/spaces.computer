"use client";

/**
 * Turns invites relayed by the syncer into conversations and requests.
 * Mounted once, on the desktop.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { listConversations, onConversationForgotten, rememberConversation, useConversations } from "@/lib/spaces/chat";
import {
  dropInvitation,
  invitationKindOf,
  holdersKnown,
  invitesOverCap,
  inviteToShed,
  registrableReady,
  opensOnItsOwn,
  saveInvitation,
  useInvitations,
} from "@/lib/spaces/invitations";
import { acceptShared, listMounts, useMounts } from "@/lib/spaces/shared";
import { listContacts } from "@/lib/spaces/contacts";
import { interpretMintFailure } from "@/lib/spaces/client";
import { getSpaceCredential } from "@/lib/spaces/credential";
import { Refusal, XrpcError } from "@/lib/spaces/errors";
import { homeSpaceUri } from "@/lib/spaces/home";
import { ackInvite } from "@/lib/spaces/live";
import { isIgnored, mayReach, readPreferences, usePreferences, type InviteReach, type Preferences } from "@/lib/spaces/preferences";
import { parseAtIdentifier } from "@/lib/spaces/uri";
import { useAuthStore } from "@/stores/auth";
import { useInvites, type Invite } from "@/stores/invites";
import { useWindows } from "@/stores/windows";

const RETRY_MS = [5_000, 30_000, 120_000];
const MAX_TRIES = 5;
/**
 * Concurrent invite checks. A returning inbox gets its whole backlog at
 * once, and each check reads the home space and mints a credential, so
 * running them all together would flood the inbox's host.
 */
const MAX_CHECKING = 6;
/** Retries within this window share one preferences read. */
const PREFS_SHARED_MS = 2_000;

/** Prefix for invites saved in the home space (as opposed to held by the syncer). */
const SAVED = "saved:";
export const isSavedInvite = (invite: Invite) => invite.id.startsWith(SAVED);

/**
 * Saved invites accepted or ignored here, by account and id, with their
 * received time. Kept until the home space no longer lists them, since the
 * delete takes a moment to land. The key comes from the space, so a new
 * invite for the same space (saved on another device, say) reuses it. A
 * later received time marks it as new, and it is shown.
 */
const settledSaved = new Map<string, number>();
const settledKey = (did: string, id: string) => `${did} ${id}`;

/** How many times to refetch the home space after failing to delete an over-cap invite. */
const OVER_CAP_RETRIES = 3;

/**
 * Removes a saved invite to make room for a new one and waits for the
 * delete. If the delete fails, it restores the invite (if the account is
 * still signed in) and throws.
 */
async function shedSaved(did: string, invite: Invite): Promise<void> {
  const key = settledKey(did, invite.id);
  settledSaved.set(key, invite.at);
  useInvites.getState().resolve(invite.id);
  try {
    await dropInvitation(did, invite.space, invite.at);
  } catch (e) {
    settledSaved.delete(key);
    // Only restore for the active account. Otherwise it reloads from its home space later.
    if (useAuthStore.getState().activeSessionDid === did) useInvites.getState().request(invite);
    throw e;
  }
}

/**
 * Serializes writes to saved invites. A save is checked against the cap
 * only after earlier deletes finish, so the count is always accurate.
 */
let savedTurn: Promise<unknown> = Promise.resolve();
function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const next = savedTurn.then(run, run);
  savedTurn = next.catch(() => {});
  return next;
}

/**
 * Deletes a saved invite's record and hides it from Invites meanwhile. If
 * the delete fails, the invite is restored (if the account is still signed
 * in), since the record still exists on every device and counts against
 * the cap. The next home space read retries. Resolves to whether the
 * record was deleted.
 */
function letSavedGo(did: string, invite: Invite): Promise<boolean> {
  const key = settledKey(did, invite.id);
  settledSaved.set(key, invite.at);
  return inTurn(async () => {
    try {
      await dropInvitation(did, invite.space, invite.at);
      return true;
    } catch {
      settledSaved.delete(key);
      if (useAuthStore.getState().activeSessionDid === did) useInvites.getState().request(invite);
      return false;
    }
  });
}


/**
 * Verifies an invite by minting a credential from the space's host. If the
 * host refuses (the space is gone or not shared with us), the invite is
 * dropped (if the account is still signed in) and this throws. If the host
 * doesn't respond, the invite stays. The host's error text is controlled
 * by the sender, so it is only logged, not shown.
 */
export async function checkInvite(did: string, invite: Invite, stillCurrent: () => boolean): Promise<void> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  try {
    // Mint a fresh credential. A cached one may predate a removal.
    await getSpaceCredential(did, f, invite.space, { maxAgeMs: 0 });
  } catch (e) {
    if (e instanceof XrpcError && e.error === "SessionExpired") throw e;
    console.warn("invite check failed:", e);
    if (interpretMintFailure(e) === "unknown") throw new Refusal("The space host didn't respond.");
    if (stillCurrent()) {
      ignoreInvite(did, invite);
      settleCopies(did, invite);
    }
    throw new Refusal("This invite is no longer valid.");
  }
}

/**
 * Accepts an invite. Checks with the host first (checkInvite) and writes
 * nothing if it refuses. For a chat, adds it to home, acks the syncer and
 * opens the window. For a shared calendar or list, adds it to home so it
 * shows in its app. A saved invite's record is deleted once the space is
 * added.
 */
export async function acceptInvite(
  did: string,
  invite: Invite,
  queryClient: ReturnType<typeof useQueryClient>,
  /** Whether `did` is still the signed-in account. Checked after each await. */
  stillCurrent: () => boolean = () => useAuthStore.getState().activeSessionDid === did,
  /**
   * `ack`: whether to ack the syncer here (the invite handler acks itself,
   * within its concurrency limit). `listed: false` means the chat is known
   * not to be listed yet (the handler just read the list), so the write
   * skips a second read.
   */
  opts: { ack?: boolean; listed?: boolean } = {},
): Promise<void> {
  const kind = invitationKindOf(invite.space);
  if (!kind) throw new Error("This kind of space isn't supported.");
  // Check again even if the invite handler just did. A credential mint
  // already in flight is shared.
  await checkInvite(did, invite, stillCurrent);
  if (kind === "chat") {
    await rememberConversation(did, invite.space, invite.from, {
      check: opts.listed !== false,
    });
  } else {
    await acceptShared(did, invite.space);
  }
  // Queue the record delete with other saved-invite writes. The space is
  // already listed, so don't wait for it.
  if (isSavedInvite(invite)) void letSavedGo(did, invite);
  // The bookmark was written to the right home. The rest (caches, ack,
  // window) only applies if the account is still signed in.
  if (!stillCurrent()) return;
  // Invalidate access too. This write may have created the home space, and
  // the contents query stays disabled until access sees it.
  const home = homeSpaceUri(did);
  void queryClient.invalidateQueries({
    predicate: (q) =>
      (q.queryKey[0] === "space-access" && q.queryKey[2] === home) ||
      (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
      q.queryKey[0] === "my-spaces",
  });
  if (opts.ack !== false && !isSavedInvite(invite)) void ackInvite(did, invite.id).catch(() => {});
  useInvites.getState().resolve(invite.id);
  if (kind === "chat") useWindows.getState().openChat(invite.space, invite.from);
}

/**
 * Applies a new reach setting to waiting requests. When narrowed, requests
 * that no longer qualify are dropped (under "contacts", ones from people
 * added as contacts since stay). When set to "open", each request opens as
 * a chat unless its sender is now blocked (checked with a fresh read).
 * Called by both the Chat window and Settings.
 */
export async function settleWaitingRequests(
  did: string,
  reach: InviteReach,
  contacts: { ready: boolean; isContact: (did: string) => boolean },
  queryClient: QueryClient,
): Promise<void> {
  // Snapshot the requests now so an account switch mid-run can't mix
  // accounts.
  if (useAuthStore.getState().activeSessionDid !== did) return;
  const requests = [...useInvites.getState().requests];
  if (reach === "nobody") {
    for (const r of requests) ignoreInvite(did, r);
    return;
  }
  if (reach === "contacts") {
    // Dropping is permanent, so don't drop anything until contacts have loaded.
    if (!contacts.ready) throw new Error("Contacts haven't loaded yet.");
    for (const r of requests) {
      if (!contacts.isContact(r.from)) ignoreInvite(did, r);
    }
    return;
  }
  if (reach !== "open") return;
  // Open nothing without a fresh block list. If this read fails, the
  // requests stay for a manual accept or the next try.
  const now = await readPreferences(did);
  // Open each separately so one failure doesn't block the others.
  const failed: string[] = [];
  if (useAuthStore.getState().activeSessionDid !== did) return;
  for (const r of requests) {
    if (isIgnored(now, r.from)) {
      ignoreInvite(did, r);
      continue;
    }
    // "open" only opens chats. Calendars, lists and folders wait, even from contacts.
    const kind = invitationKindOf(r.space);
    if (!kind || !opensOnItsOwn(kind, reach, contacts.ready && contacts.isContact(r.from))) continue;
    try {
      await acceptInvite(did, r, queryClient);
    } catch (e) {
      failed.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (failed.length > 0) {
    throw new Error(
      failed.length === 1
        ? `Couldn't open a request: ${failed[0]}`
        : `Couldn't open ${failed.length} requests. ${failed[0]}`,
    );
  }
}

/** Declines an invite. The syncer drops it and nothing is written. */
export function ignoreInvite(did: string, invite: Invite): void {
  if (isSavedInvite(invite)) {
    void letSavedGo(did, invite);
  } else {
    void ackInvite(did, invite.id).catch(() => {});
  }
  useInvites.getState().resolve(invite.id);
}

/**
 * Dismisses an invite that couldn't be checked, without checking it. The
 * syncer drops it and it is not retried.
 */
export function dismissUncheckedInvite(did: string, invite: Invite): void {
  // Also mark it dismissed locally, so if the ack fails and the syncer
  // resends it, it isn't treated as new.
  useInvites.getState().dismiss(invite.id);
  void (async () => {
    for (let i = 0; i < 3; i++) {
      try {
        await ackInvite(did, invite.id);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 2_000 * (i + 1)));
      }
    }
  })();
}

/**
 * Drops other invites for the same space (saved twice, or also held by the
 * syncer), since one space is one invite. Only runs for the active account.
 */
export function settleCopies(did: string, invite: Invite): void {
  if (useAuthStore.getState().activeSessionDid !== did) return;
  for (const q of useInvites.getState().requests) {
    if (q.space === invite.space && q.id !== invite.id) ignoreInvite(did, q);
  }
}

/**
 * Spaces already in your lists (chats and shared spaces). An invite for
 * one of these only means there is new activity.
 */
export async function listedSpaces(did: string): Promise<Set<string>> {
  const [chats, mounts] = await Promise.all([listConversations(did), listMounts(did)]);
  return new Set([...chats.map((c) => c.space), ...mounts.map((m) => m.space)]);
}

export function useInviteHandler(did: string | null): void {
  const pending = useInvites((s) => s.pending);
  const stuck = useInvites((s) => s.stuck);
  const queryClient = useQueryClient();
  /** Invites being checked or waiting to be retried, by id. */
  const inFlight = useRef(new Set<string>());
  const attempts = useRef(new Map<string, number>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  /** Current signed-in DID, for async work that outlives a render. */
  const didRef = useRef(did);
  useLayoutEffect(() => {
    didRef.current = did;
  }, [did]);
  /** Most recent preferences read, shared across a burst of work. */
  const prefsRead = useRef<{ did: string; at: number; value: Promise<Preferences> } | null>(null);
  /** Most recent chat list read, shared the same way. */
  const listRead = useRef<{ did: string; at: number; value: Promise<Set<string>> } | null>(null);
  /** Contacts, read once per batch. */
  const contactsRead = useRef<{ did: string; value: Promise<Set<string>> } | null>(null);
  /** Queued invites, and the number being checked now. */
  const waiting = useRef<Invite[]>([]);
  /** Chats being removed right now, so their listed state is uncertain. */
  const forgetting = useRef(new Set<string>());
  const checking = useRef(0);

  // On account change, sign-out or unmount, discard in-flight work for the old session.
  useEffect(() => {
    const scheduled = timers.current;
    const busy = inFlight.current;
    const tried = attempts.current;
    const prefs = prefsRead;
    const list = listRead;
    const contacts = contactsRead;
    const queue = waiting;
    const count = checking;
    return () => {
      for (const t of scheduled.values()) clearTimeout(t);
      scheduled.clear();
      busy.clear();
      tried.clear();
      prefs.current = null;
      list.current = null;
      contacts.current = null;
      queue.current = [];
      count.current = 0;
      // Invites and requests belong to the previous account.
      useInvites.getState().clear();
    };
  }, [did]);

  // Track chats being removed until the delete lands. An invite for one
  // meanwhile is retried instead of treated as a nudge (the record still
  // exists) or a new chat (the write would be deleted). Once removed, it
  // leaves the shared list set too, so a new invite opens a new chat.
  useEffect(() => {
    if (!did) return;
    const pending = forgetting.current;
    const stop = onConversationForgotten((who, space, done) => {
      if (who !== did) return;
      pending.add(space);
      void done.finally(() => {
        pending.delete(space);
        const read = listRead.current;
        if (read?.did === did) void read.value.then((set) => set.delete(space)).catch(() => {});
      });
    });
    return () => {
      stop();
      pending.clear();
    };
  }, [did]);

  // Saved invites follow the home space, which the live stream refetches on
  // every write, so changes from other tabs and devices show up here. Saved
  // invites whose space is already listed (accepted, record not yet
  // deleted) or whose sender is now blocked are deleted.
  const {
    invitations,
    isLoading: invitationsLoading,
    complete: invitationsComplete,
    refresh: refreshInvitations,
  } = useInvitations();
  const { conversations, isLoading: conversationsLoading } = useConversations();
  const { mounts, isLoading: mountsLoading } = useMounts();
  const { prefs, isLoading: prefsLoading } = usePreferences();
  /** Ids of saved invites seen in the home space. Only these can be detected as removed. */
  const seenSaved = useRef(new Set<string>());
  /**
   * Whether saved invites have loaded for this account. Until then the cap
   * can't be applied (the count would be too low), so new requests wait.
   */
  const savedLoaded = useRef(false);
  /** Failed over-cap delete attempts by id, to limit refetches. */
  const overCapTries = useRef(new Map<string, number>());
  /** Bumped when the Public Suffix List loads, to re-run a cap check that waited for it. */
  const [holdersLoaded, setHoldersLoaded] = useState(0);
  useEffect(() => {
    seenSaved.current = new Set();
    savedLoaded.current = false;
    overCapTries.current = new Map();
  }, [did]);
  useEffect(() => {
    if (!did || invitationsLoading || conversationsLoading || mountsLoading || prefsLoading) return;
    // An incomplete read could make invites look deleted, so skip it and
    // hold off on the cap until a complete read.
    if (!invitationsComplete) {
      savedLoaded.current = false;
      return;
    }
    const store = useInvites.getState();
    const present = new Set(invitations.map((i) => `${SAVED}${i.rkey}`));
    for (const r of store.requests) {
      if (isSavedInvite(r) && seenSaved.current.has(r.id) && !present.has(r.id)) store.resolve(r.id);
    }
    // Settled here and gone from home, so stop tracking it.
    for (const k of [...settledSaved.keys()]) {
      const [who, id] = k.split(" ");
      if (who === did && !present.has(id)) settledSaved.delete(k);
    }
    const listed = new Set([...conversations.map((c) => c.space), ...mounts.map((m) => m.space)]);
    savedLoaded.current = true;
    const kept: Invite[] = [];
    for (const i of invitations) {
      const id = `${SAVED}${i.rkey}`;
      seenSaved.current.add(id);
      const at = Date.parse(i.receivedAt);
      const settledAt = settledSaved.get(settledKey(did, id));
      if (settledAt !== undefined) {
        // Settled here and still being deleted. A later received time under
        // the same key means a new invite.
        if (!Number.isFinite(at) || at <= settledAt) continue;
        settledSaved.delete(settledKey(did, id));
      }
      const saved = { id, from: i.from, space: i.space, at: Number.isFinite(at) ? at : Date.now() };
      if (listed.has(i.space) || isIgnored(prefs, i.from)) {
        store.resolve(id);
        void letSavedGo(did, saved);
        continue;
      }
      kept.push(saved);
    }
    // Another tab or device may have saved one at the same time, going past
    // the cap. Drop the extras, chosen deterministically so every device
    // drops the same ones. did:web senders are counted by domain, as the
    // syncer does, once the Public Suffix List has loaded.
    const known = holdersKnown(kept);
    if (!known) void registrableReady().then(() => setHoldersLoaded((n) => n + 1));
    const over = new Set(known ? invitesOverCap(kept).map((i) => i.id) : []);
    for (const saved of kept) {
      if (over.has(saved.id)) {
        store.resolve(saved.id);
        void letSavedGo(did, saved).then((gone) => {
          if (gone || didRef.current !== did) return;
          // Still saved and over the cap. Schedule a few refetches, since
          // nothing else may refetch the home space soon.
          const tries = (overCapTries.current.get(saved.id) ?? 0) + 1;
          overCapTries.current.set(saved.id, tries);
          if (tries <= OVER_CAP_RETRIES) {
            setTimeout(() => {
              if (didRef.current === did) refreshInvitations();
            }, 5_000 * tries);
          }
        });
      } else if (store.requests.find((r) => r.id === saved.id)?.at !== saved.at) {
        // New, or saved again (maybe from another device). Its time counts for the cap.
        store.request(saved);
      }
    }
  }, [
    did,
    invitations,
    invitationsLoading,
    invitationsComplete,
    conversations,
    conversationsLoading,
    mounts,
    mountsLoading,
    prefs,
    prefsLoading,
    refreshInvitations,
    holdersLoaded,
  ]);

  useEffect(() => {
    if (!did) return;

    /**
     * Reads preferences once per batch, shared by retries within
     * PREFS_SHARED_MS. Kept short so a block or reach change applies to the
     * next invite.
     */
    const readPrefs = (): Promise<Preferences> => {
      const now = Date.now();
      const last = prefsRead.current;
      if (last && last.did === did && now - last.at < PREFS_SHARED_MS) return last.value;
      const value = readPreferences(did);
      // Each handle() call handles failures itself. This only prevents an
      // unhandled rejection when nothing awaits the read.
      value.catch(() => {});
      prefsRead.current = { did, at: now, value };
      return value;
    };

    /**
     * Spaces already in the list, read once per batch so a backlog of
     * invites doesn't read the home space once each. Kept until the last
     * check in the batch ends, with chats accepted meanwhile added to it.
     */
    const readListed = (): Promise<Set<string>> => {
      const now = Date.now();
      const last = listRead.current;
      const draining = checking.current > 0 || waiting.current.length > 0;
      if (last && last.did === did && (draining || now - last.at < PREFS_SHARED_MS)) return last.value;
      const value = listedSpaces(did);
      // Don't cache a failed read, so the next invite or retry tries again.
      value.catch(() => {
        if (listRead.current?.value === value) listRead.current = null;
      });
      listRead.current = { did, at: now, value };
      return value;
    };

    /**
     * Contacts, read once per batch like the chat list, so a backlog doesn't
     * read the home space once per invite. Each batch reads fresh.
     */
    const readContacts = (): Promise<Set<string>> => {
      const last = contactsRead.current;
      if (last && last.did === did) return last.value;
      const value = listContacts(did).then((all) => new Set(all.map((c) => c.subject)));
      value.catch(() => {
        if (contactsRead.current?.value === value) contactsRead.current = null;
      });
      contactsRead.current = { did, value };
      return value;
    };

    /**
     * Queues an invite and starts checks up to MAX_CHECKING. Each finished
     * check starts the next. Retries also go through here, so a batch that
     * failed together doesn't retry all at once. Preferences are read when
     * each check starts, so a long-queued invite uses the current reach.
     */
    const enqueue = (invite: Invite) => {
      waiting.current.push(invite);
      pump();
    };
    const pump = () => {
      while (checking.current < MAX_CHECKING && waiting.current.length > 0) {
        const next = waiting.current.shift()!;
        checking.current += 1;
        void handle(next, readPrefs()).finally(() => {
          if (didRef.current !== did) return;
          checking.current -= 1;
          // Batch done. Clear the cached reads so the next batch sees
          // chats removed meanwhile.
          if (checking.current === 0 && waiting.current.length === 0) {
            listRead.current = null;
            contactsRead.current = null;
          }
          pump();
        });
      }
    };

    /**
     * Removes an invite from the store and, if `ack`, acks it before
     * releasing the check slot. Acking outside the slot would let a backlog
     * send thousands of acks to the syncer at once.
     */
    const settle = async (invite: Invite, ack: boolean) => {
      inFlight.current.delete(invite.id);
      attempts.current.delete(invite.id);
      useInvites.getState().remove(invite.id);
      if (ack) await ackInvite(did, invite.id).catch(() => {});
    };

    const retry = (invite: Invite, why: string) => {
      const n = (attempts.current.get(invite.id) ?? 0) + 1;
      attempts.current.set(invite.id, n);
      if (n >= MAX_TRIES) {
        // Leave it unacked so the syncer keeps it for a later session. It
        // stays in view with the error until retried by hand or on reconnect.
        inFlight.current.delete(invite.id);
        attempts.current.delete(invite.id);
        useInvites.getState().note(invite.id, why);
        useInvites.getState().stick(invite.id);
        return;
      }
      useInvites.getState().note(invite.id, `${why} (try ${n} of ${MAX_TRIES})`);
      const delay = RETRY_MS[Math.min(n - 1, RETRY_MS.length - 1)];
      timers.current.set(
        invite.id,
        setTimeout(() => {
          timers.current.delete(invite.id);
          if (didRef.current !== did) return;
          if (!useInvites.getState().pending.some((p) => p.id === invite.id)) {
            inFlight.current.delete(invite.id);
            return;
          }
          enqueue(invite);
        }, delay),
      );
    };

    const handle = async (invite: Invite, prefsPromise: Promise<Preferences>) => {
      // Only accept supported space kinds (a chat, or any non-home space),
      // and only from the space's owner.
      const parsed = parseAtIdentifier(invite.space);
      if (
        parsed.kind !== "space" ||
        !invitationKindOf(parsed.uri) ||
        parsed.authority.raw !== invite.from
      ) {
        await settle(invite, true);
        return;
      }
      const space = parsed.uri;
      // Dismissing removes it from pending, which stops the check.
      const dismissedMeanwhile = () => !useInvites.getState().pending.some((p) => p.id === invite.id);

      // The chat is being removed. Retry once that finishes.
      if (forgetting.current.has(space)) {
        retry(invite, "Chat is being removed. Retrying shortly.");
        return;
      }

      // Already listed: refetch for new messages. This runs before the
      // preferences check because blocks and reach only stop new chats, and
      // this nudge may be the only notice of a write the stream missed. If
      // the list can't be read, retry instead of falling through and
      // opening a window.
      try {
        if ((await readListed()).has(space)) {
          if (didRef.current !== did) return;
          void queryClient.invalidateQueries({
            predicate: (q) =>
              (q.queryKey[0] === "space-access" && q.queryKey[2] === space) ||
              (q.queryKey[0] === "space-contents" && q.queryKey[1] === space) ||
              (q.queryKey[0] === "chat-peers" && q.queryKey[2] === space) ||
              (q.queryKey[0] === "chat-messages" && q.queryKey[1] === space),
          });
          await settle(invite, true);
          return;
        }
      } catch (e) {
        if (didRef.current !== did) return;
        retry(invite, `Couldn't read your chats: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      if (didRef.current !== did) return;

      // Check preferences before contacting the sender's host. Retry if the
      // read fails, so an invite from a blocked account can't slip through
      // on a bad connection.
      let prefs: Preferences;
      try {
        prefs = await prefsPromise;
      } catch (e) {
        if (didRef.current !== did) return;
        retry(invite, `Couldn't read your chat preferences: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      if (didRef.current !== did) return;
      if (prefs.inviteReach === "nobody" || isIgnored(prefs, invite.from)) {
        await settle(invite, true);
        return;
      }


      // Whether the sender is a contact decides if they can reach you and if
      // a chat opens automatically. After a failed contacts read, the invite
      // is retried only if it would otherwise be dropped.
      const kind = invitationKindOf(space);
      let known: boolean | null = null;
      let contactsTrouble = "";
      if (kind === "chat" ? prefs.inviteReach !== "open" : prefs.inviteReach === "contacts") {
        try {
          known = (await readContacts()).has(invite.from);
        } catch (e) {
          contactsTrouble = e instanceof Error ? e.message : String(e);
        }
      }
      if (didRef.current !== did) return;
      if (prefs.inviteReach === "contacts") {
        if (known === null) {
          retry(invite, `Couldn't read your contacts: ${contactsTrouble}`);
          return;
        }
        if (!known) {
          await settle(invite, true);
          return;
        }
      }

      // A contact's chat opens right away, as does every chat with reach
      // "open". Anything else waits as an unchecked request, and the
      // sender's host is contacted only once it is accepted.
      const opens = kind !== null && opensOnItsOwn(kind, prefs.inviteReach, known === true);
      if (opens) {
        // Verify the invite by minting a credential from the host.
        try {
          const f = await getSessionFetch(did);
          if (!f) throw new Error("no session");
          await getSpaceCredential(did, f, space);
        } catch (e) {
          if (didRef.current !== did) return;
          // Gone or not shared with us: settle it. Otherwise retry.
          if (interpretMintFailure(e) !== "unknown") await settle(invite, true);
          else {
            // The host's error text is controlled by the sender, so only log it.
            console.warn("invite check failed:", e);
            retry(invite, "The space host didn't respond.");
          }
          return;
        }
        // The account may have changed during the request. Don't let the
        // invite land in another account's list or home space.
        if (didRef.current !== did) return;
      }
      // Dismissed or blocked meanwhile, so stop.
      if (dismissedMeanwhile()) return;

      if (!opens) {
        // Save it before acking the syncer, or a request kept only in this
        // tab would be lost with it. When full, the oldest invite from the
        // sender with the most is dropped first.
        if (!savedLoaded.current) {
          retry(invite, "Waiting for invites to load.");
          return;
        }
        let rkey: string | null;
        try {
          // Serialize with other saved-invite writes so the cap check and the
          // save happen together. Otherwise two invites could both take the
          // last free slot.
          rkey = await inTurn(async () => {
            // Shedding counts did:web senders by domain, so wait for the Public Suffix List.
            if (!holdersKnown(useInvites.getState().requests.filter(isSavedInvite))) await registrableReady();
            if (didRef.current !== did || dismissedMeanwhile()) return null;
            // A repeat for an already saved space rewrites that record under
            // its existing key (which another client may have chosen), so it
            // takes no extra room.
            const savedNow = useInvites.getState().requests.filter(isSavedInvite);
            const existing = savedNow.find((r) => r.space === space);
            const shed = existing ? null : inviteToShed(savedNow);
            // Make room before writing, and only once the old record is
            // deleted. If the delete fails, retry later instead of going
            // past the cap.
            if (shed) await shedSaved(did, shed);
            if (didRef.current !== did || dismissedMeanwhile()) {
              // Dismissed while making room, so restore the shed invite.
              if (shed) {
                await saveInvitation(
                  did,
                  { space: shed.space, from: shed.from, receivedAt: new Date(shed.at).toISOString() },
                  shed.id.slice(SAVED.length),
                ).catch(() => {});
                settledSaved.delete(settledKey(did, shed.id));
                if (didRef.current === did) useInvites.getState().request(shed);
              }
              return null;
            }
            const key = await saveInvitation(
              did,
              { space, from: invite.from, receivedAt: new Date(invite.at).toISOString() },
              existing ? existing.id.slice(SAVED.length) : undefined,
            );
            if (didRef.current !== did) return null;
            // Show it as a request before acking the syncer and before the
            // next save is counted. The ack can take seconds, and the account
            // may change in the meantime.
            useInvites.getState().remove(invite.id);
            useInvites.getState().request({ ...invite, id: `${SAVED}${key}`, space });
            return key;
          });
        } catch (e) {
          if (didRef.current === did) {
            retry(invite, `Couldn't save the invite: ${e instanceof Error ? e.message : String(e)}`);
          }
          return;
        }
        if (rkey === null) return;
        await settle(invite, true);
        return;
      }

      try {
        await acceptInvite(did, { ...invite, space }, queryClient, () => didRef.current === did, {
          ack: false,
          listed: false,
        });
        // Add the chat to the cached list so the next repeat of this invite
        // is a nudge, without rereading home. Only for this account's set.
        const read = listRead.current;
        const listed = read?.did === did ? await read.value.catch(() => null) : null;
        listed?.add(space);
      } catch (e) {
        // The home space write failed, so keep the invite.
        if (didRef.current === did) {
          retry(invite, `Couldn't save the chat: ${e instanceof Error ? e.message : String(e)}`);
        }
        return;
      }
      if (didRef.current !== did) return;
      await settle(invite, true);
    };

    // Queue everything new. Read the store directly, not from the render,
    // since on an account switch the cleanup above just emptied it and the
    // render's copy is the old account's. Stuck invites wait for a manual
    // retry or a reconnect.
    const { pending: now, stuck: held } = useInvites.getState();
    const fresh = now.filter((invite) => !inFlight.current.has(invite.id) && !held[invite.id]);
    if (fresh.length === 0) return;
    for (const invite of fresh) {
      inFlight.current.add(invite.id);
      enqueue(invite);
    }
  }, [did, pending, stuck, queryClient]);
}
