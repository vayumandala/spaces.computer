"use client";

/**
 * The Chat window: your conversations (computer.spaces.conversation
 * records in your home space) and a field to start a new one. Each chat
 * opens in its own window. Invites that arrive while you're signed in
 * show up here.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession, useAuthStore } from "@/stores/auth";
import { useResolvedHandles } from "@/lib/hooks/use-spaces";
import { tabCompletion, useDirectoryTypeahead } from "@/lib/hooks/use-directory";
import { addContact, matchesContact, useContacts, type Contact } from "@/lib/spaces/contacts";
import {
  authorityOf,
  endChat,
  forgetConversation,
  leaveChat,
  startChat,
  useConversations,
  type Conversation,
} from "@/lib/spaces/chat";
import {
  INVITE_REACH_CHOICES,
  ignoreAccount,
  isIgnored,
  isMuted,
  muteChat,
  setInviteReach,
  unignoreAccount,
  unmuteChat,
  usePreferences,
  type InviteReach,
} from "@/lib/spaces/preferences";
import { relativeTime, tidToDate } from "@/lib/spaces/tid";
import { homeSpaceUri } from "@/lib/spaces/home";
import { sessionAsksForSyncer, sessionCanManage, sessionCanWrite } from "@/lib/spaces/scopes";
import { resolveHandle } from "@/lib/identity/resolve";
import { useWindows, type OsWin } from "@/stores/windows";
import { useInvites, type Invite } from "@/stores/invites";
import { liveLabel, useLiveStatus } from "@/stores/live-status";
import { useUnread, useUnreadSignals } from "@/lib/hooks/use-unread";
import { useChatPeers } from "@/lib/hooks/use-chat-peers";
import { acceptInvite, ignoreInvite, settleCopies, settleWaitingRequests } from "@/lib/hooks/use-invites";
import { StuckInvite } from "./invites-window";
import { invitationKindOf, nameableUnasked } from "@/lib/spaces/invitations";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { breakAtDots } from "./registry";
import { ErrorLine, failure, type Failure } from "./error-line";
import { ChatIcon, CloseIcon, RefreshIcon, UsersIcon } from "./icons";
import { useCtxMenu, type CtxItem } from "./context-menu";

/**
 * Splits an invite handler message like "Couldn't read your chats:
 * <host message> (try 2 of 5)" into a short line and the full detail.
 */
function troubleLine(why: string): Failure {
  const m = /^(.+?): [\s\S]*?( \(try \d+ of \d+\))?$/.exec(why);
  return m ? { text: `${m[1]}.${m[2] ?? ""}`, detail: why } : { text: why };
}

/** Max names shown for a group chat before "and N more". */
const NAMED_IN_LIST = 4;
/** Max people listed in a chat's menu. The rest are counted. */
const PEOPLE_IN_MENU = 6;

const dateOf = (iso: string): Date | null => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

export function ChatsWindow({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  const canWrite = sessionCanWrite(session);
  const canManage = sessionCanManage(session);
  const close = useWindows((s) => s.close);
  const openChat = useWindows((s) => s.openChat);
  const openContacts = useWindows((s) => s.openContacts);
  const ui = useUi();

  const chats = useConversations();
  const { contacts, ready: contactsReady, refresh: refreshContacts } = useContacts();
  const { prefs, error: prefsLoadError, refresh: refreshPrefs } = usePreferences();
  // Hide invites your preferences block, even while they're being checked.
  // The handler drops them anyway. This hides them until it does.
  const isContact = (did: string) => contacts.some((c) => c.subject === did);
  const reachable = (from: string) =>
    prefs.inviteReach !== "nobody" &&
    !isIgnored(prefs, from) &&
    (prefs.inviteReach !== "contacts" || isContact(from));
  const allRequests = useInvites((s) => s.requests);
  const allChecking = useInvites((s) => s.pending);
  // Chat requests only. Calendars, lists and folders go to Invites.
  // Newest first, so a repeat moves to the top. One row per chat, since the
  // same invite can be stored under two keys.
  const requests = allRequests
    .filter((r) => reachable(r.from) && invitationKindOf(r.space) === "chat")
    .sort((a, b) => b.at - a.at)
    .filter((r, i, all) => all.findIndex((x) => x.space === r.space) === i);
  // Skip invites being rechecked if the chat is already a request, and show
  // one row per invite (the newest), as in Invites.
  const checking = allChecking
    .filter((r) => reachable(r.from) && invitationKindOf(r.space) === "chat" && !requests.some((x) => x.space === r.space))
    .sort((a, b) => b.at - a.at)
    .filter((r, i, all) => all.findIndex((x) => x.space === r.space) === i);
  const live = useLiveStatus();
  /** False for a sign-in with no stream to report on (read-only, or a host without spaces). */
  const liveAsked = sessionAsksForSyncer(session);
  const trouble = useInvites((s) => s.trouble);
  const stuck = useInvites((s) => s.stuck);
  const queryClient = useQueryClient();
  const [deciding, setDeciding] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<Failure | null>(null);
  const accept = async (invite: Invite) => {
    if (!session || !canWrite) return;
    setDeciding(invite.id);
    setRequestError(null);
    try {
      await acceptInvite(session.did, invite, queryClient);
      settleCopies(session.did, invite);
    } catch (e) {
      setRequestError(failure("Couldn't accept the request.", e));
    } finally {
      setDeciding(null);
    }
  };

  // ---- privacy: who can invite you, blocked accounts, muted chats ---------
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [prefSaving, setPrefSaving] = useState<"idle" | "saving" | "saved">("idle");
  const [prefError, setPrefError] = useState<Failure | null>(null);
  // Show "saved" briefly.
  useEffect(() => {
    if (prefSaving !== "saved") return;
    const t = setTimeout(() => setPrefSaving("idle"), 1_600);
    return () => clearTimeout(t);
  }, [prefSaving]);
  /** Writes one change to the preferences record. Returns whether it succeeded. */
  const changePrefs = async (
    run: (did: string) => Promise<unknown>,
    /** Error text if it fails. */
    failed: string,
    onError: (f: Failure) => void = setPrefError,
  ): Promise<boolean> => {
    if (!session || !canWrite) return false;
    setPrefSaving("saving");
    setPrefError(null);
    try {
      await run(session.did);
      refreshPrefs();
      setPrefSaving("saved");
      return true;
    } catch (e) {
      onError(failure(failed, e));
      setPrefSaving("idle");
      return false;
    }
  };
  /** The clicked choice, shown while it's saving. */
  const [pendingReach, setPendingReach] = useState<InviteReach | null>(null);
  const changeReach = async (reach: InviteReach) => {
    if (!session || !canWrite) return;
    setPendingReach(reach);
    const ok = await changePrefs((did) => setInviteReach(did, reach), "Couldn't change who can invite you.");
    setPendingReach(null);
    if (!ok) return;
    setRequestError(null);
    try {
      await settleWaitingRequests(session.did, reach, { ready: contactsReady, isContact }, queryClient);
    } catch (e) {
      setRequestError(failure("Couldn't update some pending requests.", e));
    }
  };
  /** Blocks the sender and ignores all their requests. */
  const blockRequest = async (r: Invite) => {
    if (!session || !canWrite) return;
    setDeciding(r.id);
    setRequestError(null);
    const ok = await changePrefs(
      (did) => ignoreAccount(did, r.from),
      `Couldn't block ${nameText(r.from)}.`,
      setRequestError,
    );
    // Skip if the account changed, since the requests on screen may belong to another account.
    if (ok && useAuthStore.getState().activeSessionDid === session.did) {
      for (const q of useInvites.getState().requests) {
        if (q.from === r.from) ignoreInvite(session.did, q);
      }
    }
    setDeciding(null);
  };
  const byCreated = useMemo(() => {
    // One row per chat, since two records can point to the same chat (one
    // under an older key). Keep the first, which the chat window uses.
    const seen = new Set<string>();
    const once: Conversation[] = [];
    for (const c of chats.conversations) {
      if (seen.has(c.space)) continue;
      seen.add(c.space);
      once.push(c);
    }
    return once.sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || a.rkey.localeCompare(b.rkey),
    );
  }, [chats.conversations]);
  const unread = useUnread(session?.did ?? null, byCreated);
  const peers = useChatPeers(session?.did ?? null, byCreated);
  const signals = useUnreadSignals((s) => s.latest);
  /**
   * A chat's last activity: the newest commit in any of its repos,
   * including live notices, or else its start time. Revs are TIDs, so the
   * highest is the latest.
   */
  const activity = useCallback(
    (c: Conversation): Date | null => {
      const revs = [peers[c.space]?.latest ?? null, signals[c.space] ?? null].filter(
        (r): r is string => !!r,
      );
      const rev = revs.sort().at(-1);
      return (rev && tidToDate(rev)) || dateOf(c.createdAt);
    },
    [peers, signals],
  );
  /** Most recently active first. */
  const conversations = useMemo(
    () =>
      [...byCreated].sort(
        (a, b) => (activity(b)?.getTime() ?? 0) - (activity(a)?.getTime() ?? 0),
      ),
    [byCreated, activity],
  );
  const bySubject = useMemo(
    () => new Map(contacts.map((c) => [c.subject, c] as const)),
    [contacts],
  );
  const handles = useResolvedHandles([
    ...conversations.map((c) => c.peer),
    ...conversations.flatMap((c) => peers[c.space]?.others ?? []),
    ...contacts.map((c) => c.subject),
    // Only resolve senders whose names don't require contacting their host (nameableUnasked).
    ...requests.map((r) => r.from).filter(nameableUnasked),
    ...checking.map((r) => r.from).filter(nameableUnasked),
    // Blocked did:web accounts stay as DIDs, since resolving them would contact their host.
    ...prefs.ignored.filter(nameableUnasked),
    ...prefs.mutedChats.map(authorityOf),
  ]);
  const handleOf = (did: string): string | null => {
    const h = handles.data?.[did];
    return h && h !== did ? h : null;
  };
  /** Display name as text: nickname, else @handle, else the DID. */
  const nameText = (did: string): string => {
    const nick = bySubject.get(did)?.nickname?.trim();
    if (nick) return nick;
    const h = handleOf(did);
    return h ? `@${h}` : did;
  };
  /** Same as nameText, with the handle wrapping at dots. */
  const nameOf = (did: string): React.ReactNode => {
    const nick = bySubject.get(did)?.nickname?.trim();
    return nick || breakAtDots(nameText(did));
  };
  /** Chat name in the list: everyone except you, with extras counted. */
  const chatName = (c: Conversation): React.ReactNode => {
    const others = peers[c.space]?.others ?? [c.peer];
    if (others.length < 2) return nameOf(c.peer);
    const named = others.length > NAMED_IN_LIST ? others.slice(0, NAMED_IN_LIST - 1) : others;
    const rest = others.length - named.length;
    return (
      <>
        {named.map((d, i) => (
          <span key={d}>
            {i > 0 && ", "}
            {nameOf(d)}
          </span>
        ))}
        {rest > 0 && ` and ${rest} more`}
      </>
    );
  };

  // ---- starting a chat ----------------------------------------------------
  const [who, setWho] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const directory = useDirectoryTypeahead(who, canWrite && !starting);
  const typed = who.trim().replace(/^@/, "");
  /** Handle picked from a directory row. It is resolved, not matched to a contact. */
  const [pickedHandle, setPickedHandle] = useState<string | null>(null);
  /** True if the typed text is the contact's full nickname or handle. These sort first. */
  const exact = (c: Contact): boolean => {
    const t = typed.toLowerCase();
    return c.nickname?.trim().toLowerCase() === t || handleOf(c.subject)?.toLowerCase() === t;
  };
  /**
   * Contact suggestions, matched on nickname or handle. Exact matches come
   * first (newest first within each group), so the cap never drops the one
   * Enter picks.
   */
  const fromContacts = typed.length >= 1
    ? contacts
        .filter((c) => matchesContact(c, typed, handleOf(c.subject) ?? undefined))
        .sort((a, b) => Number(exact(b)) - Number(exact(a)))
        .slice(0, 4)
    : [];
  const fromDirectory = (directory.data ?? [])
    .filter((a) => !fromContacts.some((c) => c.subject === a.did))
    .slice(0, 4);

  const start = async (did: string) => {
    if (!session || !canWrite) return;
    setStarting(true);
    setError(null);
    try {
      const space = await startChat(session.did, did);
      // The new conversation record is in home, which this list reads.
      // Refresh access too, since this write may have created home.
      const home = homeSpaceUri(session.did);
      void queryClient.invalidateQueries({
        predicate: (q) =>
          (q.queryKey[0] === "space-access" && q.queryKey[2] === home) ||
          (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
          q.queryKey[0] === "my-spaces",
      });
      setWho("");
      openChat(space, did);
    } catch (e) {
      setError(failure("Couldn't start the chat.", e));
    } finally {
      setStarting(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite || !typed || starting) return;
    if (typed.startsWith("did:")) return start(typed);
    // Enter picks a contact only by nickname, from all contacts. A typed handle
    // is resolved fresh below, since a cached handle may have moved to another
    // account. Skip contacts if a directory row was picked or the input starts
    // with @, since a nickname could match the handle.
    const byNickname = (c: Contact) => c.nickname?.trim().toLowerCase() === typed.toLowerCase();
    const asHandle = pickedHandle === typed || who.trim().startsWith("@");
    const contact = asHandle ? undefined : contacts.find(byNickname);
    if (contact) return start(contact.subject);
    // The directory can be stale if a handle moved, so resolve it again.
    if (!session || !canWrite) return;
    // Mark busy before the lookup so a second Enter doesn't start a second chat.
    setStarting(true);
    setError(null);
    const did = await resolveHandle(typed, undefined, true).catch(() => null);
    if (!did) {
      setStarting(false);
      setError({ text: `No account found for @${typed}.` });
      return;
    }
    await start(did);
  };

  // The start field also filters the list. Enter opens the matching chat or
  // starts a new one.
  const shown = conversations.filter((c) =>
    matchesContact(
      bySubject.get(c.peer) ?? { rkey: "", subject: c.peer, createdAt: "" },
      typed,
      handleOf(c.peer) ?? undefined,
    ),
  );

  // ---- row menu: open, end, leave, or remove from this list ---------------
  const ctx = useCtxMenu();
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [rowConfirm, setRowConfirm] = useState<{ rkey: string; action: "end" | "leave" } | null>(null);
  const runRow = async (
    c: Conversation,
    run: (did: string) => Promise<void>,
    /** Error text if it fails. */
    failed: string,
  ) => {
    if (!session || !canWrite) return;
    setRowBusy(c.rkey);
    setError(null);
    try {
      await run(session.did);
      chats.refresh();
      // Refresh access so an open window for this chat stops accepting
      // messages once the space is gone.
      void queryClient.invalidateQueries({
        predicate: (q) =>
          (q.queryKey[0] === "space-access" && q.queryKey[2] === c.space) ||
          (q.queryKey[0] === "chat-messages" && q.queryKey[1] === c.space),
      });
    } catch (e) {
      setError(failure(failed, e));
    } finally {
      setRowBusy(null);
      setRowConfirm(null);
    }
  };
  const saveContact = async (peer: string) => {
    if (!session || !canWrite) return;
    setError(null);
    try {
      await addContact(session.did, { subject: peer });
      refreshContacts();
      openContacts(peer);
    } catch (e) {
      setError(failure(`Couldn't add ${nameText(peer)} to Contacts.`, e));
    }
  };
  const rowMenu = (c: Conversation): CtxItem[] => {
    const owner = !!session && authorityOf(c.space) === session.did;
    const members = peers[c.space]?.others ?? [c.peer];
    const item = (d: string, named: boolean): CtxItem =>
      bySubject.has(d)
        ? { label: named ? `Show ${nameText(d)} in Contacts` : "Show in Contacts", onSelect: () => openContacts(d) }
        : { label: named ? `Add ${nameText(d)} to Contacts` : "Add to Contacts", disabled: !canWrite, onSelect: () => void saveContact(d) };
    const muted = isMuted(prefs, c.space);
    const unlisted = members.length - PEOPLE_IN_MENU;
    return [
      { label: "Open", onSelect: () => openChat(c.space, c.peer) },
      ...(members.length > 1
        ? [
            ...members.slice(0, PEOPLE_IN_MENU).map((d) => item(d, true)),
            ...(unlisted > 0 ? [{ label: `${unlisted} more`, disabled: true }] : []),
          ]
        : [item(c.peer, false)]),
      {
        label: muted ? "Unmute" : "Mute",
        disabled: !canWrite,
        sep: true,
        onSelect: () =>
          void changePrefs(
            (did) => (muted ? unmuteChat(did, c.space) : muteChat(did, c.space)),
            muted ? "Couldn't unmute the chat." : "Couldn't mute the chat.",
          ),
      },
      {
        label: owner
          ? `End chat for ${members.length > 1 ? "everyone" : "both of you"}`
          : "Leave and delete my messages",
        sep: true,
        danger: true,
        disabled: !canWrite || (owner && !canManage),
        onSelect: () => setRowConfirm({ rkey: c.rkey, action: owner ? "end" : "leave" }),
      },
      {
        label: "Remove from this list",
        disabled: !canWrite,
        onSelect: () =>
          void runRow(c, (did) => forgetConversation(did, c.space), "Couldn't remove the chat from the list."),
      },
    ];
  };

  const title = <span className="text-[12.5px] font-semibold text-ink">Chat</span>;

  return (
    <OsWindowFrame
      id={win.id}
      x={win.x}
      y={win.y}
      z={win.z}
      front={front}
      width={win.w}
      height={win.h}
      max={win.max}
      label="Chat"
      title={title}
      level="app"
      icon={<ChatIcon size={13} />}
      onClose={() => close(win.id)}
    >
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to see your chats.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : (
        <>
          {/* Start a chat */}
          <form onSubmit={submit} className="flex shrink-0 flex-col gap-1.5 border-b border-line px-3 py-2.5">
            <div className="flex items-center gap-2.5">
              <input
                value={who}
                onChange={(e) => {
                  setWho(e.target.value);
                  setPickedHandle(null);
                  setError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setError(null);
                    return;
                  }
                  const first = canWrite && tabCompletion(who, directory.current, fromDirectory);
                  if (e.key === "Tab" && !e.shiftKey && first) {
                    setWho(first.handle);
                    setPickedHandle(first.handle);
                    e.preventDefault();
                  }
                }}
                aria-label={canWrite ? "Find or start a chat" : "Find a chat"}
                placeholder={canWrite ? "find or start a chat by handle or nickname" : "find a chat by handle or nickname"}
                spellCheck={false}
                autoCapitalize="none"
                className="os-line-bare min-w-0 flex-1 py-1.5 text-[12.5px]"
              />
              {canWrite && (
                <button type="submit" className="os-btn" disabled={starting || typed.length === 0}>
                  {starting ? "starting" : "start"}
                </button>
              )}
            </div>
            {canWrite && (fromContacts.length > 0 || fromDirectory.length > 0) && (
              <div className="flex flex-col">
                {fromContacts.map((c) => (
                  <button
                    key={c.subject}
                    type="button"
                    className="flex items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-hover"
                    disabled={starting}
                    onClick={() => void start(c.subject)}
                  >
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                      <span className="min-w-0 text-[11.5px] text-ink [overflow-wrap:anywhere]">
                        {nameOf(c.subject)}
                      </span>
                      {c.nickname?.trim() && handleOf(c.subject) && (
                        <span className="identifier min-w-0 text-[10.5px] text-faint">
                          @{handleOf(c.subject)}
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 font-mono text-[9.5px] uppercase tracking-wider text-faint">
                      contact
                    </span>
                  </button>
                ))}
                {fromDirectory.map((a) => (
                  <button
                    key={a.did}
                    type="button"
                    className="flex items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-hover"
                    onClick={() => {
                      setWho(a.handle);
                      setPickedHandle(a.handle);
                    }}
                  >
                    {a.avatar ? (
                      <img src={a.avatar} alt="" className="size-4 shrink-0 rounded-full" />
                    ) : (
                      <span className="size-4 shrink-0 rounded-full bg-line" aria-hidden />
                    )}
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <span className="min-w-0 font-mono text-[11px] text-ink-2 [overflow-wrap:anywhere]">
                        {breakAtDots(`@${a.handle}`)}
                      </span>
                      {a.displayName && (
                        <span className="min-w-0 text-[11px] leading-snug text-faint [overflow-wrap:anywhere]">
                          {a.displayName}
                        </span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {error && <ErrorLine text={error.text} detail={error.detail} />}
          </form>

          {/* Privacy: who can invite you, blocked accounts, muted chats */}
          {privacyOpen ? (
            <section
              aria-label="Privacy"
              className="flex shrink-0 flex-col gap-3 border-b border-line px-3 py-2.5"
            >
              <div className="flex items-center gap-2">
                <span className="os-glabel min-w-0 flex-1">privacy</span>
                {prefSaving !== "idle" && (
                  <span className="font-mono text-[9.5px] text-faint">
                    {prefSaving === "saving" ? "saving" : "saved"}
                  </span>
                )}
                <button
                  type="button"
                  className="os-icon-btn !p-0.5"
                  title="Close"
                  aria-label="Close privacy"
                  onClick={() => setPrivacyOpen(false)}
                >
                  <CloseIcon size={11} />
                </button>
              </div>
              <fieldset className="flex flex-col gap-1.5">
                <legend className="mb-1.5 text-[12px] text-ink">Who can invite you</legend>
                {INVITE_REACH_CHOICES.map((choice) => (
                  <label key={choice.value} className="flex cursor-pointer items-start gap-2">
                    <input
                      type="radio"
                      name="invite-reach"
                      className="mt-0.5"
                      checked={(pendingReach ?? prefs.inviteReach) === choice.value}
                      disabled={!canWrite || prefSaving === "saving"}
                      onChange={() => void changeReach(choice.value)}
                      // If this option is checked only as a stand-in for a value
                      // another client wrote, clicking it still saves.
                      onClick={() => {
                        if (prefs.reachAsWritten !== undefined && choice.value === prefs.inviteReach) void changeReach(choice.value);
                      }}
                    />
                    <span className="flex min-w-0 flex-col">
                      <span className="font-mono text-[11px] text-ink">{choice.label}</span>
                      <span className="text-[11px] leading-snug text-mut">{choice.meaning}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              <div className="flex flex-col gap-1">
                <span className="font-mono text-[10px] uppercase tracking-wider text-mut">blocked</span>
                {prefs.ignored.length === 0 ? (
                  <p className="text-[12px] text-mut">Nobody is blocked.</p>
                ) : (
                  prefs.ignored.map((d) => (
                    <div key={d} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 text-[12px] text-ink [overflow-wrap:anywhere]">{nameOf(d)}</span>
                      <button
                        type="button"
                        className="os-btn-quiet !py-0.5"
                        disabled={!canWrite || prefSaving === "saving"}
                        onClick={() =>
                          void changePrefs((did) => unignoreAccount(did, d), `Couldn't unblock ${nameText(d)}.`)
                        }
                      >
                        unblock
                      </button>
                    </div>
                  ))
                )}
              </div>
              <div className="flex flex-col gap-1">
                <span className="font-mono text-[10px] uppercase tracking-wider text-mut">muted</span>
                {prefs.mutedChats.length === 0 ? (
                  <p className="text-[12px] text-mut">No chats are muted.</p>
                ) : (
                  prefs.mutedChats.map((space) => {
                    const c = conversations.find((x) => x.space === space);
                    return (
                      <div key={space} className="flex items-center gap-2">
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="text-[12px] text-ink [overflow-wrap:anywhere]">
                            {c ? chatName(c) : nameOf(authorityOf(space))}
                          </span>
                          {!c && <span className="font-mono text-[9.5px] text-faint">not in your list</span>}
                        </span>
                        <button
                          type="button"
                          className="os-btn-quiet !py-0.5"
                          disabled={!canWrite || prefSaving === "saving"}
                          onClick={() => void changePrefs((did) => unmuteChat(did, space), "Couldn't unmute the chat.")}
                        >
                          unmute
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
              {prefError && (
                <ErrorLine text={prefError.text} detail={prefError.detail} />
              )}
            </section>
          ) : (
            prefError && (
              <ErrorLine
                text={prefError.text}
                detail={prefError.detail}
                className="shrink-0 border-b border-line px-3 py-1.5"
              />
            )
          )}

          <div className="min-h-0 flex-1 overflow-y-auto">
            {checking.map((r) => {
              if (stuck[r.id]) {
                return (
                  <StuckInvite key={r.id} invite={r} name={nameOf(r.from)} />
                );
              }
              const held = trouble[r.id] ? troubleLine(trouble[r.id]) : null;
              return (
                <div key={r.id} className="flex flex-col gap-0.5 border-b border-line/60 px-3 py-2">
                  <span className="min-w-0 text-[12px] text-mut [overflow-wrap:anywhere]">
                    Checking an invite from {nameOf(r.from)}
                  </span>
                  {held && <ErrorLine text={held.text} detail={held.detail} />}
                </div>
              );
            })}
            {requests.length > 0 && (
              <>
                <div className="px-3 pb-1 pt-3">
                  <span className="os-glabel">requests</span>
                </div>
                {requests.map((r) => (
                  <div
                    key={r.id}
                    className="flex flex-col gap-2 border-b border-l-2 border-line/60 border-l-accent bg-accent-soft px-3 py-2.5"
                  >
                    {/* Name on its own line, since three buttons next to a
                        handle don't fit at this width. */}
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <span className="min-w-0 text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere]">
                        {nameOf(r.from)}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-mut">wants to chat</span>
                    </span>
                    <span className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="os-btn !py-1"
                        disabled={!canWrite || deciding === r.id}
                        onClick={() => void accept(r)}
                      >
                        accept
                      </button>
                      <button
                        type="button"
                        className="os-btn-quiet !py-1"
                        disabled={!canWrite || deciding === r.id}
                        onClick={() => {
                          if (!session || !canWrite) return;
                          setRequestError(null);
                          ignoreInvite(session.did, r);
                          settleCopies(session.did, r);
                        }}
                      >
                        ignore
                      </button>
                      <button
                        type="button"
                        className="os-btn-quiet !py-1"
                        disabled={!canWrite || deciding === r.id}
                        onClick={() => void blockRequest(r)}
                      >
                        ignore and block
                      </button>
                    </span>
                  </div>
                ))}
                {requestError && (
                  <ErrorLine
                    text={requestError.text}
                    detail={requestError.detail}
                    className="px-3 py-2"
                  />
                )}
                <div className="px-3 pb-1 pt-3">
                  <span className="os-glabel">chats</span>
                </div>
              </>
            )}
            {chats.isLoading &&
              [0, 1, 2].map((i) => (
                <div key={i} className="mx-3 my-3 h-3 animate-pulse rounded bg-panel" />
              ))}
            {!chats.isLoading && chats.error != null && (
              <ErrorLine
                {...failure("Couldn't load your chats.", chats.error)}
                onRetry={chats.refresh}
                className="px-3 py-2"
              />
            )}
            {prefsLoadError != null && (
              <ErrorLine
                {...failure("Couldn't load your preferences.", prefsLoadError)}
                onRetry={refreshPrefs}
                className="px-3 py-2"
              />
            )}
            {!chats.isLoading && chats.error == null && conversations.length === 0 && (
              <p className="px-3 py-3 text-[12px] leading-relaxed text-mut">No chats.</p>
            )}
            {conversations.length > 0 && shown.length === 0 && (
              <p className="px-3 py-2 text-[12px] leading-relaxed text-mut [overflow-wrap:anywhere]">
                No chat with &ldquo;{typed}&rdquo;.
              </p>
            )}
            {shown.map((c) => {
              const when = activity(c);
              const h = handleOf(c.peer);
              const nick = bySubject.get(c.peer)?.nickname?.trim();
              const others = peers[c.space]?.others ?? [c.peer];
              const group = others.length > 1;
              const muted = isMuted(prefs, c.space);
              if (rowConfirm?.rkey === c.rkey) {
                return (
                  <div
                    key={c.rkey}
                    className="flex items-center gap-2 border-b border-l-2 border-line/60 border-l-red bg-red-soft px-3 py-2.5"
                  >
                    <span className="min-w-0 flex-1 font-mono text-[10px] text-red">
                      {rowConfirm.action === "end"
                        ? `end this chat for ${(peers[c.space]?.others.length ?? 1) > 1 ? "everyone" : "both of you"}?`
                        : "delete my messages?"}
                    </span>
                    <button
                      type="button"
                      className="os-btn-danger !py-1"
                      disabled={!canWrite || (rowConfirm.action === "end" && !canManage) || rowBusy === c.rkey}
                      onClick={() =>
                        void runRow(
                          c,
                          (did) => (rowConfirm.action === "end" ? endChat(did, c.space) : leaveChat(did, c.space)),
                          rowConfirm.action === "end" ? "Couldn't end the chat." : "Couldn't delete your messages.",
                        )
                      }
                    >
                      yes
                    </button>
                    <button
                      type="button"
                      className="os-btn-quiet !py-1"
                      disabled={rowBusy === c.rkey}
                      onClick={() => setRowConfirm(null)}
                    >
                      no
                    </button>
                  </div>
                );
              }
              return (
                <button
                  key={c.rkey}
                  type="button"
                  onClick={() => openChat(c.space, c.peer)}
                  onContextMenu={(e) => ctx.open(e, rowMenu(c))}
                  className="flex w-full items-center gap-2.5 border-b border-l-2 border-line/60 border-l-transparent px-3 py-2.5 text-left hover:bg-hover"
                >
                  {group ? (
                    <UsersIcon size={14} className={`shrink-0 ${unread[c.space] ? "text-accent" : "text-blue"}`} />
                  ) : (
                    <ChatIcon size={14} className={`shrink-0 ${unread[c.space] ? "text-accent" : "text-blue"}`} />
                  )}
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span
                      className={`min-w-0 text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere] ${unread[c.space] ? "font-semibold" : ""}`}
                    >
                      {chatName(c)}
                    </span>
                    {group ? (
                      <span className="font-mono text-[10px] leading-snug text-mut">{others.length + 1} people</span>
                    ) : (
                      nick && (
                        <span className="min-w-0 font-mono text-[10px] leading-snug text-mut [overflow-wrap:anywhere]">
                          {breakAtDots(h ? `@${h}` : c.peer)}
                        </span>
                      )
                    )}
                  </span>
                  {muted ? (
                    <span className="shrink-0 font-mono text-[9.5px] text-faint">muted</span>
                  ) : (
                    unread[c.space] && (
                      <span className="size-2 shrink-0 rounded-full bg-accent" title="New messages" aria-label="New messages" />
                    )
                  )}
                  {when && (
                    <span className="shrink-0 font-mono text-[10px] text-faint">{relativeTime(when)}</span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex shrink-0 items-center gap-2 border-t border-line px-3.5 py-1.5 font-mono text-[10px] text-faint">
            <span>
              {conversations.length} {conversations.length === 1 ? "chat" : "chats"}
            </span>
            <span className="flex-1" />
            <button
              type="button"
              className={`cursor-pointer hover:text-ink ${privacyOpen ? "text-ink" : ""}`}
              aria-expanded={privacyOpen}
              onClick={() => setPrivacyOpen((v) => !v)}
            >
              privacy
            </button>
            <span>&middot;</span>
            <button
              type="button"
              className="os-icon-btn !p-0.5"
              title="Refresh"
              aria-label="Refresh chats"
              onClick={() => chats.refresh()}
            >
              <RefreshIcon size={11} />
            </button>
            <span
              className="flex items-center gap-1.5"
              /* Only show the detail on hover when open. Otherwise the line below shows it. */
              title={live.state === "open" ? (live.detail ?? undefined) : undefined}
            >
              <span
                className={`inline-block size-1.5 rounded-full ${
                  !liveAsked || live.state === "off"
                    ? "bg-line-strong"
                    : live.state === "open"
                      ? "bg-green"
                      : live.state === "denied"
                        ? "bg-red"
                        : "bg-amber"
                }`}
                aria-hidden
              />
              {liveLabel(live.state, liveAsked)}
            </span>
          </div>
          {liveAsked && live.detail && live.state !== "open" && (
            <ErrorLine
              text={
                live.state === "denied"
                  ? "Live updates denied. Sign out and sign in again."
                  : "Live connection failed."
              }
              detail={live.detail}
              className="shrink-0 border-t border-line/60 px-3.5 py-1"
            />
          )}
        </>
      )}
      {ctx.element}
    </OsWindowFrame>
  );
}
