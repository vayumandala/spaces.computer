"use client";

/**
 * Each conversation is a computer.spaces.chat space, owned by the person who
 * started it, with the other person as its only member. Messages are
 * computer.spaces.message records in the writer's repo in that space. Your
 * home space lists your chats as computer.spaces.conversation records.
 */

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { useSpaceAccess, useSpaceContents } from "@/lib/hooks/use-spaces";
import {
  createSpace,
  createSpaceRecord,
  putSpaceRecord,
  deleteSpace,
  deleteSpaceRecord,
  describeSpace,
  interpretMintFailure,
  listMembers,
  listPublishedMembers,
  putMember,
  readNewestRecords,
  readRepoRecords,
  uploadBlob,
  type UploadedBlobRef,
} from "./client";
import {
  forgetSpaceCredential,
  getSpaceCredential,
  type SessionFetch,
  type SpaceCredential,
} from "./credential";
import { Refusal, XrpcError, isRepoAbsent } from "./errors";
import { deleteHalfMade } from "./half-made";
import { CONVERSATION_COLLECTION, homeSpaceUri, withHomeSpace } from "./home";
import { isRemovedChat, readPreferences, removeChat, restoreChat } from "./preferences";
import { sendInvite, sendRoster } from "./live";
import type { Facet } from "./facets";
import { dateToTid, plausibleRev, recordDate, REV_SKEW_MS, tidToDate } from "./tid";
import { formatSpaceUri, parseAtIdentifier, spaceAuthority } from "./uri";
import { plainLabel } from "@/lib/plain-text";

export const CHAT_TYPE = "computer.spaces.chat";
export const MESSAGE_COLLECTION = "computer.spaces.message";

export interface Conversation {
  rkey: string;
  space: string;
  peer: string;
  createdAt: string;
  /** The newest message rev you have seen. Anything newer is unread. */
  readUpTo?: string;
}

/** The DID that owns a space. */
export function authorityOf(space: string): string {
  return spaceAuthority(space);
}

/** The rkey from the URI a write returns. */
function rkeyOf(uri: string | undefined): string {
  const rkey = uri?.split("/").pop();
  if (!rkey) throw new XrpcError(502, "InvalidResponse", "The write response had no record URI");
  return rkey;
}

async function requireSessionFetch(did: string): Promise<SessionFetch> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  return f;
}

/** Parses a chat space URI. Returns null for anything else. */
function chatSpaceOf(space: string): { uri: string; authority: string; skey: string } | null {
  const parsed = parseAtIdentifier(space);
  if (parsed.kind !== "space" || parsed.spaceType !== CHAT_TYPE) return null;
  return { uri: parsed.uri, authority: parsed.authority.raw, skey: parsed.skey };
}

// ---- conversations: the home space's list of chats ------------------------

/**
 * Reads a conversation record. Returns null unless it names a chat space
 * and a DID, so a bad record doesn't become a window that can't open.
 */
export function conversationFromRecord(r: {
  rkey: string;
  value: unknown;
}): Conversation | null {
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<
    string,
    unknown
  >;
  if (typeof v.space !== "string" || typeof v.peer !== "string") return null;
  const chat = chatSpaceOf(v.space);
  if (!chat) return null;
  if (!v.peer.startsWith("did:")) return null;
  const createdAt =
    typeof v.createdAt === "string"
      ? v.createdAt
      : (tidToDate(r.rkey)?.toISOString() ?? "");
  return {
    rkey: r.rkey,
    space: chat.uri,
    peer: v.peer,
    createdAt,
    ...(typeof v.readUpTo === "string" && v.readUpTo ? { readUpTo: v.readUpTo } : {}),
  };
}

/**
 * Saves read position by rewriting the conversation record with the newest
 * rev seen. It is stored privately in your home space and is not sent as a
 * read receipt.
 */
export async function markRead(did: string, c: Conversation, readUpTo: string): Promise<void> {
  if (c.readUpTo && c.readUpTo >= readUpTo) return;
  const f = await requireSessionFetch(did);
  await putSpaceRecord(f, {
    space: homeSpaceUri(did),
    repo: did,
    collection: CONVERSATION_COLLECTION,
    rkey: c.rkey,
    record: {
      $type: CONVERSATION_COLLECTION,
      space: c.space,
      peer: c.peer,
      createdAt: c.createdAt,
      readUpTo,
    },
  });
}

const newestFirst = (a: Conversation, b: Conversation) => b.rkey.localeCompare(a.rkey);

/**
 * Reads the conversations in the home space directly from the repo, for
 * code outside React. useConversations returns the same list.
 */
export async function listConversations(did: string): Promise<Conversation[]> {
  const f = await requireSessionFetch(did);
  const home = homeSpaceUri(did);
  let credential: SpaceCredential;
  try {
    credential = await getSpaceCredential(did, f, home);
  } catch (e) {
    // No home space yet means no chats.
    if (interpretMintFailure(e) === "absent") return [];
    throw e;
  }
  const identity = await resolveIdentity(did);
  if (!identity?.pds) {
    throw new XrpcError(502, "ServiceNotResolvable", `No PDS for ${did}`);
  }
  let records;
  try {
    records = (await readRepoRecords(credential.fetch, identity.pds, { space: home, repo: did }))
      .records;
  } catch (e) {
    // A credential minted before the home space was deleted elsewhere
    // still looks valid. Only the read reveals it.
    if (interpretMintFailure(e) !== "absent") throw e;
    forgetSpaceCredential(did, home);
    return [];
  }
  return records
    .filter((r) => r.collection === CONVERSATION_COLLECTION)
    .map(conversationFromRecord)
    .filter((c): c is Conversation => c !== null)
    .sort(newestFirst);
}

/** Chats from the home space, newest first, plus the query state. */
export function useConversations(): {
  conversations: Conversation[];
  isLoading: boolean;
  error: unknown;
  refresh: () => void;
} {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const home = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(home);
  const contents = useSpaceContents(home, access.data);

  const conversations = useMemo(
    () =>
      (contents.data?.records ?? [])
        .filter(
          (r) => r.collection === CONVERSATION_COLLECTION && r.author === session?.did,
        )
        .map(conversationFromRecord)
        .filter((c): c is Conversation => c !== null)
        .sort(newestFirst),
    [contents.data?.records, session?.did],
  );

  // A missing home space means an empty list.
  const accessError =
    access.data &&
    access.data.state !== "ready" &&
    access.data.state !== "absent" &&
    access.data.state !== "no-session"
      ? access.data.error
      : null;

  // Contents are read from the writers access lists. The first chat can
  // create the home space, and a home that already exists has no writers
  // before my first record in it. So access is refetched too until it
  // lists me.
  const ready = access.data?.state === "ready" && access.data.repos.some((r) => r.did === session?.did);
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
        q.queryKey[0] === "my-spaces" ||
        (!ready && q.queryKey[0] === "space-access" && q.queryKey[2] === home),
    });
  }, [queryClient, home, ready]);

  return {
    conversations,
    isLoading: access.isLoading || contents.isLoading,
    error: access.error ?? contents.error ?? accessError,
    refresh,
  };
}

/**
 * The record key is built from the space key and its owner, so rooms with
 * the same key under different owners get separate records. Lists match on
 * the space URI, not the key, so older keys still work.
 */
export function conversationKey(space: string): string {
  const chat = chatSpaceOf(space);
  if (!chat) return dateToTid(new Date());
  return pointerKey(chat.authority, chat.skey);
}

/**
 * The record key for a home record that points at a space (a shared
 * calendar or list, or a pending invite). Same shape as a chat's, with the
 * last segment of the space type before the space key, so a calendar and a
 * list with the same key and owner don't collide.
 */
export function spacePointerKey(space: string): string {
  const parsed = parseAtIdentifier(space);
  if (parsed.kind !== "space") return dateToTid(new Date());
  const kind = parsed.spaceType.split(".").pop() ?? "space";
  return pointerKey(parsed.authority.raw, `${kind}.${parsed.skey}`);
}

/**
 * Builds a record key from a key and its owner's DID: the key, a dot, then
 * the DID without its method. Both parts are escaped, and shortened with a
 * digest if over the record-key limit. Used wherever there must be one
 * record per (owner, key), such as an RSVP to someone's event.
 */
export function pointerKey(authority: string, skey: string): string {
  // The owner part is kept whole unless it is a very long did:web, which
  // becomes a prefix plus a digest. A long room key is shortened to fit.
  // Characters not allowed in a record key are escaped.
  const ownerFull = rkeySafe(authority.replace(/^did:(plc|web):/, ""));
  const owner =
    ownerFull.length <= MAX_OWNER_PART
      ? ownerFull
      : `${ownerFull.slice(0, MAX_OWNER_PART - 9)}~${fnv1a(authority)}`;
  const safe = rkeySafe(skey);
  const roomMax = Math.max(1, 512 - owner.length - 1);
  if (safe.length <= roomMax) return `${safe}.${owner}`;
  // Shorten and append a digest of the full key, so two long keys with the
  // same prefix don't collide.
  const tail = `~${fnv1a(skey)}`;
  return `${safe.slice(0, Math.max(1, roomMax - tail.length))}${tail}.${owner}`;
}

/** Max length of the owner part of a pointer key before it is shortened. */
const MAX_OWNER_PART = 200;

/** A short, stable digest (FNV-1a, 32-bit, hex) of a string. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (const ch of s) {
    for (const byte of new TextEncoder().encode(ch)) {
      h ^= byte;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Escapes a string for use in a record key. Allowed characters are kept
 * and anything else (including ~) becomes ~hex~. The mapping is one to
 * one, so different inputs never produce the same output.
 */
export function rkeySafe(s: string): string {
  let out = "";
  for (const ch of s) {
    if (/[A-Za-z0-9._:-]/.test(ch)) out += ch;
    else out += `~${ch.codePointAt(0)!.toString(16)}~`;
  }
  return out;
}

/** Writes the conversation record without checking for an existing one. */
async function writeConversation(did: string, space: string, peer: string): Promise<string> {
  const rkey = conversationKey(space);
  await withHomeSpace(did, ({ fetch: f, space: home }) =>
    putSpaceRecord(f, {
      space: home,
      repo: did,
      collection: CONVERSATION_COLLECTION,
      rkey,
      record: {
        $type: CONVERSATION_COLLECTION,
        space,
        peer,
        createdAt: new Date().toISOString(),
      },
    }),
  );
  return rkey;
}

/** Error name for a chat not listed because preferences couldn't be read. Retryable. */
export const PREFERENCES_UNREADABLE = "PreferencesUnreadable";

/**
 * Adds a chat to the home space's list once and returns the record's rkey,
 * existing or new. A caller that just read the list passes `check: false`
 * to skip the read. The key comes from the room, so a second write of the
 * same chat lands on the same record anyway.
 */
export async function rememberConversation(
  did: string,
  space: string,
  peer: string,
  opts: { check?: boolean; restore?: boolean } = {},
): Promise<string> {
  // Accepting a chat clears its removed mark. Listing a chat found only
  // among the account's spaces (restore: false) keeps the mark, and reads it
  // fresh since it may have changed. If it can't be read, nothing is listed.
  if (opts.restore !== false) await restoreChat(did, space).catch(() => {});
  else {
    const prefs = await readPreferences(did).catch(() => null);
    if (!prefs) throw new XrpcError(503, PREFERENCES_UNREADABLE, "Couldn't load chat preferences.");
    if (isRemovedChat(prefs, space)) throw new Refusal("This chat was removed.");
  }
  if (opts.check !== false) {
    const existing = (await listConversations(did)).find((c) => c.space === space);
    if (existing) return existing.rkey;
  }
  return writeConversation(did, space, peer);
}

/**
 * Listeners for chats removed from the list. The invite handler keeps a
 * set of listed chats while processing a batch. A chat removed meanwhile
 * must leave that set too, or its next invite would be treated as a nudge
 * and the chat lost.
 */
const forgottenListeners = new Set<(did: string, space: string, done: Promise<void>) => void>();
/**
 * `done` settles when the record is deleted (or the attempt ends). Until
 * then the chat's listed state is unknown.
 */
export function onConversationForgotten(
  fn: (did: string, space: string, done: Promise<void>) => void,
): () => void {
  forgottenListeners.add(fn);
  return () => forgottenListeners.delete(fn);
}

/** Removes a chat from the home space's list. For chats that no longer exist. */
export async function forgetConversation(did: string, space: string): Promise<void> {
  const done = (async () => {
    // Mark it removed before deleting the record so nothing lists it again
    // in between (it stays among the account's spaces while any of its
    // messages exist). Best effort: if the preferences list is full, the
    // chat is still unlisted.
    await removeChat(did, space).catch(() => {});
    const mine = (await listConversations(did)).filter((c) => c.space === space);
    if (mine.length === 0) return;
    const f = await requireSessionFetch(did);
    const home = homeSpaceUri(did);
    for (const c of mine) {
      await deleteSpaceRecord(f, {
        space: home,
        repo: did,
        collection: CONVERSATION_COLLECTION,
        rkey: c.rkey,
      });
    }
  })();
  for (const fn of forgottenListeners) fn(did, space, done.catch(() => {}));
  await done;
}

// ---- the chat space itself -------------------------------------------------

/**
 * True when the member list is only me and peer, as readers or writers.
 * A row with missing or invalid flags counts as another member.
 */
export function isOneToOne(
  members: { did: string; read: boolean; write: boolean; flagsKnown?: boolean }[],
  me: string,
  peer: string,
): boolean {
  const others = new Set(
    members.filter((m) => m.read || m.write || m.flagsKnown === false).map((m) => m.did),
  );
  others.delete(me);
  return others.size === 1 && others.has(peer);
}

/**
 * True when the space's current policy limits reads to members. Returns
 * null when the server refuses to return the policy. Other failures throw,
 * since creating a duplicate chat would be the wrong fallback.
 */
async function membersOnly(
  fetchImpl: Parameters<typeof describeSpace>[0],
  host: string | null,
  space: string,
): Promise<boolean | null> {
  try {
    const { config } = await describeSpace(fetchImpl, host, space);
    return config.kind === "member" && config.policy === "member-list";
  } catch (e) {
    // 429 means the server is busy, not a refusal.
    if (e instanceof XrpcError && e.status >= 400 && e.status < 500 && e.status !== 429) return null;
    throw e;
  }
}

/**
 * Starts a chat and invites the peer, or reuses an existing one-to-one chat
 * whose policy limits reads to members. Returns the chat space URI. Callers
 * that send their own invite pass `invite: false`.
 */
export async function startChat(
  did: string,
  peer: string,
  opts: { invite?: boolean } = {},
): Promise<string> {
  if (peer === did) {
    throw new Refusal("That is your own account.");
  }
  const f = await requireSessionFetch(did);

  // Prefer an existing chat with them, if I still have access and it is
  // only the two of us. Check mine first, since I can read its full member
  // list. Use theirs only if its member list is published and lists just
  // me. Without that list, readers who never wrote are unknown.
  const withThem = (await listConversations(did)).filter((c) => c.peer === peer);
  const mine = withThem.filter((c) => authorityOf(c.space) === did);
  // Only rooms the peer owns. A room owned by a third account is readable
  // by that account regardless of its member list.
  const theirs = withThem.filter((c) => authorityOf(c.space) === peer);
  for (const c of [...mine, ...theirs]) {
    forgetSpaceCredential(did, c.space);
    try {
      const credential = await getSpaceCredential(did, f, c.space);
      if (authorityOf(c.space) === did) {
        // Count readers too, since a member who hasn't written can still read.
        const members: { did: string; read: boolean; write: boolean }[] = [];
        // Don't reuse the room if the list is incomplete (page cap hit with a
        // cursor left), since an unread page may hold another reader.
        let complete = false;
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const out = await listMembers(f, { space: c.space, limit: 100, cursor });
          members.push(...out.members);
          if (!out.cursor) {
            complete = true;
            break;
          }
          cursor = out.cursor;
        }
        if (!complete || !isOneToOne(members, did, peer)) continue;
        // The peer must have read access.
        if (!members.some((m) => m.did === peer && m.read)) continue;
        if ((await membersOnly(f, null, c.space)) === true) return c.space;
        continue;
      }
      // Their room: use the published member list.
      const identity = await resolveIdentity(authorityOf(c.space));
      if (!identity?.spaceHost) continue;
      let published: Awaited<ReturnType<typeof listPublishedMembers>>;
      try {
        published = await listPublishedMembers(credential.fetch, identity.spaceHost, {
          space: c.space,
          authority: authorityOf(c.space),
        });
      } catch (e) {
        // Skip the room if the list is too long or malformed. Other errors
        // are server failures and go to the catch below.
        const notAList =
          e instanceof XrpcError &&
          (e.error === "MemberListTooLong" || e.error === "MalformedResponse" || e.error === "InvalidResponse");
        if (!notAList) throw e;
        continue;
      }
      if (!published?.some((m) => m.did === did && m.read)) continue;
      if (!isOneToOne([...published, { did: peer, read: true, write: true }], did, peer)) continue;
      // The member list doesn't show whether the space is public. If the
      // policy can't be read, treat it as possibly public and make a new chat.
      if ((await membersOnly(credential.fetch, identity.spaceHost, c.space)) === true) return c.space;
    } catch (e) {
      // Skip a chat that is gone or closed to us. Rethrow server errors
      // (5xx, 429) and unknown failures, whatever their error name, since a
      // duplicate chat is the wrong fallback.
      if (e instanceof XrpcError && (e.status >= 500 || e.status === 429)) throw e;
      if (interpretMintFailure(e) === "unknown") throw e;
    }
  }

  // The chat lexicon keys spaces by TID, so the server picks the key.
  // Members are published so everyone in the chat can see who is in it.
  const created = await createSpace(f, {
    type: CHAT_TYPE,
    policy: { kind: "members", publishMembers: true },
  });
  const chat = created.uri ? chatSpaceOf(created.uri) : null;
  if (!chat) {
    throw new XrpcError(502, "InvalidResponse", "The create response had no space URI");
  }
  try {
    await putMember(f, { space: chat.uri, did: peer, read: true, write: true });
  } catch (e) {
    // Delete the space, or each retry would leave an empty one behind.
    await deleteHalfMade(did, f, chat.uri);
    throw e;
  }
  try {
    await writeConversation(did, chat.uri, peer);
  } catch (e) {
    // Without the list entry I can't find the chat again and the peer was
    // never invited, so each retry would leave one behind. Delete only when
    // the server rejected the write (4xx other than 429). If the record may
    // have been written, it must not point at a deleted chat.
    if (e instanceof XrpcError && e.status >= 400 && e.status < 500 && e.status !== 429) {
      await deleteHalfMade(did, f, chat.uri);
    }
    throw e;
  }
  void sendRoster(did, chat.uri, [peer]);
  if (opts.invite !== false) {
    try {
      await sendInvite(did, peer, chat.uri);
    } catch {
      // The chat exists either way. The window shows it as not yet opened.
    }
  }
  return chat.uri;
}

/**
 * Accepts another person's chat space from an invite or link. It is listed
 * only after a space credential is minted. Returns the peer and space.
 */
export async function acceptChatSpace(
  did: string,
  space: string,
  opts: { restore?: boolean } = {},
): Promise<{ peer: string; space: string }> {
  const chat = chatSpaceOf(space);
  if (!chat) throw new Refusal("This isn't a chat.");
  const f = await requireSessionFetch(did);
  let peer = chat.authority;
  let uri = chat.uri;
  if (!peer.startsWith("did:")) {
    // A link may use the owner's handle. The conversation record, its key
    // and the live registration all need the DID.
    const identity = await resolveIdentity(peer);
    if (!identity?.did) throw new Refusal(`No account found for ${peer}.`);
    peer = identity.did;
    uri = formatSpaceUri(peer, CHAT_TYPE, chat.skey);
  }
  // An old link may point to a chat the owner has since removed us from.
  await getSpaceCredential(did, f, uri, { maxAgeMs: 0 });
  if (peer === did) {
    // My own chat opened by link. The peer is its only other member.
    const known = (await listConversations(did)).find((c) => c.space === uri);
    if (known) return { peer: known.peer, space: uri };
    const out = await listMembers(f, { space: uri, limit: 2 });
    const member = out.members.find((m) => m.did !== did);
    if (!member) throw new Refusal("This chat has no other members.");
    peer = member.did;
  }
  await rememberConversation(did, uri, peer, { restore: opts.restore });
  return { peer, space: uri };
}

/**
 * A message URI in the form replyTo uses:
 * at:space/{authority}/computer.spaces.chat/{key}/{writer}/computer.spaces.message/{rkey}.
 */
export function messageUri(space: string, author: string, rkey: string): string {
  return `${space}/${author}/${MESSAGE_COLLECTION}/${rkey}`;
}

/** Parses a message URI. Returns null for anything else. */
export function parseMessageUri(
  uri: string,
): { space: string; author: string; rkey: string } | null {
  const parsed = parseAtIdentifier(uri);
  if (parsed.kind !== "space-record") return null;
  if (parsed.spaceType !== CHAT_TYPE || parsed.collection !== MESSAGE_COLLECTION) return null;
  return { space: parsed.space, author: parsed.author.raw, rkey: parsed.rkey };
}

/** A file sent with a message, as the lexicon's #attachment. */
export interface Attachment {
  file: UploadedBlobRef;
  /** The filename. */
  name?: string;
  /** Alt text. */
  alt?: string;
}

/** The lexicon's size limit per attachment. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;

export interface SendOptions {
  /** Links and mentions in the text, with UTF-8 byte offsets. */
  facets?: Facet[];
  /** The message this replies to, as a message URI (see messageUri). */
  replyTo?: string;
  /** Attached files, uploaded first with uploadAttachment. */
  attachments?: Attachment[];
  /**
   * Set when called inside the caller's own chatWrite for this chat (a send
   * with its uploads). Leaving already waits for that write.
   */
  admitted?: boolean;
  /**
   * Send time, kept the same across retries. With the text, it identifies a
   * send whose response was lost (see findSentMessage).
   */
  createdAt?: string;
}

/**
 * Uploads a file for a message to my PDS with uploadBlob. The message
 * record references the blob, and readers fetch it from my PDS with their
 * space credential (space getBlob).
 */
export async function uploadAttachment(did: string, file: File, alt?: string): Promise<Attachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Refusal(`${file.name || "The file"} is over 10 MB.`);
  }
  const f = await requireSessionFetch(did);
  const ref = await uploadBlob(f, file, file.type || "application/octet-stream");
  return {
    file: ref,
    ...(file.name ? { name: file.name.slice(0, 128) } : {}),
    ...(alt?.trim() ? { alt: alt.trim() } : {}),
  };
}

/** Reads attachments from a message value, skipping malformed ones. */
export function attachmentsOf(value: unknown): Attachment[] {
  const v = value as { attachments?: unknown } | null;
  if (!v || !Array.isArray(v.attachments)) return [];
  const out: Attachment[] = [];
  // Another member's record can list any number. Read at most MAX_ATTACHMENTS.
  for (const a of v.attachments.slice(0, MAX_ATTACHMENTS)) {
    const raw = (a as { file?: unknown })?.file as Partial<UploadedBlobRef> | undefined;
    if (!raw || typeof raw !== "object" || typeof raw.ref?.$link !== "string") continue;
    // Blob refs from other writers are untrusted. Fill in the fields the
    // renderer reads so a bad record can't break the thread.
    const file: UploadedBlobRef = {
      $type: "blob",
      ref: { $link: raw.ref.$link },
      mimeType: typeof raw.mimeType === "string" && raw.mimeType ? raw.mimeType : "application/octet-stream",
      size: typeof raw.size === "number" && Number.isFinite(raw.size) ? raw.size : 0,
    };
    const name = (a as { name?: unknown }).name;
    const alt = (a as { alt?: unknown }).alt;
    out.push({
      file,
      ...(typeof name === "string" && plainLabel(name) ? { name: plainLabel(name) } : {}),
      ...(typeof alt === "string" ? { alt } : {}),
    });
  }
  return out;
}

// ---- writes and leaving ----------------------------------------------------

const chatKey = (did: string, space: string) => `${did}\n${space}`;
/** In-flight writes per account and chat. */
const chatWrites = new Map<string, Set<Promise<unknown>>>();
/** Chats being left or ended, with a count of pending closes. New writes are refused. */
const closingChats = new Map<string, number>();

/**
 * Runs a write to a chat (a message, edit, delete, or a send with its
 * uploads). Refused once leaving or ending the chat has started. Leaving
 * waits for in-flight writes so none lands after it.
 */
export function chatWrite<T>(did: string, space: string, run: () => Promise<T>): Promise<T> {
  const key = chatKey(did, space);
  if (closingChats.has(key)) return Promise.reject(new Refusal("You left this chat."));
  const p = run();
  let set = chatWrites.get(key);
  if (!set) chatWrites.set(key, (set = new Set()));
  set.add(p);
  const done = () => {
    set.delete(p);
    if (set.size === 0 && chatWrites.get(key) === set) chatWrites.delete(key);
  };
  p.then(done, done);
  return p;
}

/**
 * Blocks new writes to a chat, waits for in-flight ones, then runs `fn`.
 * Writes are allowed again once it and any concurrent leave or end settle,
 * so a failed leave keeps the chat usable and a later re-invite works.
 */
async function closingChat<T>(did: string, space: string, fn: () => Promise<T>): Promise<T> {
  const key = chatKey(did, space);
  closingChats.set(key, (closingChats.get(key) ?? 0) + 1);
  try {
    for (let set = chatWrites.get(key); set && set.size > 0; set = chatWrites.get(key)) {
      await Promise.allSettled([...set]);
    }
    return await fn();
  } finally {
    // Stay closed while another leave or end is pending.
    const left = (closingChats.get(key) ?? 1) - 1;
    if (left > 0) closingChats.set(key, left);
    else closingChats.delete(key);
  }
}

/** computer.spaces.message's limits on text. */
export const MAX_MESSAGE_GRAPHEMES = 3000;
export const MAX_MESSAGE_BYTES = 10000;

/** True when text is over the lexicon's limits. Such messages are refused, not cut, so no text is lost. */
export function messageTooLong(text: string): boolean {
  return new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES || overGraphemes(text);
}

function overGraphemes(text: string): boolean {
  if (text.length <= MAX_MESSAGE_GRAPHEMES) return false;
  let n = 0;
  for (const _ of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (++n > MAX_MESSAGE_GRAPHEMES) return true;
  }
  return false;
}

/** The error for a message over a limit, or null when it fits. */
export function tooLongError(text: string): string | null {
  if (!messageTooLong(text)) return null;
  return overGraphemes(text)
    ? `Messages can be up to ${MAX_MESSAGE_GRAPHEMES.toLocaleString("en")} characters.`
    : `Messages can be up to ${MAX_MESSAGE_BYTES.toLocaleString("en")} bytes.`;
}

function assertMessageFits(text: string): void {
  const error = tooLongError(text);
  if (error) throw new Refusal(error);
}

/** Sends a message as a record in my repo inside the chat space. */
export async function sendMessage(
  did: string,
  space: string,
  text: string,
  opts: SendOptions = {},
): Promise<string> {
  assertMessageFits(text);
  const write = async () => {
    const f = await requireSessionFetch(did);
    const out = await createSpaceRecord(f, {
      space,
      repo: did,
      collection: MESSAGE_COLLECTION,
      record: {
        $type: MESSAGE_COLLECTION,
        text,
        createdAt: opts.createdAt ?? new Date().toISOString(),
        ...(opts.facets && opts.facets.length > 0 ? { facets: opts.facets } : {}),
        ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
        ...(opts.attachments && opts.attachments.length > 0
          ? { attachments: opts.attachments.slice(0, MAX_ATTACHMENTS) }
          : {}),
      },
    });
    return rkeyOf(out.uri);
  };
  return opts.admitted ? write() : chatWrite(did, space, write);
}

/**
 * True when a failed send may still have been written: no response, or a
 * server error. A 4xx means the write was rejected.
 */
export function mayHaveLanded(e: unknown): boolean {
  if (e instanceof Refusal) return false;
  if (e instanceof XrpcError) return e.status >= 500;
  return true;
}

/**
 * Finds my message in this chat with this exact send time and text among
 * my newest messages, and returns its key or null. A send that failed
 * without a response is checked here first, so a resend doesn't duplicate it.
 */
export async function findSentMessage(did: string, space: string, createdAt: string, text: string): Promise<string | null> {
  const f = await requireSessionFetch(did);
  const page = await readNewestRecords(f, null, { space, repo: did, collection: MESSAGE_COLLECTION, limit: 25 });
  const hit = page.records.find((r) => {
    const v = r.value as { createdAt?: unknown; text?: unknown } | null;
    return v?.createdAt === createdAt && v?.text === text;
  });
  return hit?.rkey ?? null;
}

/**
 * The record for an edited message: the original with new text and
 * editedAt. Unknown fields from other clients and createdAt are kept.
 */
export function editedMessageRecord(
  original: Record<string, unknown>,
  text: string,
  facets: Facet[] | undefined,
  createdAt: string,
  editedAt: string,
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    ...original,
    $type: MESSAGE_COLLECTION,
    text,
    createdAt,
    editedAt,
  };
  if (facets && facets.length > 0) record.facets = facets;
  else delete record.facets;
  return record;
}

/**
 * Edits one of my messages. The record is rewritten in place, keeping
 * createdAt, reply, attachments and other fields, with editedAt set to now.
 */
export async function editMessage(
  did: string,
  space: string,
  rkey: string,
  text: string,
  facets: Facet[] | undefined,
  original: { createdAt: string; value: Record<string, unknown> },
): Promise<void> {
  assertMessageFits(text);
  await chatWrite(did, space, async () => {
    const f = await requireSessionFetch(did);
    await putSpaceRecord(f, {
      space,
      repo: did,
      collection: MESSAGE_COLLECTION,
      rkey,
      record: editedMessageRecord(original.value, text, facets, original.createdAt, new Date().toISOString()),
    });
  });
}

/**
 * A message's send time. If createdAt is more than SENT_SKEW_MS from the
 * key's time, or is in the future, the key's time is used instead. Messages
 * with a non-TID key or no time at all sort first (0).
 */
export function sentAt(m: { rkey: string; rev?: string; value?: unknown }, now: number): number {
  if (!plausibleRev(m.rkey, now)) return 0;
  const keyAt = tidToDate(m.rkey)!.getTime();
  const t = recordDate(m)?.getTime();
  // No time also returns 0, so every message gets a number and the order is total.
  if (t === undefined) return 0;
  if (t <= now + REV_SKEW_MS && Math.abs(t - keyAt) <= SENT_SKEW_MS) return t;
  return keyAt;
}

/** Max difference between a message's createdAt and its key's time. */
export const SENT_SKEW_MS = 2 * 60_000;

/**
 * The latest sentAt any unlisted message from a writer can have, when
 * their messages have been listed newest key first down to `rkey` (every
 * unlisted one has a lower key). Infinity when `rkey` is not a TID.
 */
export function latestUnlisted(rkey: string, now: number): number {
  if (!plausibleRev(rkey, now)) return Infinity;
  return tidToDate(rkey)!.getTime() + SENT_SKEW_MS;
}

/**
 * Orders messages by send time (sentAt), not by last commit, so an edit
 * doesn't move a message. Ties break on the key, which edits don't change,
 * then the rev.
 */
export function compareMessages(
  a: { rkey: string; rev?: string; value?: unknown },
  b: { rkey: string; rev?: string; value?: unknown },
  now = Date.now(),
): number {
  const ta = sentAt(a, now);
  const tb = sentAt(b, now);
  if (ta !== tb) return ta - tb;
  return a.rkey.localeCompare(b.rkey) || (a.rev ?? "").localeCompare(b.rev ?? "");
}

/** Deletes one of my messages for both people. */
export async function deleteMessage(did: string, space: string, rkey: string): Promise<void> {
  await chatWrite(did, space, async () => {
    const f = await requireSessionFetch(did);
    await deleteSpaceRecord(f, { space, repo: did, collection: MESSAGE_COLLECTION, rkey });
  });
}

/**
 * Leaves a chat: deletes all my messages in it, then removes it from the
 * list. New writes are blocked and in-flight ones finish first, so a
 * message sent just before is deleted too. If the space is gone, only the
 * list entry is removed. Any other failure keeps the chat listed and throws.
 */
export async function leaveChat(did: string, space: string): Promise<void> {
  await closingChat(did, space, async () => {
    const f = await requireSessionFetch(did);
    let records: { collection: string; rkey: string }[] = [];
    try {
      // Read my own repo with my session, so my messages are still found if
      // the owner revoked my read access.
      records = (await readRepoRecords(f, null, { space, repo: did })).records;
    } catch (e) {
      // A missing space means nothing to delete. Any other failure means my
      // messages weren't found, so keep the conversation.
      if (!isRepoAbsent(e)) throw e;
    }
    for (const r of records) {
      if (r.collection !== MESSAGE_COLLECTION) continue;
      await deleteSpaceRecord(f, { space, repo: did, collection: r.collection, rkey: r.rkey });
    }
    await forgetConversation(did, space);
  });
}

/**
 * Ends a chat I own: deletes the space, including both people's messages,
 * then removes it from the list. In-flight writes finish first and new
 * ones are blocked.
 */
export async function endChat(did: string, space: string): Promise<void> {
  await closingChat(did, space, async () => {
    const f = await requireSessionFetch(did);
    try {
      await deleteSpace(f, space);
    } catch (e) {
      // Already deleted is fine.
      if (interpretMintFailure(e) !== "absent") throw e;
    }
    forgetSpaceCredential(did, space);
    await forgetConversation(did, space);
  });
}

// ---- export ----------------------------------------------------------------

/** `YYYY-MM-DD HH:mm` in the given zone (the viewer's by default). */
function stamp(date: Date, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "??";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/**
 * Exports a conversation as plain text, oldest first, one message per
 * line as `[YYYY-MM-DD HH:mm] @handle: text`, with continuation lines
 * indented. Writers with no known handle are shown by DID.
 */
export function exportConversation(
  messages: { author: string; rkey: string; rev?: string; value: unknown }[],
  handles: Record<string, string>,
  opts: { timeZone?: string } = {},
): string {
  const rows = messages
    .map((m) => ({ m, date: recordDate(m) }))
    .sort(
      (a, b) =>
        (a.date?.getTime() ?? 0) - (b.date?.getTime() ?? 0) ||
        a.m.rkey.localeCompare(b.m.rkey),
    );
  const lines = rows.map(({ m, date }) => {
    const v = (typeof m.value === "object" && m.value !== null ? m.value : {}) as {
      text?: unknown;
    };
    const text = typeof v.text === "string" ? v.text : "";
    const handle = handles[m.author];
    const who = handle && handle !== m.author ? `@${handle}` : m.author;
    const when = date ? stamp(date, opts.timeZone) : "unknown time";
    return `[${when}] ${who}: ${text.split("\n").join("\n    ")}`;
  });
  return lines.join("\n") + (lines.length ? "\n" : "");
}

/**
 * The index of the first message a chat window renders: the newest `page`
 * messages when `skip` is null, otherwise from `skip`, and at least `page`
 * messages when there are that many.
 */
export function firstDrawn(count: number, skip: number | null, page: number): number {
  return Math.max(0, Math.min(skip ?? Infinity, count - page));
}
