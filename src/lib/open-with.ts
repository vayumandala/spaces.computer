"use client";

/**
 * File associations. A record whose collection belongs to one of the
 * desktop's apps opens in that app. Anything else opens in a record window.
 * "Open as record" in the folder menu always opens the raw record.
 */

import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import { normalizeSpaceUri, parseAtIdentifier } from "@/lib/spaces/uri";
import {
  BOOKMARK_COLLECTION,
  CIRCLE_COLLECTION,
  CONTACT_COLLECTION,
  CONVERSATION_COLLECTION,
  EVENT_COLLECTION,
  FILE_COLLECTION,
  INVITATION_COLLECTION,
  JOURNAL_COLLECTION,
  MOUNT_COLLECTION,
  NOTE_COLLECTION,
  TASK_COLLECTION,
  homeSpaceUri,
} from "@/lib/spaces/home";
import { listMounts, mountedSpaceOf, sharedSpaceOf } from "@/lib/spaces/shared";
import { CHAT_TYPE, MESSAGE_COLLECTION, listConversations } from "@/lib/spaces/chat";
import { useWindows } from "@/stores/windows";
import { useAuthStore } from "@/stores/auth";
import { PEBBLE_NOTE_COLLECTION } from "@/lib/spaces/notes";
import { plainLabel } from "@/lib/plain-text";

/** Whether `me` is still signed in, so a late result does not open a window for another account. */
const stillSignedIn = (me: string) => useAuthStore.getState().activeSessionDid === me;

/**
 * Opens a record from a shared calendar or list in its app if the space is
 * that kind and in my shared spaces list. Otherwise opens it as a record.
 * The list is read from my home space, so this is async.
 */
function openInShared(
  spaceUri: string,
  kind: "calendar" | "list",
  me: string | null,
  plain: () => void,
  open: () => void,
): void {
  if (!me || sharedSpaceOf(spaceUri)?.kind !== kind) return plain();
  void listMounts(me)
    .then((mounts) => {
      if (!stillSignedIn(me)) return;
      if (mounts.some((m) => m.space === spaceUri)) open();
      else plain();
    })
    .catch(() => {
      if (stillSignedIn(me)) plain();
    });
}

/** The app that opens records of this collection, or null. */
export function appFor(
  collection: string,
): "notes" | "journal" | "calendar" | "tasks" | "bookmarks" | "contacts" | "chat" | "file" | "invites" | "shared" | null {
  if (collection === NOTE_COLLECTION || collection === PEBBLE_NOTE_COLLECTION) return "notes";
  if (collection === JOURNAL_COLLECTION) return "journal";
  if (collection === EVENT_COLLECTION) return "calendar";
  if (collection === TASK_COLLECTION) return "tasks";
  if (collection === BOOKMARK_COLLECTION) return "bookmarks";
  if (collection === CONTACT_COLLECTION || collection === CIRCLE_COLLECTION) return "contacts";
  if (collection === INVITATION_COLLECTION) return "invites";
  if (collection === MOUNT_COLLECTION) return "shared";
  if (collection === CONVERSATION_COLLECTION || collection === MESSAGE_COLLECTION) return "chat";
  if (collection === FILE_COLLECTION) return "file";
  return null;
}

/**
 * Opens a record in its app. `me` is the signed-in DID. Personal apps only
 * open that account's records. Notes also opens Pebble notes in other
 * spaces. Other records use the generic viewer.
 */
export function openRecordWithApp(
  spaceUri: string,
  record: SpaceRecord,
  me: string | null,
): void {
  const w = useWindows.getState();
  const value = (record.value ?? {}) as Record<string, unknown>;
  const plain = () => w.openRecord(spaceUri, record.author, record.collection, record.rkey);
  // Home app records must be in my home space. Pebble notes are passed to
  // Notes with their full source location.
  const inMyHome = !!me && record.author === me && spaceUri === homeSpaceUri(me);

  switch (appFor(record.collection)) {
    case "notes":
      if (!me || record.author !== me || (!inMyHome && record.collection !== PEBBLE_NOTE_COLLECTION)) return plain();
      return w.openNotes({ spaceUri, author: record.author, collection: record.collection, rkey: record.rkey });
    case "tasks":
      if (inMyHome) return w.openTasks(record.rkey);
      // A task in a shared list I belong to opens in that list.
      return openInShared(spaceUri, "list", me, plain, () =>
        w.openTasks(record.rkey, { space: spaceUri, author: record.author }),
      );
    case "journal":
      if (!inMyHome) return plain();
      return w.openJournal(record.rkey);
    case "calendar":
      if (inMyHome) return w.openCalendar(record.rkey);
      // An event in a shared calendar I belong to opens in that calendar.
      return openInShared(spaceUri, "calendar", me, plain, () =>
        w.openCalendar(record.rkey, { space: spaceUri, author: record.author }),
      );
    case "bookmarks":
      if (!inMyHome) return plain();
      return w.openBookmarks(record.rkey);
    case "contacts":
      if (!inMyHome) return plain();
      // Circles are selected by record key, contacts by DID.
      if (record.collection === CIRCLE_COLLECTION) return w.openContacts(record.rkey);
      return w.openContacts(typeof value.subject === "string" ? value.subject : record.rkey);
    case "invites":
      if (!inMyHome) return plain();
      return w.openInvites();
    case "shared": {
      // A shared space I belong to opens in its app.
      if (!inMyHome) return plain();
      const shared = typeof value.space === "string" ? mountedSpaceOf(value.space) : null;
      if (shared?.kind === "calendar") return w.openCalendar(undefined, { space: shared.uri });
      if (shared?.kind === "list") return w.openTasks(undefined, { space: shared.uri });
      if (shared?.kind === "folder") return w.openSharedFolder(shared.uri, typeof value.name === "string" ? plainLabel(value.name) || undefined : undefined);
      if (shared?.kind === "space") return w.openSpace(shared.uri);
      return plain();
    }
    case "file": {
      const file = value.file as { mimeType?: string } | undefined;
      const name = typeof value.name === "string" && plainLabel(value.name) ? plainLabel(value.name) : record.rkey;
      if (!file) return plain();
      return w.openFile(spaceUri, record.author, record.rkey, name);
    }
    case "chat": {
      if (record.collection === CONVERSATION_COLLECTION) {
        // My conversation record in my home opens the chat. Any other
        // conversation record opens as a record.
        if (!inMyHome) return plain();
        if (typeof value.space !== "string" || typeof value.peer !== "string") return plain();
        return w.openChat(normalizeSpaceUri(value.space), value.peer);
      }
      // A message. Its space is the chat, and the peer is whichever of the
      // space owner and the author is not me.
      const parsed = parseAtIdentifier(spaceUri);
      if (parsed.kind !== "space" || parsed.spaceType !== CHAT_TYPE || !me) return plain();
      const authority = parsed.authority.raw;
      const peer = authority !== me ? authority : record.author !== me ? record.author : null;
      if (peer) return w.openChat(spaceUri, peer);
      // My own message in my own chat has no peer, so look it up in my
      // conversation records.
      void listConversations(me)
        .then((list) => {
          if (!stillSignedIn(me)) return;
          const c = list.find((x) => x.space === spaceUri);
          if (c) w.openChat(spaceUri, c.peer);
          else plain();
        })
        .catch(() => {
          if (stillSignedIn(me)) plain();
        });
      return;
    }
    default:
      return plain();
  }
}
