"use client";

/**
 * Contacts are computer.spaces.contact records in the home space, one per
 * person, keyed by the contact's DID and listed by createdAt.
 *
 * The handle is resolved when shown instead of stored, so contacts stay
 * correct when someone changes handles.
 */

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import {
  useSpaceAccess,
  useSpaceContents,
  type SpaceRecord,
} from "@/lib/hooks/use-spaces";
import { resolveIdentity } from "@/lib/identity/resolve";
import { getSpaceCredential } from "./credential";
import {
  createSpaceRecord,
  deleteSpaceRecord,
  editSpaceRecord,
  interpretMintFailure,
  getRecord,
  readRepoRecords,
} from "./client";
import { CONTACT_COLLECTION, homeReadError, homeSpaceUri, withHomeSpace } from "./home";
import { extraFields } from "./extra";
import { recordDate } from "./tid";
import { XrpcError } from "./errors";
import { plainLabel } from "@/lib/plain-text";

export interface Contact {
  rkey: string;
  subject: string;
  nickname?: string;
  note?: string;
  createdAt: string;
  cid?: string;
  /** Original wire value, including fields normalized for display. */
  storedValue?: Record<string, unknown>;
  /** Fields from other clients that this app doesn't read. Written back unchanged. */
  extra?: Record<string, unknown>;
}

/** The stored record. subject and createdAt are always set, the rest only when present. */
interface ContactValue {
  $type: string;
  subject: string;
  nickname?: string;
  note?: string;
  createdAt: string;
}

/** Trim, returning undefined for empty strings so the field is omitted. */
function clean(s: string | undefined): string | undefined {
  const t = s?.trim();
  return t ? t : undefined;
}

function contactRecord(contact: Omit<Contact, "rkey">): ContactValue {
  const nickname = clean(contact.nickname);
  const note = clean(contact.note);
  return {
    ...contact.extra,
    $type: CONTACT_COLLECTION,
    subject: contact.subject,
    ...(nickname ? { nickname } : {}),
    ...(note ? { note } : {}),
    createdAt: contact.createdAt,
  };
}

const CONTACT_FIELDS = ["$type", "subject", "nickname", "note", "createdAt"] as const;

export function contactFromRecord(
  r: Pick<SpaceRecord, "collection" | "rkey" | "value"> & Partial<Pick<SpaceRecord, "cid" | "rev">>,
): Contact | null {
  if (r.collection !== CONTACT_COLLECTION) return null;
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<
    string,
    unknown
  >;
  if (typeof v.subject !== "string" || !v.subject.startsWith("did:")) return null;
  const extra = extraFields(v, CONTACT_FIELDS);
  return {
    rkey: r.rkey,
    storedValue: v,
    ...(r.cid ? { cid: r.cid } : {}),
    subject: v.subject,
    ...(typeof v.nickname === "string" ? { nickname: plainLabel(v.nickname) } : {}),
    ...(typeof v.note === "string" ? { note: v.note } : {}),
    createdAt:
      typeof v.createdAt === "string"
        ? v.createdAt
        : (recordDate(r)?.toISOString() ?? ""),
    ...(extra ? { extra } : {}),
  };
}

/** Newest first by createdAt. Ties sort by rkey (the DID). */
export function sortContacts(contacts: Contact[]): Contact[] {
  return [...contacts].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || a.rkey.localeCompare(b.rkey),
  );
}

/**
 * Case-insensitive filter match on nickname, handle and DID. The caller
 * resolves the handle, which may be missing.
 */
export function matchesContact(contact: Contact, query: string, handle?: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    (contact.nickname ?? "").toLowerCase().includes(q) ||
    (handle ?? "").toLowerCase().includes(q) ||
    contact.subject.toLowerCase().includes(q)
  );
}

/** Contacts from the home space, newest first, plus the query state. */
export function useContacts(): {
  contacts: Contact[];
  isLoading: boolean;
  error: unknown;
  /** True when the list is complete: fully read, my own repo included, no errors. */
  ready: boolean;
  refresh: () => void;
} {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const space = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(space);
  const contents = useSpaceContents(space, access.data);

  const contacts = useMemo(() => {
    const mine: Contact[] = [];
    for (const r of contents.data?.records ?? []) {
      if (r.author !== session?.did) continue;
      const c = contactFromRecord(r);
      if (c) mine.push(c);
    }
    return sortContacts(mine);
  }, [contents.data?.records, session?.did]);

  // The first add creates the home space. The contents query stays off until
  // the access query sees the space, so refresh must re-run access too.
  // If the space is ready and lists my repo, only contents need re-reading.
  // Otherwise (no home yet, or I haven't written to it) the writer list is
  // stale as well.
  const ready =
    access.data?.state === "ready" && access.data.repos.some((r) => r.did === session?.did);
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === space) ||
        q.queryKey[0] === "my-spaces" ||
        (!ready && q.queryKey[0] === "space-access" && q.queryKey[2] === space),
    });
  }, [queryClient, space, ready]);

  // No home space yet is the normal first state, not an error. Failing to
  // read my own records is an error, because the empty list would be wrong.
  const loadError = homeReadError(session?.did, access, contents);
  return {
    contacts,
    isLoading: access.isLoading || contents.isLoading,
    error: loadError,
    // No home space yet means no contacts, which is a complete list.
    ready:
      !access.isLoading &&
      !contents.isLoading &&
      !loadError &&
      (access.data?.state === "ready" ? !!contents.data : access.data?.state === "absent"),
    refresh,
  };
}

/**
 * Read contacts directly from the home repo, for code outside React that
 * can't use the query cache. Returns [] if there is no home space yet.
 */
export async function listContacts(did: string): Promise<Contact[]> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const home = homeSpaceUri(did);
  let credential;
  try {
    credential = await getSpaceCredential(did, f, home);
  } catch (e) {
    if (interpretMintFailure(e) === "absent") return [];
    throw e;
  }
  const identity = await resolveIdentity(did);
  if (!identity?.pds) {
    throw new XrpcError(502, "ServiceNotResolvable", `No PDS for ${did}`);
  }
  const out = await readRepoRecords(credential.fetch, identity.pds, {
    space: home,
    repo: did,
  });
  const contacts: Contact[] = [];
  for (const r of out.records) {
    const c = contactFromRecord(r);
    if (c) contacts.push(c);
  }
  return sortContacts(contacts);
}

/**
 * Add a contact. The record key is their DID, so each person has at most one
 * record. If they are already a contact, the existing record is kept as is.
 */
export async function addContact(
  did: string,
  input: { subject: string; nickname?: string; note?: string },
): Promise<string> {
  return (await addContactRecord(did, input)).rkey;
}

export async function addContactRecord(
  did: string,
  input: { subject: string; nickname?: string; note?: string },
): Promise<Contact> {
  const subject = input.subject.trim();
  const existing = (await listContacts(did)).find((c) => c.subject === subject);
  if (existing) return existing;
  const record = contactRecord({ ...input, subject, createdAt: new Date().toISOString() });
  return withHomeSpace(did, async ({ fetch: f, space }) => {
    const where = { space, repo: did, collection: CONTACT_COLLECTION, rkey: subject };
    try {
      const saved = await createSpaceRecord(f, { ...where, record });
      return contactFromRecord({ ...where, value: record, cid: saved.cid })!;
    } catch (error) {
      // Another device can add this person after our list read.
      if (!(error instanceof XrpcError) || (error.status !== 400 && error.status !== 409)) throw error;
      const found = await getRecord(f, null, where).catch(() => null);
      const contact = found && contactFromRecord({ ...where, value: found.value, cid: found.cid });
      if (contact?.subject === subject) return contact;
      throw error;
    }
  });
}

/** Rewrite the record, keeping subject and createdAt and applying the patch. */
export async function updateContact(
  did: string,
  contact: Contact,
  patch: { nickname?: string; note?: string },
): Promise<Contact> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const record = contactRecord({
    ...contact,
    nickname: patch.nickname ?? contact.nickname,
    note: patch.note ?? contact.note,
    createdAt: contact.createdAt || new Date().toISOString(),
  });
  const saved = await editSpaceRecord(f, homeSpaceUri(did), {
    author: did, collection: CONTACT_COLLECTION, rkey: contact.rkey, cid: contact.cid ?? null,
    value: contact.storedValue ?? contactRecord(contact),
  }, record, { noun: "contact" });
  return contactFromRecord({ collection: CONTACT_COLLECTION, rkey: contact.rkey, ...saved })!;
}

export async function removeContact(did: string, rkey: string): Promise<void> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  await deleteSpaceRecord(f, {
    space: homeSpaceUri(did),
    repo: did,
    collection: CONTACT_COLLECTION,
    rkey,
  });
}
