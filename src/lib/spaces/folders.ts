"use client";

/**
 * Files in a shared folder. Each is a computer.spaces.file record in the
 * adder's repo within the folder's space, and its blob stays on that
 * person's PDS. Only the person who added a file can delete it. The
 * desktop's caps apply per person per folder.
 */

import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { createSpaceRecord, deleteSpaceRecord, readRepoRecords, uploadBlob } from "./client";
import { getSpaceCredential } from "./credential";
import { isRecordNotFound, Refusal, XrpcError } from "./errors";
import { formatBytes, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from "./files";
import { FILE_COLLECTION } from "./home";
import { fitText, RECENT_ACCESS_MS } from "./shared";
import { tidToDate } from "./tid";
import { plainLabel } from "@/lib/plain-text";

/** The file lexicon's limits on a name. */
const NAME_GRAPHEMES = 128;
const NAME_BYTES = 512;

/** Shape of a blob CID string. */
const CID_RE = /^[a-z0-9]{8,128}$/i;

/** A record key. "." and ".." match the characters but aren't valid keys. */
const RKEY_RE = /^(?!\.{1,2}$)[A-Za-z0-9._:~-]{1,512}$/;

/** How far in the future a file's time may be, to allow for clock skew. */
const AHEAD_MS = 5 * 60_000;

export interface FolderFile {
  /** The DID of the repo it's in (who added it). */
  author: string;
  rkey: string;
  name: string;
  alt: string | null;
  cid: string;
  mimeType: string;
  size: number;
  /** When it was added (see addedAt), or null if there is no usable time. */
  createdAt: string | null;
}

/** Whether a name is within the file lexicon's limits. */
const nameFits = (name: string) => fitText(name, NAME_GRAPHEMES, NAME_BYTES) === name;

/**
 * When a file was added, in milliseconds. Uses createdAt, then the key's
 * time, whichever is first valid and at most five minutes in the future.
 * Later times are rejected so a file can't pin itself to the top.
 */
function addedAt(createdAt: unknown, rkey: string, now: number): number | null {
  const written = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  if (Number.isFinite(written) && written <= now + AHEAD_MS) return written;
  const keyed = tidToDate(rkey)?.getTime() ?? NaN;
  return Number.isFinite(keyed) && keyed <= now + AHEAD_MS ? keyed : null;
}

/**
 * All files in a folder, newest first. Any member can write these, so each
 * field is validated. Records with an invalid key or CID are skipped, and
 * names over the lexicon's limits show as "file". Each writer shows at most
 * their newest MAX_FILES, the most the caps allow anyone to add.
 */
export function readFolderFiles(
  records: { collection: string; author: string; rkey: string; value: unknown }[],
  now = Date.now(),
  /** The viewer. All of their own files are shown so they can delete any of them. */
  me?: string,
): FolderFile[] {
  const byPlace = new Map<string, { file: FolderFile; at: number | null }>();
  for (const r of records) {
    if (r.collection !== FILE_COLLECTION || typeof r.rkey !== "string" || !RKEY_RE.test(r.rkey)) continue;
    const v = (typeof r.value === "object" && r.value ? r.value : {}) as Record<string, unknown>;
    const blob = v.file as { ref?: { $link?: string }; cid?: string; mimeType?: string; size?: number } | undefined;
    const cid = blob?.ref?.$link ?? blob?.cid;
    if (typeof cid !== "string" || !CID_RE.test(cid)) continue;
    const size = blob?.size;
    const at = addedAt(v.createdAt, r.rkey, now);
    byPlace.set(`${r.author} ${r.rkey}`, {
      at,
      file: {
        author: r.author,
        rkey: r.rkey,
        name: typeof v.name === "string" && plainLabel(v.name) && nameFits(v.name) ? plainLabel(v.name) : "file",
        alt: typeof v.alt === "string" ? v.alt : null,
        cid,
        mimeType: typeof blob?.mimeType === "string" ? blob.mimeType : "application/octet-stream",
        size: typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : 0,
        createdAt: at === null ? null : new Date(at).toISOString(),
      },
    });
  }
  const perWriter = new Map<string, number>();
  return [...byPlace.values()]
    .sort((a, b) => {
      if (a.at !== b.at) {
        if (a.at === null) return 1;
        if (b.at === null) return -1;
        return b.at - a.at;
      }
      return b.file.rkey.localeCompare(a.file.rkey) || a.file.author.localeCompare(b.file.author);
    })
    .filter(({ file }) => {
      if (file.author === me) return true;
      const n = (perWriter.get(file.author) ?? 0) + 1;
      perWriter.set(file.author, n);
      return n <= MAX_FILES;
    })
    .map(({ file }) => file);
}

/**
 * Read my own records in a folder from my repo, using my session. The
 * folder read drops the least recent writers when there are too many, but
 * the caps count all my files and I need to be able to delete each one.
 */
export async function readMyFolderRecords(
  did: string,
  space: string,
): Promise<{ collection: string; author: string; rkey: string; value: unknown }[]> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const { records } = await readRepoRecords(f, null, { space, repo: did });
  return records.map((r) => ({ collection: r.collection, author: did, rkey: r.rkey, value: r.value }));
}

type MyFolderRecords = Awaited<ReturnType<typeof readMyFolderRecords>>;

/**
 * readMyFolderRecords as a query, shared by the folder and file windows.
 * The key includes my repo's revision, so any write to my repo triggers a
 * re-read. A successful read is kept until a newer one succeeds.
 */
export function myFolderRecordsQuery(did: string, space: string, rev: string | null, enabled: boolean) {
  return queryOptions<MyFolderRecords>({
    queryKey: ["folder-mine", did, space, rev],
    enabled,
    retry: false,
    gcTime: Infinity,
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === did && prevQuery?.queryKey[2] === space ? prev : undefined,
    queryFn: async ({ client }) => {
      const out = await readMyFolderRecords(did, space);
      // This is now the newest good read. Drop older revisions no window uses.
      client.removeQueries({
        queryKey: ["folder-mine", did, space],
        predicate: (q) => q.queryKey[3] !== rev && q.getObserversCount() === 0,
      });
      return out;
    },
  });
}

/**
 * The newest successful read of my records in this folder, from any
 * revision. Shown while a re-read is in flight or after one fails, so my
 * files don't disappear on a failed re-read. Null if there is none.
 */
export function lastMyFolderRecords(client: QueryClient, did: string, space: string): MyFolderRecords | null {
  let best: { at: number; data: MyFolderRecords } | null = null;
  for (const q of client.getQueryCache().findAll({ queryKey: ["folder-mine", did, space] })) {
    const data = q.state.data as MyFolderRecords | undefined;
    if (data && (!best || q.state.dataUpdatedAt > best.at)) best = { at: q.state.dataUpdatedAt, data };
  }
  return best?.data ?? null;
}

/** Why a name can't be used for a folder file, or null if it can. */
function nameRefusal(name: string): string | null {
  return nameFits(name) ? null : `The name ${name} is too long.`;
}

/**
 * Why this file can't be added given my existing files, or null if it can.
 * Every message names the file except the count limit, which applies to
 * all remaining files too.
 */
export function folderRefusal(mine: { size: number }[], file: File, hostLimit: number | null): string | null {
  if (mine.length >= MAX_FILES) return `You have ${MAX_FILES} files here. Delete one to make room.`;
  const name = file.name || "file";
  const cap = hostLimit ? Math.min(MAX_FILE_BYTES, hostLimit) : MAX_FILE_BYTES;
  if (file.size > cap) {
    return `${name} is ${formatBytes(file.size)}. The limit is ${formatBytes(cap)} per file.`;
  }
  const used = mine.reduce((n, f) => n + f.size, 0);
  if (used + file.size > MAX_TOTAL_BYTES) {
    return `Not enough space for ${name}. ${formatBytes(used)} of ${formatBytes(MAX_TOTAL_BYTES)} used.`;
  }
  return nameRefusal(name);
}

/**
 * Add a file to a folder: upload the blob to my PDS, then write the record
 * to my repo in the folder. Returns the record key. Membership is checked
 * before the upload and again before the write, because a record written
 * after I was removed would never be read, and an upload can take long
 * enough for that to happen.
 */
export async function addFolderFile(did: string, space: string, file: File): Promise<string> {
  const name = file.name || "file";
  const refused = nameRefusal(name);
  if (refused) throw new Refusal(refused);
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  await getSpaceCredential(did, f, space, { maxAgeMs: RECENT_ACCESS_MS });
  const blob = await uploadBlob(f, file, file.type || "application/octet-stream");
  await getSpaceCredential(did, f, space, { maxAgeMs: RECENT_ACCESS_MS });
  const made = await createSpaceRecord(f, {
    space,
    repo: did,
    collection: FILE_COLLECTION,
    record: { $type: FILE_COLLECTION, file: blob, name, createdAt: new Date().toISOString() },
  });
  return made.uri?.split("/").pop() ?? "";
}

/** Delete one of my files from a folder. Succeeds if it's already gone. */
export async function removeFolderFile(did: string, space: string, rkey: string): Promise<void> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  try {
    await deleteSpaceRecord(f, { space, repo: did, collection: FILE_COLLECTION, rkey });
  } catch (e) {
    if (!isRecordNotFound(e)) throw e;
  }
}
