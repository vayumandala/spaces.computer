"use client";

/**
 * A chat window for one conversation, which is one space. Everyone's
 * message records are read through the space and shown in one thread. Mine
 * are written to my repo. A sent message shows right away and is replaced
 * by the real record on the next read.
 */

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession, useAuthStore } from "@/stores/auth";
import { resolveRecordAuthor } from "@/lib/spaces/record-link";
import {
  useResolvedHandles,
  useSpaceAccess,
  type SpaceRecord,
} from "@/lib/hooks/use-spaces";
import { useChatMessages } from "@/lib/hooks/use-chat-messages";
import { useChatMembers, usePublishOwnMembers, usePublishedMembers } from "@/lib/hooks/use-chat-members";
import { useSpaceConfig } from "@/lib/hooks/use-home-privacy";
import {
  attachmentsOf,
  authorityOf,
  chatWrite,
  deleteMessage,
  editMessage,
  endChat,
  exportConversation,
  firstDrawn,
  forgetConversation,
  leaveChat,
  markRead,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  messageUri,
  parseMessageUri,
  findSentMessage,
  mayHaveLanded,
  sendMessage,
  uploadAttachment,
  useConversations,
  type Attachment,
  tooLongError,
  sentAt,
} from "@/lib/spaces/chat";
import {
  Going,
  draftKey,
  dropDraft,
  newSendId,
  onDraftRestore,
  readDraftBox,
  restoreAbandoned,
  restoredText,
  sendFailed,
  sendLanded,
  sendStarted,
  writeDraftBox,
} from "@/lib/spaces/chat-draft";
import { addContact, useContacts } from "@/lib/spaces/contacts";
import { audienceLabel } from "@/lib/spaces/config";
import { detectFacets, type Facet } from "@/lib/spaces/facets";
import { filesFromDrop, formatBytes } from "@/lib/spaces/files";
import { homeSpaceUri } from "@/lib/spaces/home";
import { isHidden, unhideMessage, usePreferences } from "@/lib/spaces/preferences";
import { canUploadBlobs, sessionCanCallSyncer, sessionCanManage, sessionCanWrite, SYNCER_LXM_INVITE } from "@/lib/spaces/scopes";
import { plausibleRev, recordDate, relativeTime } from "@/lib/spaces/tid";
import { sendInvite } from "@/lib/spaces/live";
import { emojiOnly, emoticonsToEmoji, expandShortcodes, shortcodeSuggestions } from "@/lib/emoji";
import { closeWindowSaved, registerCloseGuard, useWindows, type OsWin } from "@/stores/windows";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { atprotoAtUrl, breakAtDots } from "./registry";
import { copyText, useCtxMenu, type CtxItem } from "./context-menu";
import {
  BackIcon,
  ChatIcon,
  ChevronDownIcon,
  CloseIcon,
  PaperclipIcon,
  SearchIcon,
  UsersIcon,
} from "./icons";
import {
  attachmentLine,
  attachmentSummary,
  ComposeFiles,
  isImage,
  LocalAttachments,
  MessageAttachments,
  type LocalFile,
} from "./chat-attachments";
import { ChatPeople } from "./chat-people";
import { ChatReport, type ReportedMessage } from "./chat-report";
import { ErrorLine, failure, type Failure } from "./error-line";
import { boundedCids } from "@/lib/moderation";
import { MESSAGE_FONT, MessageText } from "./message-text";

/** Drop a pending message if no read shows it after this long. */
const PENDING_TTL_MS = 60_000;
/** Max compose box height, about six lines. */
const COMPOSE_MAX_PX = 132;
/** Within this distance of the bottom, new messages keep the view pinned. */
const NEAR_BOTTOM_PX = 80;
/** Messages rendered per page. Scrolling to the top renders another page. */
const CHAT_PAGE = 200;
/** Within this distance of the top, render the next older page. */
const NEAR_TOP_PX = 120;
/** Pause after which consecutive messages from one person stop grouping. */
const RUN_GAP_MS = 5 * 60_000;
/** Delay after the last keystroke before saving the draft. */
const DRAFT_DEBOUNCE_MS = 300;
/** How long a message stays highlighted after jumping to it. */
const FLASH_MS = 900;
/** How long a notice under the compose box is shown. */
const NOTICE_MS = 2_500;
/** Max rows in the compose typeahead. */
const PICK_MAX = 6;
/** Max people listed in the chat menu. The rest are counted. */
const MENU_PEOPLE_MAX = 6;
/** Max names in a group title before "and N more", matching the chat list. */
const NAMED_IN_TITLE = 4;

interface MessageValue {
  $type?: string;
  text?: string;
  createdAt?: string;
  editedAt?: string;
  facets?: Facet[];
  replyTo?: string;
  attachments?: unknown;
}

/**
 * Validates each message field. Any member can write anything to this
 * collection, so a bad type must not crash the window.
 */
const valueOf = (r: SpaceRecord): MessageValue => {
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === "string" ? x : undefined);
  const out: MessageValue = {};
  if (str(v.$type) !== undefined) out.$type = str(v.$type);
  if (str(v.text) !== undefined) out.text = str(v.text);
  if (str(v.createdAt) !== undefined) out.createdAt = str(v.createdAt);
  if (str(v.editedAt) !== undefined) out.editedAt = str(v.editedAt);
  if (str(v.replyTo) !== undefined) out.replyTo = str(v.replyTo);
  if (Array.isArray(v.facets)) out.facets = v.facets as Facet[];
  if (v.attachments !== undefined) out.attachments = v.attachments;
  return out;
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A message sent from this window, kept until a read returns its record. */
interface Pending {
  localId: string;
  /** Set once the write returns. Matched against the next read. */
  rkey: string | null;
  text: string;
  facets?: Facet[];
  replyTo?: string;
  /** Attached files, shown from local copies until the read has them. */
  local: LocalFile[];
  at: number;
  /** When the write returned. */
  landedAt?: number;
}

/** A local edit, shown until a read returns the new text. */
interface Edit {
  text: string;
  facets?: Facet[];
  editedAt: string;
}

/** One message in the thread, fetched or still sending. */
interface Item {
  key: string;
  author: string;
  text: string;
  facets?: Facet[];
  replyTo?: string;
  editedAt?: string;
  /** The record as read, so an edit keeps fields it doesn't change. */
  value: MessageValue;
  /** The full record value, including fields this app doesn't know. */
  raw: Record<string, unknown>;
  attachments: Attachment[];
  /** For a sending message, its files before they have a blob. */
  local?: LocalFile[];
  date: Date | null;
  rkey: string | null;
  rev: string | null;
  pending: boolean;
}

/** A compose typeahead row: a person to mention or an emoji. */
interface PickItem {
  key: string;
  label: string;
  detail?: string;
  /** Text that replaces the typed token. */
  insert: string;
}

/** The token at the caret that the typeahead can complete. */
interface Token {
  kind: "mention" | "emoji";
  /** Start index of the token (the @ or colon). */
  start: number;
  query: string;
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
/** A message's time: sentAt from the thread order, or its own timestamp if there is none. */
function shownDate(r: { rkey: string; rev?: string; value?: unknown }): Date | null {
  const t = sentAt(r, Date.now());
  return t > 0 ? new Date(t) : recordDate(r);
}
const sameDay = (a: Date, b: Date) => startOfDay(a) === startOfDay(b);

/** "Today", "Yesterday", or "Sun, Sep 6" (with the year if not this year). */
function dayLabel(d: Date, now = new Date()): string {
  const days = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

const reducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The @handle or :shortcode at the caret, if any. Only matches at the end
 * of a word, so email addresses and times don't trigger it.
 */
function activeToken(text: string, caret: number): Token | null {
  if (caret < text.length && !/\s/.test(text[caret])) return null;
  const before = text.slice(0, caret);
  const mention = /(^|\s)@([A-Za-z0-9.-]*)$/.exec(before);
  if (mention) return { kind: "mention", start: caret - mention[2].length - 1, query: mention[2] };
  const emoji = /(^|\s):([A-Za-z0-9_+-]{2,})$/.exec(before);
  if (emoji) return { kind: "emoji", start: caret - emoji[2].length - 1, query: emoji[2] };
  return null;
}

/** Typeahead above the compose box, for mentions and emoji. */
function ComposePicker({
  items,
  index,
  onPick,
  onHover,
}: {
  items: PickItem[];
  index: number;
  onPick: (i: number) => void;
  onHover: (i: number) => void;
}) {
  return (
    <div
      role="listbox"
      className="absolute bottom-full left-0 z-10 mb-1 max-h-[200px] w-max min-w-[200px] max-w-full overflow-y-auto rounded-lg border border-line bg-sheet p-1 shadow-[0_10px_28px_-14px_rgba(10,14,24,0.45)]"
    >
      {items.map((it, i) => (
        <button
          key={it.key}
          type="button"
          role="option"
          aria-selected={i === index}
          className={`flex w-full flex-wrap items-center gap-x-3 gap-y-0.5 rounded-md px-2 py-1 text-left text-[12.5px] ${
            i === index ? "bg-hover text-ink" : "text-ink-2"
          }`}
          /* Keep focus in the textarea. */
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => onHover(i)}
          onClick={() => onPick(i)}
        >
          <span className="min-w-0 [overflow-wrap:anywhere]" style={{ fontFamily: MESSAGE_FONT }}>
            {it.label}
          </span>
          {it.detail && (
            <span className="ml-auto min-w-0 font-mono text-[10px] text-faint [overflow-wrap:anywhere]">
              {it.detail}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

export function ChatWindow({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  const close = useWindows((s) => s.close);
  const queryClient = useQueryClient();
  const ui = useUi();
  const ctx = useCtxMenu();

  const space = win.spaceUri;
  const peer = win.peer ?? "";
  const access = useSpaceAccess(space);
  const ready = access.data?.state === "ready" ? access.data : null;
  // Compare by resolved DID, since the URI may use a handle.
  const owner = !!session && !!ready && ready.authorityDid === session.did;

  const canWrite = sessionCanWrite(session);
  const canManage = owner && sessionCanManage(session);
  const canInvite = owner && sessionCanCallSyncer(session, SYNCER_LXM_INVITE);

  // Read incrementally (see use-chat-messages) and ordered by the host's
  // commit rev, which the writer can't choose. The rkey and createdAt are
  // set by the writer, so they set the displayed time but not the order.
  const contents = useChatMessages(session?.did ?? null, space, access.data);
  const messages = useMemo(() => contents.data?.messages ?? [], [contents.data?.messages]);
  /**
   * The last messages shown for this account and chat. After the chat ends
   * they're no longer rendered, but a report can still include them.
   */
  const [lastShown, setLastShown] = useState<{
    key: string;
    messages: typeof messages;
    /** Writers whose messages couldn't be read. The transcript is incomplete without them. */
    unreadable: string[];
    /** Older messages weren't read, so the transcript is incomplete. */
    more: boolean;
  } | null>(null);
  const shownKey = `${session?.did ?? ""}|${space}`;
  const readNow = access.data?.state === "ready" && !!contents.data && !contents.isPlaceholderData;
  // Record every successful read, even an empty one, so a chat emptied by
  // deletions reports as empty.
  const readFailures = contents.data?.failures;
  useEffect(() => {
    if (readNow) {
      setLastShown({ key: shownKey, messages, unreadable: readFailures?.map((f) => f.did) ?? [], more: !!contents.data?.more });
    }
  }, [readNow, shownKey, messages, readFailures, contents.data?.more]);
  const reportUnreadable =
    access.data?.state === "ready"
      ? (readFailures?.map((f) => f.did) ?? [])
      : lastShown?.key === shownKey
        ? lastShown.unreadable
        : [];
  const reportMessages =
    access.data?.state === "ready" ? messages : lastShown?.key === shownKey ? lastShown.messages : [];

  // Chat participants: the person it started with, everyone who has
  // written, and everyone on the member list (the owner's or the published
  // one), so new members show up before they write.
  const members = useChatMembers(session?.did ?? null, space, owner);
  const published = usePublishedMembers(session?.did ?? null, space, ready, !owner);
  usePublishOwnMembers(session?.did ?? null, space, canManage ? ready : null);
  const audience = owner ? members.data : (published.data ?? undefined);
  // Silenced members can read, but the host leaves their writes out of the
  // chat. Only known from a published list.
  const silencedMe =
    !owner && !!session && (published.data ?? []).some((m) => m.did === session.did && m.flagsKnown && !m.write);
  const others = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>(session ? [session.did] : []);
    for (const d of [
      peer,
      // Keep the owner reportable after this account is removed or the chat
      // ends, when the host no longer lists them. Use the DID, since a
      // handle in the URI would add them twice.
      ...(!owner ? [ready?.authorityDid ?? authorityOf(space)].filter((d) => d.startsWith("did:")) : []),
      ...(audience ?? []).filter((m) => m.read).map((m) => m.did),
      ...(ready?.repos.map((r) => r.did) ?? []),
      // Everyone who wrote, from the last shown messages, so they're reportable after the chat ends.
      ...reportMessages.map((r) => r.author),
    ]) {
      if (d && !seen.has(d)) {
        seen.add(d);
        out.push(d);
      }
    }
    return out;
  }, [peer, owner, ready, audience, reportMessages, session]);
  const handles = useResolvedHandles(others);
  const { contacts } = useContacts();
  const nickname = contacts.find((c) => c.subject === peer)?.nickname?.trim() || null;
  const openContacts = useWindows((s) => s.openContacts);
  /** Display name: nickname, else @handle, else the DID. */
  const nameFor = (did: string) =>
    contacts.find((c) => c.subject === did)?.nickname?.trim() || handleFor(did);
  /** "you" for the signed-in account, otherwise their name. */
  const nameOrYou = (did: string) => (did === session?.did ? "you" : nameFor(did));
  const group = others.length > 1;
  // Without a member list we only know the writers, not all readers, so
  // there's no count and no "both of you".
  const audienceKnown = !!audience;
  const pair = !group && audienceKnown;
  // The member list names people, but only the read policy says whether
  // anyone else can read, and only the owner can fetch it.
  const config = useSpaceConfig(session?.did ?? null, space, owner);
  // Undefined while the owner's policy loads.
  const readers = !owner || config.isError || config.data === null ? "unknown" : config.data?.policy;
  // Current readers from the member list, not everyone who wrote or was invited.
  const readerCount = new Set(
    [...(audience ?? []).filter((m) => m.read || !m.flagsKnown).map((m) => m.did), session?.did, ready?.authorityDid].filter(
      (d): d is string => !!d,
    ),
  ).size;
  const isContactDid = (d: string) => contacts.some((c) => c.subject === d);
  const saveContact = (d: string) => {
    if (!session || !canWrite) return;
    void addContact(session.did, { subject: d })
      .then(() => {
        refreshHome();
        openContacts(d);
      })
      .catch((e) => setError(failure("Couldn't add to Contacts.", e)));
  };
  /** "Add X to Contacts" or "Show X in Contacts". No name in a two-person chat. */
  const contactItem = (d: string, named: boolean): CtxItem =>
    isContactDid(d)
      ? { label: named ? `Show ${nameOrYou(d)} in Contacts` : "Show in Contacts", onSelect: () => openContacts(d) }
      : { label: named ? `Add ${nameOrYou(d)} to Contacts` : "Add to Contacts", disabled: !canWrite, onSelect: () => saveContact(d) };
  const handleFor = (did: string) => {
    const h = handles.data?.[did];
    return h && h !== did ? `@${h}` : did;
  };
  /** Title name: the nickname, else the handle or DID wrapping at dots. */
  const titleName = (did: string) =>
    contacts.find((c) => c.subject === did)?.nickname?.trim() || breakAtDots(handleFor(did));
  // The "people" chip next to the title lists everyone in the group.
  const inTitle = others.length > NAMED_IN_TITLE ? others.slice(0, NAMED_IN_TITLE - 1) : others;
  const peerName = group ? (
    <>
      {inTitle.map((d, i) => (
        <Fragment key={d}>
          {i > 0 && ", "}
          {titleName(d)}
        </Fragment>
      ))}
      {others.length > inTitle.length && ` and ${others.length - inTitle.length} more`}
    </>
  ) : (
    titleName(peer)
  );
  /** Handle (without @) to DID for members with a known handle. Used to resolve @mentions. */
  const mentionMap = useMemo(() => {
    const out: Record<string, string> = {};
    for (const d of others) {
      const h = handles.data?.[d];
      if (h && h !== d) out[h] = d;
    }
    return out;
  }, [others, handles.data]);

  const [draft, setDraft] = useState("");
  /** Files picked for the next message. Not saved with the draft. */
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  /** Locally deleted messages, hidden before a read confirms it. */
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());
  /** Locally edited messages, shown with the new text before a read has it. */
  const [edits, setEdits] = useState<Map<string, Edit>>(() => new Map());
  const [error, setError] = useState<Failure | null>(null);
  /** Short confirmation under the compose box. */
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The message the next send replies to. */
  const [replyTo, setReplyTo] = useState<Item | null>(null);
  /** The message being edited in the compose box. */
  const [editing, setEditing] = useState<Item | null>(null);
  /** Compose text from before the edit, restored on cancel. */
  const draftBeforeEdit = useRef("");
  /** Latest committed draft, for code that runs after an await. */
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  /** The message highlighted after a jump. */
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<number | null>(null);
  /** Resends the invite, which is first sent when the chat is created. */
  const [invite, setInvite] = useState<"idle" | "sending" | "sent">("idle");
  /** Members the owner silenced. They're in the chat but their messages aren't read. */
  const silencedHere = useMemo(
    () => (members.data ?? []).filter((m) => m.flagsKnown && m.read && !m.write && m.did !== session?.did).map((m) => m.did),
    [members.data, session?.did],
  );
  /** Members who haven't written yet, who the invite is for. */
  const silent = useMemo(() => {
    const wrote = new Set(ready?.repos.map((r) => r.did) ?? []);
    // Silenced members aren't listed as writers by design, and don't need an invite.
    const silenced = new Set((members.data ?? []).filter((m) => !m.write).map((m) => m.did));
    return others.filter((d) => !wrote.has(d) && !silenced.has(d));
  }, [others, ready?.repos, members.data]);
  /**
   * Who the last attempt failed to reach. The next click retries only
   * them, so people who already got the invite don't get it again.
   */
  const unsentRef = useRef<string[]>([]);
  /** Resend the invite to everyone who hasn't joined yet. */
  const reinvite = async () => {
    if (!session || !canInvite) return;
    setInvite("sending");
    setError(null);
    const targets =
      unsentRef.current.length > 0 ? unsentRef.current : silent.length > 0 ? silent : [peer];
    const failed: string[] = [];
    const reasons: string[] = [];
    let cause: unknown;
    for (const to of targets) {
      try {
        await sendInvite(session.did, to, space);
      } catch (e) {
        failed.push(to);
        reasons.push(`${nameOrYou(to)}: ${errText(e)}`);
        cause = e;
      }
    }
    unsentRef.current = failed;
    if (failed.length === 0) setInvite("sent");
    else {
      setInvite("idle");
      // Use failure() for the line, with each person's reason in the details.
      setError({
        ...failure(
          failed.length === targets.length
            ? "Couldn't send the invite."
            : `Couldn't send the invite to ${failed.map(nameOrYou).join(", ")}.`,
          cause,
        ),
        detail: reasons.join("\n"),
      });
    }
  };
  const [confirm, setConfirm] = useState<"leave" | "end" | null>(null);
  /** Current view: messages, people or report. */
  const [view, setView] = useState<"messages" | "people" | "report">("messages");
  /** The report's subject and message. In a group, nobody until picked. */
  const [reportTarget, setReportTarget] = useState<{ subject: string | null; message: Item | null }>({
    subject: null,
    message: null,
  });
  // Messages hidden after a report are stored in the preferences record.
  // "show" reveals one while this window is open.
  const { prefs, isLoading: prefsLoading, error: prefsError, refresh: refreshPrefs } = usePreferences();
  /** Until the hidden list loads, any message from someone else might be hidden. */
  const prefsKnown = !prefsLoading && prefsError == null;
  const [shown, setShown] = useState<Set<string>>(() => new Set());
  /** A message's URI, once it has a record. */
  const uriOf = (it: Item) => (it.rkey ? messageUri(space, it.author, it.rkey) : null);
  /** Called after a membership change to reload the members. */
  const membersChanged = () =>
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-access" && q.queryKey[2] === space) ||
        (q.queryKey[0] === "chat-peers" && q.queryKey[2] === space) ||
        q.queryKey[0] === "members",
    });
  const composeRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** Row elements by message, for jumping to one. */
  const nodeFor = useRef(new Map<string, HTMLDivElement>());
  const newLineRef = useRef<HTMLDivElement>(null);
  /** Whether the view was at the bottom as of the last scroll. */
  const nearBottom = useRef(true);
  const seq = useRef(0);

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-access" && q.queryKey[2] === space) ||
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === space) ||
        (q.queryKey[0] === "chat-messages" && q.queryKey[1] === space) ||
        // The chat list sorts by newest commit, and my write is one.
        (q.queryKey[0] === "chat-peers" && q.queryKey[2] === space),
    });
  }, [queryClient, space]);

  /** Refreshes the conversation list in home after leaving or ending. */
  const refreshHome = useCallback(() => {
    if (!session) return;
    const home = homeSpaceUri(session.did);
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
        q.queryKey[0] === "my-spaces",
    });
  }, [queryClient, session]);

  // Mark as read: while this window is in front and the tab is visible, set
  // readUpTo on the conversation record to their newest message. It's
  // debounced so a burst of messages is one write. The record is in home,
  // so it's private and no read receipt is sent.
  const { conversations, isLoading: conversationsLoading } = useConversations();
  const conversation = conversations.find((c) => c.space === space) ?? null;
  // "Newest" must match the unread check, which compares against the
  // writer's repo head (listWriters). A message's rev can lag the head (a
  // delete moves the head without leaving a record), so take the newer of
  // the two. Live notice revs aren't used because they don't come from the host.
  const newestFromThem = useMemo((): string | null => {
    // Only mark what has been shown. Skip while loading, and skip writers
    // whose repo couldn't be read.
    if (!contents.data) return null;
    const failed = new Set(contents.data.failures.map((f) => f.did));
    // Ignore revs in the future, or the chat would stay marked read forever.
    const now = Date.now();
    const revs: string[] = [];
    for (const m of messages) if (m.author !== session?.did && plausibleRev(m.rev, now)) revs.push(m.rev);
    for (const r of ready?.repos ?? []) {
      if (r.did !== session?.did && plausibleRev(r.repoRev, now) && !failed.has(r.did)) revs.push(r.repoRev);
    }
    return revs.length ? revs.sort().pop()! : null;
  }, [contents.data, messages, ready?.repos, session?.did]);
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  /** The readUpTo this window last wrote, to tell its own marks from other devices'. */
  const lastMarked = useRef<string | null>(null);
  useEffect(() => {
    if (!session || !canWrite || !conversation || !newestFromThem || !front || !visible) return;
    if (conversation.readUpTo && conversation.readUpTo >= newestFromThem) return;
    const t = setTimeout(() => {
      lastMarked.current = newestFromThem;
      void markRead(session.did, conversation, newestFromThem)
        .then(() => refreshHome())
        .catch((e) => setError(failure("Couldn't mark as read.", e)));
    }, 1_500);
    return () => clearTimeout(t);
  }, [session, canWrite, conversation, newestFromThem, front, visible, refreshHome]);

  // readUpTo as of when this window opened. The "new messages" line goes
  // after it and doesn't move as this window marks messages read, but a
  // mark from another device moves it. Undefined until the list loads, and
  // null if there is no conversation record.
  const [baseline, setBaseline] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (conversation) {
      const readUpTo = conversation.readUpTo ?? "";
      setBaseline((b) => {
        if (b === undefined) return readUpTo;
        if (typeof b === "string" && readUpTo !== b && readUpTo !== (lastMarked.current ?? "")) {
          return readUpTo;
        }
        return b;
      });
    } else if (!conversationsLoading) {
      setBaseline((b) => (b === undefined ? null : b));
    }
  }, [conversation, conversationsLoading]);

  // New messages arrive through the syncer. Refetch when the tab becomes
  // visible in case any were missed.
  useEffect(() => {
    const onWake = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [refresh]);

  // Drop a pending message once a read includes it, or once it's clear it
  // won't. If my repo accepted it but the chat still doesn't show it after
  // the timeout, report it, since the host can leave out a silenced writer
  // without the write failing. Only a successful read made after the write
  // returned counts. Until then it shows as sending. Its text isn't put
  // back in the compose box, since it's already in my repo and resending
  // would duplicate it.
  const readRef = useRef({ ok: false, at: 0 });
  readRef.current = {
    ok:
      contents.isSuccess &&
      !contents.isPlaceholderData &&
      !(contents.data?.failures ?? []).some((f) => f.did === session?.did),
    at: contents.dataUpdatedAt,
  };
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  useEffect(() => {
    const prune = () => {
      const now = Date.now();
      const read = readRef.current;
      const shown = (m: Pending) => !!m.rkey && messages.some((r) => r.rkey === m.rkey && r.author === session?.did);
      // No response yet, so it's still sending. A failure removes it.
      const absent = (m: Pending) =>
        m.landedAt !== undefined && now - m.at >= PENDING_TTL_MS && read.ok && read.at > m.landedAt && !shown(m);
      const lost = pendingRef.current.filter(absent).length;
      setPending((p) => {
        const next = p.filter((m) => !shown(m) && !absent(m));
        return next.length === p.length ? p : next;
      });
      if (lost > 0) setError({ text: lost === 1 ? "Sent, but not showing in the chat." : `${lost} sent, but not showing in the chat.` });
    };
    prune();
    if (pending.length === 0) return;
    const t = setInterval(prune, 5_000);
    return () => clearInterval(t);
  }, [messages, session?.did, pending.length]);

  // Show a local edit until a read includes it or the record is deleted.
  useEffect(() => {
    if (edits.size === 0) return;
    setEdits((m) => {
      const next = new Map(m);
      for (const [key, e] of m) {
        const r = messages.find((r) => `${r.author}/${r.rkey}` === key);
        if (!r || valueOf(r).text === e.text) next.delete(key);
      }
      return next.size === m.size ? m : next;
    });
  }, [messages, edits.size]);

  const items = useMemo<Item[]>(() => {
    const mine = session?.did ?? "";
    const fetched = messages
      .filter((r) => !removed.has(`${r.author}/${r.rkey}`))
      .map((r): Item => {
        const key = `${r.author}/${r.rkey}`;
        const v = valueOf(r);
        const edit = edits.get(key);
        return {
          key,
          author: r.author,
          text: edit?.text ?? v.text ?? "",
          facets: edit ? edit.facets : Array.isArray(v.facets) ? v.facets : undefined,
          replyTo: typeof v.replyTo === "string" ? v.replyTo : undefined,
          editedAt: edit?.editedAt ?? (typeof v.editedAt === "string" ? v.editedAt : undefined),
          value: v,
          raw: typeof r.value === "object" && r.value !== null ? (r.value as Record<string, unknown>) : {},
          attachments: attachmentsOf(v),
          // Use the order's time so day separators match the order.
          date: shownDate(r),
          rkey: r.rkey,
          rev: r.rev ?? null,
          pending: false,
        };
      });
    const local = pending
      .filter((m) => !m.rkey || !messages.some((r) => r.rkey === m.rkey && r.author === mine))
      .map(
        (m): Item => ({
          key: m.localId,
          author: mine,
          text: m.text,
          facets: m.facets,
          replyTo: m.replyTo,
          value: {},
          raw: {},
          attachments: [],
          local: m.local,
          date: new Date(m.at),
          rkey: m.rkey,
          rev: null,
          pending: true,
        }),
      );
    return [...fetched, ...local];
  }, [messages, pending, removed, edits, session?.did]);
  const byKey = useMemo(() => new Map(items.map((it) => [it.key, it] as const)), [items]);
  /** Hidden: on the hidden list, or from someone else while the list is loading. */
  const hiddenHere = (author: string, rkey: string) =>
    author !== session?.did && (!prefsKnown || isHidden(prefs, messageUri(space, author, rkey)));
  /** Messages currently shown as a note: hidden and not revealed this session. */
  const hiddenKeys = useMemo(() => {
    const out = new Set<string>();
    if (prefsKnown && prefs.hiddenMessages.length === 0) return out;
    for (const it of items) {
      if (!it.rkey || shown.has(it.key)) continue;
      if (hiddenHere(it.author, it.rkey)) out.add(it.key);
    }
    return out;
  }, [items, prefs, prefsKnown, shown, space, session?.did]);
  const reveal = (key: string) => setShown((s) => new Set(s).add(key));
  const unreveal = (key: string) =>
    setShown((s) => {
      const next = new Set(s);
      next.delete(key);
      return next;
    });
  const unhide = (uri: string) => {
    if (!session || !canWrite) return;
    void unhideMessage(session.did, uri)
      .then(() => refreshPrefs())
      .catch((e) => setError(failure("Couldn't unhide the message.", e)));
  };

  /** The first message from someone else after readUpTo. */
  const newLineKey = useMemo(() => {
    if (typeof baseline !== "string") return null;
    const first = items.find(
      (it) => !it.pending && it.author !== session?.did && !!it.rev && it.rev > baseline,
    );
    return first?.key ?? null;
  }, [items, baseline, session?.did]);

  // Only the newest CHAT_PAGE messages are rendered, so long or flooded
  // chats stay fast. `skip` pins the first rendered message once the user
  // scrolls up or jumps back to a message. null follows the end.
  const [skip, setSkip] = useState<number | null>(null);
  const start = firstDrawn(items.length, skip, CHAT_PAGE);
  const drawn = start > 0 ? items.slice(start) : items;
  const indexOf = useMemo(() => new Map(items.map((it, i) => [it.key, i] as const)), [items]);
  /** Where to scroll after older messages render: keep position, or go to a message. */
  const afterDraw = useRef<{ height: number; top: number } | { key: string; flash: boolean } | null>(null);
  /** Scroll position and first message when older messages were requested. */
  const afterLoad = useRef<{ first: string | undefined; offset: number } | null>(null);
  const olderToRead = !!contents.data?.more;
  // Called by the effects below when their inputs change, not on every
  // read. A failed read is retried only when requested again.
  const loadAll = useRef(contents.loadAll);
  loadAll.current = contents.loadAll;
  const drawOlder = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (start === 0) {
      // Everything loaded is rendered, so fetch older messages if there are more.
      if (!olderToRead || afterLoad.current) return;
      // Record the first message and its position, to keep it in place once older ones load above.
      const first = items[0]?.key;
      const node = first ? nodeFor.current.get(first) : undefined;
      afterLoad.current = { first, offset: node ? node.getBoundingClientRect().top - el.getBoundingClientRect().top : 0 };
      nearBottom.current = false;
      setSkip(0);
      contents.loadOlder();
      return;
    }
    afterDraw.current = { height: el.scrollHeight, top: el.scrollTop };
    setSkip(Math.max(0, start - CHAT_PAGE));
  };
  /** Renders a message that isn't rendered yet. Returns false if it already is. */
  const drawFor = (key: string, flash: boolean) => {
    const i = indexOf.get(key);
    if (i === undefined || i >= start) return false;
    afterDraw.current = { key, flash };
    nearBottom.current = false;
    setSkip(i);
    return true;
  };

  // Stay at the bottom while the user is there. Don't scroll if they've scrolled up.
  const lastScrollTop = useRef(0);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    lastScrollTop.current = el.scrollTop;
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (!nearBottom.current && skip === null) setSkip(start);
    // The user scrolled while older messages loaded. Keep the first message where it is now.
    const loading = afterLoad.current;
    const anchor = loading?.first ? nodeFor.current.get(loading.first) : undefined;
    if (loading && anchor) loading.offset = anchor.getBoundingClientRect().top - el.getBoundingClientRect().top;
    if (el.scrollTop < NEAR_TOP_PX && !afterDraw.current && !afterLoad.current) drawOlder();
  };
  const lastKey = items[items.length - 1]?.key;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !nearBottom.current) return;
    el.scrollTop = el.scrollHeight;
    // Back at the end, so drop pages above the newest one.
    setSkip(null);
    // Rows render once preferences load, so scroll to the end then too.
  }, [lastKey, items.length, prefsLoading]);

  // Initial scroll: to the "new messages" line if there is one, else the
  // end. Runs once both the thread and readUpTo are known.
  const initialScrollDone = useRef(false);
  useLayoutEffect(() => {
    // Wait for the real rows, not the placeholder shown while preferences load.
    if (initialScrollDone.current || prefsLoading || baseline === undefined || !contents.data) return;
    const el = scrollRef.current;
    if (!el) return;
    // Only render the "new messages" line if it's within two pages of the end.
    const lineAt = newLineKey ? indexOf.get(newLineKey) : undefined;
    if (lineAt !== undefined && lineAt < start && items.length - lineAt <= 2 * CHAT_PAGE) {
      setSkip(lineAt);
      return;
    }
    initialScrollDone.current = true;
    const line = newLineKey ? newLineRef.current : null;
    el.scrollTop = line ? Math.max(0, line.offsetTop - 8) : el.scrollHeight;
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
  }, [baseline, contents.data, newLineKey, items.length, start, prefsLoading]);

  // The list shrinks when a phone keyboard opens. Keep the newest messages
  // in view if the user was at the bottom. Observes the element directly,
  // since the list mounts after this window (after sign-in or returning
  // from People).
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null);
  const attachList = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;
    setListEl(el);
  }, []);
  useEffect(() => {
    if (!listEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (nearBottom.current) listEl.scrollTop = listEl.scrollHeight;
    });
    ro.observe(listEl);
    return () => ro.disconnect();
  }, [listEl]);

  // Returning from People or Report mounts a new list element, so restore
  // the previous position (or the end, if it was there).
  useLayoutEffect(() => {
    if (view !== "messages" || !initialScrollDone.current) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = nearBottom.current ? el.scrollHeight : lastScrollTop.current;
  }, [view]);

  // After older messages load, keep the view in place. If the read found
  // nothing or failed, allow the next request.
  const firstKey = items[0]?.key;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const after = afterLoad.current;
    if (!el || !after) return;
    if (firstKey !== after.first) {
      afterLoad.current = null;
      // Anchor to the first message, not the height, since new messages may have arrived below.
      const node = after.first ? nodeFor.current.get(after.first) : undefined;
      if (node) el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - after.offset;
    } else if (!contents.isFetching) {
      afterLoad.current = null;
    }
    // Rerun once the list is back, if it wasn't mounted when the read finished.
  }, [firstKey, contents.isFetching, view]);

  // After older messages render, keep the view in place or scroll to the
  // target message. Waits for the list if it isn't shown.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const after = afterDraw.current;
    if (!el || !after) return;
    afterDraw.current = null;
    if ("height" in after) {
      el.scrollTop = after.top + (el.scrollHeight - after.height);
    } else if (after.flash) {
      jumpTo(after.key);
    } else {
      nodeFor.current.get(after.key)?.scrollIntoView({ block: "center" });
    }
  }, [start, view]);

  // The compose box grows with the text, up to a few lines.
  useLayoutEffect(() => {
    const el = composeRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, COMPOSE_MAX_PX)}px`;
  }, [draft]);

  // The draft survives closing the window. It's stored per account and
  // chat (see chat-draft), along with the text of unconfirmed sends, and
  // saved shortly after typing stops and immediately on close. Not saved
  // while editing a message, since that text belongs to the message.
  const draftStorageKey = session ? draftKey(session.did, space) : null;
  const [draftRestored, setDraftRestored] = useState(false);
  useEffect(() => {
    if (!draftStorageKey) return;
    const saved = readDraftBox(draftStorageKey);
    if (saved) setDraft((d) => d || saved);
    setDraftRestored(true);
    void restoreAbandoned(draftStorageKey);
  }, [draftStorageKey]);
  /** The draft text. While editing, this is what cancel restores. */
  const editingRef = useRef(editing);
  useLayoutEffect(() => {
    editingRef.current = editing;
  }, [editing]);
  const boxNow = () => (editingRef.current ? draftBeforeEdit.current : draftRef.current);
  /** Set after leaving or ending the chat, so the draft is discarded. */
  const goneRef = useRef(false);
  const restoredRef = useRef(draftRestored);
  useLayoutEffect(() => {
    restoredRef.current = draftRestored;
  }, [draftRestored]);
  useEffect(() => {
    if (!draftStorageKey || !draftRestored || editing) return;
    const t = setTimeout(() => writeDraftBox(draftStorageKey, draft), DRAFT_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [draft, draftStorageKey, draftRestored, editing]);
  // Closing or switching accounts saves immediately, skipping the debounce.
  useEffect(() => {
    if (!draftStorageKey) return;
    return () => {
      if (restoredRef.current && !goneRef.current) writeDraftBox(draftStorageKey, boxNow());
    };
  }, [draftStorageKey]);
  // A failed send restores its text to the compose box, or to the saved
  // draft if a message is being edited.
  useEffect(() => {
    if (!draftStorageKey) return;
    return onDraftRestore(draftStorageKey, (text) => {
      if (editingRef.current) draftBeforeEdit.current = restoredText(text, draftBeforeEdit.current);
      else setDraft((d) => restoredText(text, d));
    });
  }, [draftStorageKey]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);

  // Keep a preview URL while its file is in the compose box or a sending
  // message. Revoke it after that, and revoke all of them on close.
  const heldUrls = useRef(new Set<string>());
  useEffect(() => {
    const live = new Set<string>();
    for (const f of files) if (f.url) live.add(f.url);
    for (const m of pending) for (const f of m.local) if (f.url) live.add(f.url);
    for (const url of heldUrls.current) if (!live.has(url)) URL.revokeObjectURL(url);
    heldUrls.current = live;
  }, [files, pending]);
  useEffect(
    () => () => {
      for (const url of heldUrls.current) URL.revokeObjectURL(url);
    },
    [],
  );

  /** Quote text for a message: its full text, or a description of its files if it has none. */
  const describe = (it: Item) =>
    it.text ||
    attachmentSummary(
      it.local ? it.local.map((f) => f.file.type) : it.attachments.map((a) => a.file.mimeType),
    );
  /** The reply target as it is in the thread now (edited, sent or deleted). */
  const replyNow = replyTo
    ? (byKey.get(`${replyTo.author}/${replyTo.rkey}`) ?? byKey.get(replyTo.key) ?? null)
    : null;
  /** Writers whose repo failed in the last read. Their messages may still exist. */
  const unreadable = new Set(contents.data?.failures.map((f) => f.did) ?? []);
  /** True if the message is missing only because its writer's repo failed. A local delete counts as gone. */
  const unloaded = (author: string, rkey: string) =>
    unreadable.has(author) && !removed.has(`${author}/${rkey}`);
  /** The quoted message: as read now, or as picked if its writer can't be read. */
  const replyShown =
    replyNow ?? (replyTo?.rkey && unloaded(replyTo.author, replyTo.rkey) ? replyTo : null);
  /** Whether it's hidden and not revealed. Checks prefs, since snapshot messages aren't in hiddenKeys. */
  const replyHidden =
    !!replyShown?.rkey &&
    !shown.has(replyShown.key) &&
    hiddenHere(replyShown.author, replyShown.rkey);

  useEffect(
    () => () => {
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
    },
    [],
  );

  /** Scrolls to a message and briefly highlights it. */
  const jumpTo = (key: string) => {
    if (drawFor(key, true)) return;
    const el = nodeFor.current.get(key);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
    setFlash(key);
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(null), FLASH_MS);
  };

  // ---- find in chat --------------------------------------------------------

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  /** Index of the current match, counting from the newest. */
  const [matchPos, setMatchPos] = useState(0);
  // Find searches the whole chat, so load every message.
  const searching = searchOpen && query.trim() !== "" && olderToRead;
  useEffect(() => {
    if (searching) loadAll.current();
  }, [searching]);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!searchOpen || !q) return [];
    return items.filter((it) => !hiddenKeys.has(it.key) && it.text.toLowerCase().includes(q));
  }, [items, query, searchOpen, hiddenKeys]);
  const currentMatch = matches.length
    ? matches[matches.length - 1 - Math.min(matchPos, matches.length - 1)]
    : null;
  useEffect(() => setMatchPos(0), [query]);
  useEffect(() => {
    if (!currentMatch || drawFor(currentMatch.key, false)) return;
    const el = nodeFor.current.get(currentMatch.key);
    el?.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
  }, [currentMatch?.key]);
  const closeSearch = () => {
    setSearchOpen(false);
    setQuery("");
    composeRef.current?.focus();
  };
  const olderMatch = () => setMatchPos((p) => Math.min(p + 1, Math.max(0, matches.length - 1)));
  const newerMatch = () => setMatchPos((p) => Math.max(0, p - 1));

  // ---- compose: typeahead, reply, edit, drop ------------------------------

  const [caret, setCaret] = useState(0);
  const [pickIdx, setPickIdx] = useState(0);
  /** A token the typeahead was dismissed on with Escape. It stays closed for that token. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const pendingCaret = useRef<number | null>(null);
  const token = useMemo(() => activeToken(draft, caret), [draft, caret]);
  const tokenId = token ? `${token.kind}:${token.start}` : null;
  const pickItems: PickItem[] = (() => {
    if (!token || tokenId === dismissed) return [];
    if (token.kind === "mention") {
      const q = token.query.toLowerCase();
      return others
        .filter((d) => {
          const h = handles.data?.[d];
          if (!h || h === d) return false;
          return h.toLowerCase().startsWith(q) || nameOrYou(d).toLowerCase().startsWith(q);
        })
        .slice(0, PICK_MAX)
        .map((d) => {
          const h = handles.data![d];
          const nick = contacts.find((c) => c.subject === d)?.nickname?.trim();
          return { key: d, label: `@${h}`, detail: nick || undefined, insert: `@${h} ` };
        });
    }
    return shortcodeSuggestions(token.query, PICK_MAX).map((s) => ({
      key: s.name,
      label: s.emoji,
      detail: `:${s.name}:`,
      insert: s.emoji,
    }));
  })();
  const pickCount = pickItems.length;
  useEffect(() => {
    setPickIdx(0);
    if (tokenId === null) setDismissed(null);
  }, [tokenId, pickCount]);

  const pick = (i: number) => {
    const item = pickItems[i];
    if (!item || !token) return;
    const next = draft.slice(0, token.start) + item.insert + draft.slice(caret);
    const pos = token.start + item.insert.length;
    setDraft(next);
    setCaret(pos);
    pendingCaret.current = pos;
    composeRef.current?.focus();
  };
  useLayoutEffect(() => {
    const el = composeRef.current;
    if (pendingCaret.current === null || !el) return;
    el.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [draft]);

  const startReply = (it: Item) => {
    if (!canWrite || silencedMe || !it.rkey) return;
    setReplyTo(it);
    composeRef.current?.focus();
  };
  const startEdit = (it: Item) => {
    if (!canWrite || silencedMe || it.author !== session?.did || !it.rkey) return;
    if (!editing) draftBeforeEdit.current = draft;
    setEditing(it);
    setReplyTo(null);
    setDraft(it.text);
    pendingCaret.current = it.text.length;
    setCaret(it.text.length);
    composeRef.current?.focus();
  };
  const cancelEdit = () => {
    setEditing(null);
    setDraft(draftBeforeEdit.current);
    draftBeforeEdit.current = "";
  };

  const canUpload = canWrite && !!session && canUploadBlobs(session.grantedScopes);
  /**
   * Adds files to the compose box for the next message, within the limits.
   * Disabled while editing, since an edit keeps the message's files.
   */
  const addFiles = (incoming: File[]) => {
    if (!canWrite || incoming.length === 0) return;
    if (silencedMe) {
      setError({ text: "You can't write in this chat." });
      return;
    }
    if (editing) {
      setNotice("Finish the edit first.");
      return;
    }
    if (!canUpload) {
      setError({ text: "No upload permission. Sign out and sign in again." });
      return;
    }
    const next = [...files];
    let refused: string | null = null;
    for (const file of incoming) {
      if (next.length >= MAX_ATTACHMENTS) {
        refused = `Up to ${MAX_ATTACHMENTS} files, ${formatBytes(MAX_ATTACHMENT_BYTES)} each.`;
        break;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        refused = `${file.name || "The file"} is over ${formatBytes(MAX_ATTACHMENT_BYTES)}.`;
        continue;
      }
      next.push({
        id: `file-${++seq.current}`,
        file,
        url: isImage(file.type) ? URL.createObjectURL(file) : null,
      });
    }
    setFiles(next);
    setError(refused ? { text: refused } : null);
    composeRef.current?.focus();
  };
  const removeFile = (id: string) => setFiles((cur) => cur.filter((f) => f.id !== id));
  const fileInput = useRef<HTMLInputElement>(null);

  const onDragOver = (e: ReactDragEvent) => {
    const types = Array.from(e.dataTransfer.types);
    if (!types.includes("Files") && !types.includes("text/uri-list") && !types.includes("text/plain")) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDrop = (e: ReactDragEvent) => {
    e.preventDefault();
    // Files are attached. Anything else (an at:// URI dragged from a window,
    // or text) goes into the compose box.
    const picked = filesFromDrop(e.dataTransfer);
    if (picked.files.length > 0 || picked.hadFolder) {
      addFiles(picked.files);
      if (picked.hadFolder) setError({ text: "Folders can't be attached." });
      return;
    }
    const list = e.dataTransfer.getData("text/uri-list");
    const fromList = list
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    const dropped = (fromList || e.dataTransfer.getData("text/plain")).trim();
    if (!dropped) return;
    setDraft((d) => (d && !/\s$/.test(d) ? `${d} ${dropped}` : `${d}${dropped}`));
    composeRef.current?.focus();
  };

  /** Handles an at:// URI click. Scrolls to a message in this chat, or opens a space or record. */
  const openAt = (uri: string) => {
    const msg = parseMessageUri(uri);
    if (msg && msg.space === space) {
      const target = byKey.get(`${msg.author}/${msg.rkey}`);
      if (target) {
        jumpTo(target.key);
        return;
      }
    }
    if (msg && msg.space === space && !msg.author.startsWith("did:")) {
      const did = useAuthStore.getState().activeSessionDid;
      void resolveRecordAuthor(msg.author).then((r) => {
        if (useAuthStore.getState().activeSessionDid !== did) return;
        if (!r.ok) return setError({ text: r.message });
        const target = byKey.get(`${r.did}/${msg.rkey}`);
        if (target) jumpTo(target.key);
        else ui.browseLink(uri);
      });
      return;
    }
    if (!ui.browseLink(uri)) {
      // Not a space. Chips already link to Taproot, so this only runs for
      // unparseable URIs. Copy it instead.
      void copyText(uri);
      setNotice("Copied the URI.");
    }
  };
  /** Handles a mention click: show the contact, or offer to add one. */
  const openContact = (did: string, e: ReactMouseEvent) => {
    if (did === session?.did) return;
    if (isContactDid(did)) openContacts(did);
    else ctx.open(e, [contactItem(did, true)]);
  };

  /**
   * In-flight sends, edits and deletes from this window, each resolving to
   * whether it succeeded. Closing waits for them (see the close guard).
   */
  const inflight = useRef(new Going());
  const track = (run: () => Promise<boolean>): Promise<boolean> => inflight.current.add(run());
  // Closing waits for in-flight writes. A send's files exist only in this
  // window, so a failed send keeps the window open with the files and error.
  useEffect(
    () =>
      registerCloseGuard(win.id, async () => ((await inflight.current.allLanded()) ? () => {} : false)),
    [win.id],
  );

  const send = async () => {
    const text = expandShortcodes(draft.trim());
    if (!session || !canWrite || !ready) return;
    if (!text && (editing || files.length === 0)) return;
    // Keep the text in the box, since nobody else would see it.
    if (silencedMe) {
      setError({ text: "You can't write in this chat." });
      return;
    }
    // Keep the full text in the box for the user to shorten.
    const tooLong = tooLongError(text);
    if (tooLong) {
      setError({ text: tooLong });
      return;
    }
    const facets = detectFacets(text, mentionMap);
    const facetsOpt = facets.length ? facets : undefined;
    setError(null);

    if (editing) {
      const target = editing;
      const rkey = target.rkey;
      if (!rkey) return;
      setEditing(null);
      setDraft(draftBeforeEdit.current);
      draftBeforeEdit.current = "";
      if (text === target.text) return;
      const editedAt = new Date().toISOString();
      setEdits((m) => new Map(m).set(target.key, { text, facets: facetsOpt, editedAt }));
      await track(async () => {
        try {
          await editMessage(session.did, space, rkey, text, facetsOpt, {
            createdAt: target.value.createdAt ?? target.date?.toISOString() ?? editedAt,
            value: target.raw,
          });
          refresh();
          return true;
        } catch (e) {
          setEdits((m) => {
            const next = new Map(m);
            next.delete(target.key);
            return next;
          });
          setError(failure("Couldn't save the edit.", e));
          // If another message is being edited, prepend the text to that
          // edit's saved draft and leave the edit open.
          if (editingRef.current) {
            draftBeforeEdit.current = restoredText(text, draftBeforeEdit.current);
            return false;
          }
          // Put the edited text back in the box, still editing that message,
          // so it can be retried. Cancel restores whatever was typed since.
          draftBeforeEdit.current = draftRef.current;
          setDraft(text);
          setEditing(target);
          return false;
        }
      });
      return;
    }

    // Files restored after a failed send can exceed the limit. Block
    // sending until they're trimmed, and keep the text and files.
    if (files.length > MAX_ATTACHMENTS) {
      setError({
        text: `Up to ${MAX_ATTACHMENTS} files per message. Remove ${files.length - MAX_ATTACHMENTS}.`,
      });
      return;
    }

    const replyItem = replyTo;
    const reply = replyTo?.rkey ? messageUri(space, replyTo.author, replyTo.rkey) : undefined;
    // Unique across windows, since the stored draft holds sends from all of them.
    const localId = newSendId();
    /** Sent time, fixed regardless of how the write goes. */
    const createdAt = new Date().toISOString();
    const local = files;
    const did = session.did;
    // Keep the text in the stored draft until the send returns, so closing
    // the window meanwhile doesn't lose it.
    const key = draftKey(did, space);
    setPending((p) => [
      ...p,
      { localId, rkey: null, text, facets: facetsOpt, replyTo: reply, local, at: Date.now() },
    ]);
    setDraft("");
    setFiles([]);
    setReplyTo(null);
    sendStarted(key, localId, text, "");
    nearBottom.current = true;
    await track(async () => {
      try {
        // Upload each file first, then the message that references them.
        // Leaving the chat waits for all of it.
        const rkey = await chatWrite(did, space, async () => {
          const attachments: Attachment[] = [];
          for (const f of local) attachments.push(await uploadAttachment(did, f.file));
          try {
            return await sendMessage(did, space, text, {
              facets: facetsOpt,
              replyTo: reply,
              ...(attachments.length > 0 ? { attachments } : {}),
              admitted: true,
              createdAt,
            });
          } catch (e) {
            // The write succeeded but the response was lost. Resending would duplicate it.
            if (!mayHaveLanded(e)) throw e;
            const found = await findSentMessage(did, space, createdAt, text).catch(() => null);
            if (!found) throw e;
            return found;
          }
        });
        sendLanded(key, localId);
        setPending((p) => p.map((m) => (m.localId === localId ? { ...m, rkey, landedAt: Date.now() } : m)));
        refresh();
        return true;
      } catch (e) {
        setPending((p) => p.filter((m) => m.localId !== localId));
        // Restore the text (see chat-draft) ahead of anything typed since,
        // and its files ahead of any picked since. Files over the limit stay
        // attached so nothing is lost, and send is blocked until they're
        // trimmed.
        sendFailed(key, localId);
        setFiles((cur) => [...local, ...cur]);
        setReplyTo((r) => r ?? replyItem);
        setError(failure("Couldn't send the message.", e));
        return false;
      }
    });
  };

  /** Message awaiting delete confirmation. */
  const [confirmDelete, setConfirmDelete] = useState<Item | null>(null);
  const removeMessage = async (it: Item) => {
    setConfirmDelete(null);
    if (!session || !canWrite || it.author !== session.did || !it.rkey) return;
    setRemoved((s) => new Set(s).add(it.key));
    setError(null);
    const did = session.did;
    const rkey = it.rkey;
    await track(async () => {
      try {
        await deleteMessage(did, space, rkey);
        refresh();
        return true;
      } catch (e) {
        setRemoved((s) => {
          const next = new Set(s);
          next.delete(it.key);
          return next;
        });
        setError(failure("Couldn't delete the message.", e));
        return false;
      }
    });
  };

  /** Context menu for a message bubble. */
  const bubbleMenu = (it: Item): CtxItem[] => {
    const mine = it.author === session?.did;
    const out: CtxItem[] = [];
    if (canWrite && !silencedMe && it.rkey) out.push({ label: "Reply", onSelect: () => startReply(it) });
    if (canWrite && !silencedMe && mine && !it.pending) out.push({ label: "Edit", onSelect: () => startEdit(it) });
    out.push({ label: "Copy text", onSelect: () => void copyText(it.text) });
    if (!mine) out.push(contactItem(it.author, true));
    if (!mine && it.rkey) {
      const uri = uriOf(it)!;
      if (isHidden(prefs, uri)) {
        out.push({ label: "Unhide", disabled: !canWrite, onSelect: () => unhide(uri) });
        if (shown.has(it.key)) out.push({ label: "Hide again", onSelect: () => unreveal(it.key) });
      }
      out.push({ label: "Report", sep: true, onSelect: () => openReport(it.author, it) });
    }
    if (canWrite && mine && !it.pending) {
      out.push({
        label: pair ? "Delete for both of you" : "Delete for everyone",
        danger: true,
        sep: true,
        onSelect: () => setConfirmDelete(it),
      });
    }
    return out;
  };

  /** The other person in a two-person chat, as far as this window knows. */
  const soleOther = peer || others[0] || null;
  /**
   * A chat can be reported while open, and also after this account was
   * removed or the chat ended.
   */
  const reportable =
    (!!ready || access.data?.state === "denied" || access.data?.state === "absent") && (group || !!soleOther);
  /** Opens the report view for a person, with the message if there is one. */
  const openReport = (subject: string | null, message: Item | null) => {
    setReportTarget({ subject, message });
    if (searchOpen) closeSearch();
    setView("report");
  };
  /** Converts a message to the report panel's shape: URI, text, file CIDs and files. */
  const toReported = (it: Item): ReportedMessage | null => {
    const uri = uriOf(it);
    if (!uri) return null;
    // Another writer's attachment list can contain anything. Only valid
    // CIDs, up to the per-message limit, go into the report or get copied.
    const sound = it.attachments.filter((a) => boundedCids([a.file.ref.$link]).length === 1);
    return {
      uri,
      text: it.text,
      blobCids: boundedCids(sound.map((a) => a.file.ref.$link)),
      files: sound.slice(0, MAX_ATTACHMENTS).map((a) => ({
        author: it.author,
        file: a.file,
        ...(a.name ? { name: a.name } : {}),
      })),
    };
  };

  /**
   * The chat as plain text. Each file becomes a line naming it, without the
   * bytes. Hidden messages are left out unless revealed.
   */
  const transcript = () => {
    // Check prefs, not hiddenKeys, since after the chat ends only the
    // snapshot remains.
    const withFiles = reportMessages
      .filter((m) => shown.has(`${m.author}/${m.rkey}`) || !hiddenHere(m.author, m.rkey))
      .map((m) => {
        const atts = attachmentsOf(m.value);
        if (atts.length === 0) return m;
        const v = valueOf(m);
        const text = [v.text ?? "", ...atts.map(attachmentLine)].filter(Boolean).join("\n");
        return { ...m, value: { ...v, text } };
      });
    return exportConversation(withFiles, handles.data ?? {});
  };

  // A whole-chat report includes the text, so load every message first.
  const reportWantsAll = view === "report" && !!contents.data?.more;
  useEffect(() => {
    if (reportWantsAll) loadAll.current();
  }, [reportWantsAll]);

  /** The account and chat a pending export is for, so a read of another chat can't complete it. */
  const [exportFor, setExportFor] = useState<string | null>(null);
  const exportWaiting = exportFor !== null;
  /** Saves the transcript once all messages are loaded, or shows why it can't. */
  const exportWhole = () => {
    const data = contents.data;
    if (!data || data.more || data.failures.length) {
      setError(
        failure(
          "Couldn't export the chat.",
          contents.error ?? new Error(data?.failures[0]?.message ?? "Some messages couldn't be read."),
        ),
      );
      return;
    }
    saveTranscript();
  };
  const exportChat = () => {
    if (contents.data?.more) {
      setExportFor(shownKey);
      contents.loadAll();
      return;
    }
    exportWhole();
  };
  useEffect(() => {
    // Paused (offline) means still waiting.
    if (exportFor === null) return;
    // Cancel the export if the account or chat changed meanwhile.
    if (exportFor !== shownKey) return setExportFor(null);
    if (contents.isFetching || contents.fetchStatus === "paused") return;
    setExportFor(null);
    exportWhole();
    // Run once, when the awaited read finishes.
  }, [exportFor, shownKey, contents.isFetching, contents.fetchStatus]);

  const saveTranscript = () => {
    const text = transcript();
    const who = handles.data?.[peer] && handles.data[peer] !== peer ? handles.data[peer] : peer;
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `chat-${who.replace(/[^A-Za-z0-9._-]+/g, "_")}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };

  /**
   * Leave, end or forget the chat, then close the window. Leaving and
   * ending block new writes and wait for in-flight ones (see chatWrite).
   */
  const finish = async (run: (did: string) => Promise<void>, failText: string) => {
    if (!session || !canWrite) return;
    setBusy(true);
    setError(null);
    try {
      await run(session.did);
      goneRef.current = true;
      dropDraft(draftKey(session.did, space));
      refreshHome();
      void queryClient.invalidateQueries({ queryKey: ["space-access", session.did, space] });
      close(win.id);
    } catch (e) {
      // The action failed, so the window stays.
      setError(failure(failText, e));
      setBusy(false);
      setConfirm(null);
    }
  };

  const state = access.data?.state;
  // Someone hasn't written yet, so offer the owner a way to resend the invite.
  const waitingOnPeer = owner && !!ready && silent.length > 0;
  const loading = access.isLoading || contents.isLoading;

  const title = (
    <>
      {/* basis makes the controls wrap to a new line instead of squeezing the name. */}
      <span className="min-w-0 grow basis-24 text-[12.5px] font-semibold text-ink [overflow-wrap:anywhere]">
        {peerName}
      </span>
      {group ? (
        <button
          type="button"
          className="os-chip on shrink-0 cursor-pointer !text-[8.5px]"
          onClick={() => setView(view === "people" ? "messages" : "people")}
        >
          {readers === "public" && !audienceKnown
            ? "anyone can read"
            : !audienceKnown || !readers
              ? "people"
              : audienceLabel(readerCount, readers)}
        </button>
      ) : (
        <>
          {nickname && (
            <span className="identifier hidden min-w-0 text-[10px] text-faint sm:inline">
              {handleFor(peer)}
            </span>
          )}
          {readers === "public" && (
            <button
              type="button"
              className="os-chip on shrink-0 cursor-pointer !text-[8.5px]"
              onClick={() => setView(view === "people" ? "messages" : "people")}
            >
              anyone can read
            </button>
          )}
        </>
      )}
      {confirm && canWrite && (confirm !== "end" || canManage) ? (
        <span className="flex items-center gap-2">
          <span className="font-mono text-[10px] text-red">
            {confirm === "end" ? `end this chat for ${pair ? "both of you" : "everyone"}?` : "leave and delete my messages?"}
          </span>
          <button
            type="button"
            className="os-btn-danger !py-1"
            disabled={busy}
            onClick={() =>
              void finish(
                (did) => (confirm === "end" ? endChat(did, space) : leaveChat(did, space)),
                confirm === "end" ? "Couldn't end the chat." : "Couldn't delete your messages.",
              )
            }
          >
            yes
          </button>
          <button
            type="button"
            className="os-btn-quiet !py-1"
            disabled={busy}
            onClick={() => setConfirm(null)}
          >
            no
          </button>
        </span>
      ) : (
        <button
          type="button"
          className="os-icon-btn"
          aria-label="Chat actions"
          title="Chat actions"
          onClick={(e) =>
            ctx.open(e, [
              {
                label: "Refresh",
                onSelect: () =>
                  void queryClient.invalidateQueries({
                    predicate: (q) =>
                      (q.queryKey[0] === "space-access" && q.queryKey[2] === space) ||
                      (q.queryKey[0] === "space-contents" && q.queryKey[1] === space) ||
                      (q.queryKey[0] === "chat-messages" && q.queryKey[1] === space),
                  }),
              },
              {
                label: "Find in chat",
                disabled: messages.length === 0,
                onSelect: () => {
                  setView("messages");
                  if (searchOpen) closeSearch();
                  else setSearchOpen(true);
                },
              },
              { label: "Export as text", disabled: messages.length === 0 || !prefsKnown || exportWaiting, onSelect: exportChat },
              ...(group
                ? others.slice(0, MENU_PEOPLE_MAX).map((d) => contactItem(d, true))
                : [contactItem(peer, false)]),
              ...(group && others.length > MENU_PEOPLE_MAX
                ? [{ label: `${others.length - MENU_PEOPLE_MAX} more`, onSelect: () => setView("people") }]
                : []),
              {
                label: canManage ? "Add or remove people" : audienceKnown ? "People" : "Who can write",
                onSelect: () => setView("people"),
              },
              { label: "Copy at:// URI", onSelect: () => void copyText(space) },
              { label: "Inspect in Taproot", href: atprotoAtUrl(space) },
              {
                label: "Report this chat",
                sep: true,
                disabled: !reportable,
                onSelect: () => openReport(group ? null : soleOther, null),
              },
              {
                label: owner ? `End chat for ${pair ? "both of you" : "everyone"}` : "Leave and delete my messages",
                sep: true,
                danger: true,
                disabled: !ready || busy || !canWrite || (owner && !canManage),
                onSelect: () => setConfirm(owner ? "end" : "leave"),
              },
            ])
          }
        >
          <ChevronDownIcon size={13} />
        </button>
      )}
    </>
  );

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
      level="app"
      icon={group ? <UsersIcon size={13} /> : <ChatIcon size={13} />}
      title={title}
      onClose={() => void closeWindowSaved(win.id)}
    >
      {!session || state === "no-session" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to open this chat.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : access.data && state !== "ready" && view !== "report" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          {state === "absent" || state === "denied" ? (
            <p className="text-[13.5px] text-mut">
              {state === "absent" ? "This chat has ended." : "You were removed from this chat."}
            </p>
          ) : (
            <ErrorLine
              {...failure("Couldn't open this chat.", access.data.error)}
              onRetry={state === "error" ? refresh : undefined}
            />
          )}
          {(state === "absent" || state === "denied") && (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                className="os-btn"
                disabled={busy || !canWrite}
                onClick={() =>
                  void finish((did) => forgetConversation(did, space), "Couldn't remove this chat from the list.")
                }
              >
                remove from list
              </button>
              {reportable && (
                <button
                  type="button"
                  className="os-btn-quiet"
                  disabled={busy}
                  onClick={() => openReport(group ? null : soleOther, null)}
                >
                  report this chat
                </button>
              )}
            </div>
          )}
          {error && <ErrorLine text={error.text} detail={error.detail} />}
        </div>
      ) : view === "report" ? (
        <ChatReport
          did={session.did}
          space={space}
          group={group}
          owner={owner}
          canWrite={canWrite}
          canManage={canManage}
          canInvite={canInvite}
          members={others}
          subject={reportTarget.subject}
          message={reportTarget.message ? toReported(reportTarget.message) : null}
          nameFor={nameFor}
          handleFor={handleFor}
          transcript={transcript}
          unreadable={reportUnreadable}
          transcriptReady={
            !prefsKnown
              ? false
              : ready
              ? !!contents.data &&
                !contents.data.more &&
                !contents.isLoading &&
                !contents.isPlaceholderData &&
                !contents.isFetching
              : // Removed or ended, so nothing more can be read. Use the last
                // shown messages, if they were the complete chat.
                reportMessages.length > 0 && lastShown?.key === shownKey && !lastShown.more
          }
          onPickSubject={(d) => setReportTarget((t) => ({ ...t, subject: d }))}
          onBack={() => setView("messages")}
          onFinish={(what) => {
            setView("messages");
            setConfirm(what);
          }}
          onPrefsChanged={refreshPrefs}
          onMembersChanged={membersChanged}
        />
      ) : view === "people" ? (
        <ChatPeople
          did={session.did}
          space={space}
          owner={owner}
          canManage={canManage}
          authority={authorityOf(space)}
          participants={others}
          readers={readers}
          published={owner ? undefined : (published.data ?? undefined)}
          nameFor={nameFor}
          handleFor={handleFor}
          onBack={() => setView("messages")}
          onChanged={membersChanged}
        />
      ) : (
        <>
          {searchOpen && (
            <div className="flex h-[34px] shrink-0 items-center gap-2 border-b border-line px-3">
              <SearchIcon size={11} className="shrink-0 text-faint" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    closeSearch();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    if (e.shiftKey) newerMatch();
                    else olderMatch();
                  }
                }}
                placeholder="find in this chat"
                spellCheck={false}
                aria-label="Find in this chat"
                className="os-line-bare min-w-0 flex-1 text-[11px]"
              />
              <span className="shrink-0 font-mono text-[10px] text-faint">
                {query.trim()
                  ? matches.length
                    ? `${Math.min(matchPos, matches.length - 1) + 1} of ${matches.length}`
                    : "no matches"
                  : ""}
              </span>
              <button
                type="button"
                className="os-icon-btn"
                aria-label="Older match"
                title="Older match"
                disabled={matchPos >= matches.length - 1}
                onClick={olderMatch}
              >
                <BackIcon size={12} className="rotate-90" />
              </button>
              <button
                type="button"
                className="os-icon-btn"
                aria-label="Newer match"
                title="Newer match"
                disabled={matchPos === 0}
                onClick={newerMatch}
              >
                <BackIcon size={12} className="-rotate-90" />
              </button>
              <button
                type="button"
                className="os-icon-btn"
                aria-label="Close find"
                title="Close find"
                onClick={closeSearch}
              >
                <CloseIcon size={11} />
              </button>
            </div>
          )}
          <div
            ref={attachList}
            onScroll={onScroll}
            className="relative min-h-0 flex-1 overflow-y-auto px-3 py-3"
          >
            {/* Show placeholders until the hidden list loads, or hidden messages would flash. */}
            {((loading && items.length === 0) || (prefsLoading && items.length > 0)) &&
              [0, 1, 2].map((i) => (
                <div
                  key={i}
                  className={`my-3 h-6 w-1/2 animate-pulse rounded-[10px] bg-panel ${i % 2 ? "ml-auto" : ""}`}
                />
              ))}
            {/* Skip if a writer failed to load, since their messages may exist. */}
            {!loading && items.length === 0 && !contents.data?.failures.length && (
              <p className="py-4 text-center text-[12.5px] text-mut">No messages yet.</p>
            )}
            {(start > 0 || olderToRead) && (
              <div className="flex justify-center pb-2">
                <button
                  type="button"
                  className="rounded-md px-2 py-1 font-mono text-[10.5px] text-mut hover:bg-hover hover:text-ink"
                  onClick={drawOlder}
                >
                  Older messages
                </button>
              </div>
            )}
            {!prefsLoading && drawn.map((it, i) => {
              const mine = it.author === session.did;
              const prev = i > 0 ? drawn[i - 1] : null;
              const next = i + 1 < drawn.length ? drawn[i + 1] : null;
              // Group consecutive messages by author. A gap over RUN_GAP_MS or a
              // new day starts a new group.
              const gapFrom = (a: Item, b: Item) =>
                a.date && b.date ? Math.abs(b.date.getTime() - a.date.getTime()) : Infinity;
              const newDay = !!it.date && (!prev?.date || !sameDay(prev.date, it.date));
              const nextNewDay = !!it.date && !!next?.date && !sameDay(it.date, next.date);
              const startsRun =
                !prev || newDay || prev.author !== it.author || gapFrom(prev, it) > RUN_GAP_MS;
              const endsRun =
                !next || nextNewDay || next.author !== it.author || gapFrom(it, next) > RUN_GAP_MS;
              const isNewLine = it.key === newLineKey;
              const local = it.local ?? [];
              const hasFiles = local.length > 0 || it.attachments.length > 0;
              // Emoji-only messages show large, without a bubble.
              const big = !hasFiles && !it.facets?.length && emojiOnly(emoticonsToEmoji(it.text));
              const reply = it.replyTo ? parseMessageUri(it.replyTo) : null;
              const original = reply ? (byKey.get(`${reply.author}/${reply.rkey}`) ?? null) : null;
              const isCurrent = currentMatch?.key === it.key;
              const hiddenHere = hiddenKeys.has(it.key);
              return (
                <Fragment key={it.key}>
                  {newDay && it.date && (
                    <div className="my-3 text-center font-mono text-[10px] text-faint">
                      {dayLabel(it.date)}
                    </div>
                  )}
                  {isNewLine && (
                    <div ref={newLineRef} className="my-3 flex items-center gap-2" role="separator">
                      <span className="h-px flex-1 bg-accent" aria-hidden />
                      <span className="font-mono text-[10px] text-accent">new messages</span>
                      <span className="h-px flex-1 bg-accent" aria-hidden />
                    </div>
                  )}
                  <div
                    ref={(el) => {
                      if (el) nodeFor.current.set(it.key, el);
                      else nodeFor.current.delete(it.key);
                    }}
                    className={`-mx-1 flex flex-col rounded-lg px-1 transition-colors duration-700 motion-reduce:transition-none ${
                      mine ? "items-end" : "items-start"
                    } ${i === 0 || newDay || isNewLine ? "" : startsRun ? "mt-3.5" : "mt-[3px]"} ${
                      flash === it.key ? "bg-accent-soft" : ""
                    }`}
                  >
                    {startsRun && !mine && (
                      <span className="identifier mb-1 max-w-full px-1 text-[9.5px] text-faint">
                        {handleFor(it.author)}
                      </span>
                    )}
                    {hiddenHere ? (
                      <div
                        className="flex items-center gap-2 px-1 py-0.5 font-mono text-[10px] text-faint"
                        onContextMenu={(e) => ctx.open(e, bubbleMenu(it))}
                      >
                        <span>You hid this message.</span>
                        <button
                          type="button"
                          className="os-link cursor-pointer"
                          onClick={() => reveal(it.key)}
                        >
                          show
                        </button>
                        <button
                          type="button"
                          className="os-link cursor-pointer"
                          disabled={!canWrite}
                          onClick={() => unhide(uriOf(it)!)}
                        >
                          unhide
                        </button>
                        <button
                          type="button"
                          className="os-icon-btn !p-1"
                          aria-label={`Actions for ${nameFor(it.author)}'s message`}
                          aria-haspopup="menu"
                          onClick={(e) => ctx.openFrom(e.currentTarget, bubbleMenu(it))}
                        >
                          <ChevronDownIcon size={11} />
                        </button>
                      </div>
                    ) : (
                      <>
                        {it.replyTo && (
                          <button
                            type="button"
                            className="mb-0.5 max-w-[85%] border-l-2 border-line px-2 text-left font-mono text-[10px] leading-snug text-faint [overflow-wrap:anywhere] enabled:cursor-pointer enabled:hover:text-mut"
                            disabled={!original}
                            onClick={() => original && jumpTo(original.key)}
                          >
                            {original
                              ? hiddenKeys.has(original.key)
                                ? `${nameOrYou(original.author)}: a message you hid`
                                : `${nameOrYou(original.author)}: ${describe(original)}`
                              : reply && unloaded(reply.author, reply.rkey)
                                ? `${nameOrYou(reply.author)}: a message that couldn't be loaded`
                                : "a message that is gone"}
                          </button>
                        )}
                        <div className={`group flex w-full items-center gap-1 ${mine ? "flex-row-reverse" : ""}`}>
                        <div
                          className={`max-w-[85%] ${
                            big
                              ? "px-1 py-0.5"
                              : mine
                                ? "rounded-[14px] rounded-br-[4px] border border-[var(--c-border)] bg-accent-soft px-3 py-1.5"
                                : "rounded-[14px] rounded-bl-[4px] border border-line bg-panel px-3 py-1.5"
                          } ${it.pending ? "opacity-60" : ""} ${isCurrent ? "ring-1 ring-accent" : ""}`}
                          title={it.date?.toLocaleString()}
                          onContextMenu={(e) => ctx.open(e, bubbleMenu(it))}
                        >
                          {(it.text || !hasFiles) && (
                            <MessageText
                              text={it.text}
                              facets={it.facets}
                              mine={mine}
                              big={big}
                              highlight={searchOpen ? query : undefined}
                              onOpenAt={openAt}
                              onOpenContact={openContact}
                            />
                          )}
                          {local.length > 0 ? (
                            <LocalAttachments files={local} afterText={!!it.text} />
                          ) : (
                            it.attachments.length > 0 &&
                            ready && (
                              <MessageAttachments
                                spaceUri={space}
                                author={it.author}
                                credential={ready.credential}
                                attachments={it.attachments}
                                trusted={mine || isContactDid(it.author)}
                                mine={mine}
                                afterText={!!it.text}
                              />
                            )
                          )}
                        </div>
                        <button
                          type="button"
                          className="os-icon-btn !p-1 shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                          aria-label={`Actions for ${mine ? "your" : `${nameFor(it.author)}'s`} message`}
                          aria-haspopup="menu"
                          onClick={(e) => ctx.openFrom(e.currentTarget, bubbleMenu(it))}
                        >
                          <ChevronDownIcon size={11} />
                        </button>
                        </div>
                      </>
                    )}
                    {(endsRun || it.pending || it.editedAt) && (
                      <span className="mt-1 flex gap-1.5 px-1 font-mono text-[9.5px] text-faint">
                        {(endsRun || it.pending) && (
                          <span>
                            {it.pending && !it.rkey ? "sending" : it.date ? relativeTime(it.date) : ""}
                          </span>
                        )}
                        {it.editedAt && (
                          <span title={`Edited ${new Date(it.editedAt).toLocaleString()}`}>edited</span>
                        )}
                      </span>
                    )}
                  </div>
                </Fragment>
              );
            })}
            {waitingOnPeer && (
              <p className="py-4 text-center font-mono text-[10px] text-faint [overflow-wrap:anywhere]">
                {/* Accepting an invite writes nothing to the space, so we only
                    know whether they've written. */}
                {silent.length === 1 && !group
                  ? "Nothing from them yet."
                  : `Nothing from ${silent.map(nameOrYou).join(", ")} yet.`}{" "}
                {canInvite && invite !== "sent" && (
                  <button
                    type="button"
                    className="os-link cursor-pointer"
                    disabled={invite === "sending"}
                    onClick={() => void reinvite()}
                  >
                    {invite === "sending" ? "sending invite" : "send the invite again"}
                  </button>
                )}
                {invite === "sent" && (
                  <span>Invite sent.</span>
                )}
              </p>
            )}
            {silencedHere.length > 0 && (
              <p className="py-2 text-center font-mono text-[10.5px] text-faint">
                {silencedHere.length} silenced
                <button type="button" className="os-link ml-2 cursor-pointer" onClick={() => setView("people")}>
                  people
                </button>
              </p>
            )}
            {contents.data && contents.data.refused > 0 && (
              <p className="py-2 text-center font-mono text-[10.5px] text-faint">
                {contents.data.refused} {contents.data.refused === 1 ? "message" : "messages"} too large to show
              </p>
            )}
            {prefsError != null && (
              <ErrorLine
                className="py-2 text-center"
                {...failure("Couldn't load your hidden messages.", prefsError)}
                onRetry={refreshPrefs}
              />
            )}
            {contents.error != null && (
              <ErrorLine
                className="py-2 text-center"
                {...failure("Couldn't load messages.", contents.error)}
                onRetry={refresh}
              />
            )}
            {contents.data && contents.data.failures.length > 0 && (
              <ErrorLine
                className="py-2 text-center"
                text={`Couldn't load messages from ${contents.data.failures.map((f) => handleFor(f.did)).join(", ")}.`}
                detail={contents.data.failures.map((f) => `${handleFor(f.did)}: ${f.message}`).join("\n")}
                onRetry={refresh}
              />
            )}
          </div>

          {/* Compose box, with the notice below it */}
          <div
            className="relative shrink-0 border-t border-line px-3 pb-2 pt-2.5"
            onDragOver={onDragOver}
            onDrop={onDrop}
          >
            {error && <ErrorLine className="mb-1.5" text={error.text} detail={error.detail} />}
            {confirmDelete && canWrite && (
              <div className="mb-1.5 flex items-center gap-2 font-mono text-[10.5px]">
                <span className="text-red">{pair ? "Delete for both of you?" : "Delete for everyone?"}</span>
                <button type="button" className="os-btn-danger !py-1" onClick={() => void removeMessage(confirmDelete)}>
                  Delete
                </button>
                <button type="button" className="os-btn-quiet !py-1" onClick={() => setConfirmDelete(null)}>
                  Cancel
                </button>
              </div>
            )}
            {!error && notice && <p className="mb-1.5 font-mono text-[10.5px] text-faint">{notice}</p>}
            {(editing || replyTo) && (
              <div className="mb-1.5 flex items-center gap-2 font-mono text-[10.5px] text-mut">
                {/* Full text, wrapped. A long message scrolls here instead of pushing the thread away. */}
                <span className="max-h-[4.5rem] min-w-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]">
                  {editing
                    ? "Editing"
                    : replyTo &&
                      `Replying to ${nameOrYou(replyTo.author)}: ${
                        !replyShown
                          ? "a message that is gone"
                          : replyHidden
                            ? "a message you hid"
                            : describe(replyShown)
                      }`}
                </span>
                <button
                  type="button"
                  className="os-icon-btn !p-0.5"
                  aria-label={editing ? "Cancel edit" : "Cancel reply"}
                  title={editing ? "Cancel edit" : "Cancel reply"}
                  onClick={() => (editing ? cancelEdit() : setReplyTo(null))}
                >
                  <CloseIcon size={11} />
                </button>
              </div>
            )}
            <div className="relative">
              {pickItems.length > 0 && (
                <ComposePicker items={pickItems} index={pickIdx} onPick={pick} onHover={setPickIdx} />
              )}
              <div className="rounded-lg border border-line bg-panel px-2.5 py-1.5 focus-within:border-[color-mix(in_srgb,var(--c)_55%,var(--line))]">
                {files.length > 0 && <ComposeFiles files={files} onRemove={removeFile} />}
                <div className="flex items-end gap-2">
                  <textarea
                    ref={composeRef}
                    value={draft}
                    rows={1}
                    onChange={(e) => {
                      setDraft(e.target.value);
                      setCaret(e.target.selectionStart ?? e.target.value.length);
                    }}
                    onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
                    onPaste={(e) => {
                      // Files on the clipboard are attached. Text pastes normally.
                      const pasted = Array.from(e.clipboardData.files);
                      if (pasted.length === 0) return;
                      e.preventDefault();
                      addFiles(pasted);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (pickItems.length > 0) {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setPickIdx((i) => (i + 1) % pickItems.length);
                          return;
                        }
                        if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setPickIdx((i) => (i - 1 + pickItems.length) % pickItems.length);
                          return;
                        }
                        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                          e.preventDefault();
                          pick(pickIdx);
                          return;
                        }
                        if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setDismissed(tokenId);
                          return;
                        }
                      }
                      if (e.key === "Escape") {
                        if (editing) {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelEdit();
                        } else if (replyTo) {
                          e.preventDefault();
                          e.stopPropagation();
                          setReplyTo(null);
                        }
                        return;
                      }
                      if (e.key !== "Enter" || e.shiftKey) return;
                      e.preventDefault();
                      void send();
                    }}
                    placeholder={!canWrite ? "Read only" : silencedMe ? "You can't write in this chat" : "Write a message"}
                    aria-label="Message"
                    spellCheck
                    disabled={!ready || !canWrite || silencedMe}
                    className="os-line-bare min-h-0 w-full resize-none py-1 text-[13px] leading-[1.5]"
                  />
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      addFiles(Array.from(e.target.files ?? []));
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    className="os-icon-btn h-7 w-7 shrink-0 !p-0 disabled:cursor-default disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-faint"
                    aria-label="Attach files"
                    title="Attach files"
                    disabled={!ready || !canUpload || silencedMe || !!editing}
                    onClick={() => fileInput.current?.click()}
                  >
                    <PaperclipIcon size={13} />
                  </button>
                  <button
                    type="button"
                    /* One text line tall, so it stays level with the last line as the box grows. */
                    className="os-btn h-7 shrink-0 !py-0"
                    disabled={!ready || !canWrite || silencedMe || !(draft.trim() || (files.length > 0 && !editing))}
                    onClick={() => void send()}
                  >
                    {editing ? "save" : "send"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </>
      )}
      {ctx.element}
    </OsWindowFrame>
  );
}
