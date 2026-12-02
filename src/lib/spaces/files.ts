"use client";

/**
 * Desktop files are records in the home space, one per file, each holding
 * its blob. The blob is in a top-level field because the PDS only counts
 * that as a reference and would otherwise garbage-collect it.
 *
 * Blobs are stored on the owner's PDS, so file size and count are capped.
 */

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import {
  createSpaceRecord,
  deleteSpaceRecord,
  putSpaceRecord,
  uploadBlob,
} from "./client";
import { FILE_COLLECTION, homeSpaceUri, withHomeSpace } from "./home";
import { MAX_ERROR_BYTES, XrpcError, readJsonBounded } from "./errors";
import { plainLabel } from "@/lib/plain-text";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_FILES = 50;

export interface DesktopFile {
  rkey: string;
  name: string;
  alt: string | null;
  cid: string;
  mimeType: string;
  size: number;
  x: number | null;
  y: number | null;
  /** The stored record, so a move can rewrite it without losing fields. */
  value: Record<string, unknown>;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/** Read the file records out of a space's contents. */
export function readDesktopFiles(
  records: { collection: string; author: string; rkey: string; value: unknown }[],
  did: string,
): DesktopFile[] {
  const out: DesktopFile[] = [];
  for (const r of records) {
    if (r.collection !== FILE_COLLECTION || r.author !== did) continue;
    const v = (typeof r.value === "object" && r.value ? r.value : {}) as Record<string, unknown>;
    const blob = v.file as { ref?: { $link?: string }; cid?: string; mimeType?: string; size?: number } | undefined;
    const cid = blob?.ref?.$link ?? blob?.cid;
    if (typeof cid !== "string") continue;
    const pos = v.position as { x?: unknown; y?: unknown } | undefined;
    out.push({
      rkey: r.rkey,
      name: typeof v.name === "string" && plainLabel(v.name) ? plainLabel(v.name) : "file",
      alt: typeof v.alt === "string" ? v.alt : null,
      cid,
      mimeType: typeof blob?.mimeType === "string" ? blob.mimeType : "application/octet-stream",
      size: typeof blob?.size === "number" ? blob.size : 0,
      x: typeof pos?.x === "number" ? pos.x : null,
      y: typeof pos?.y === "number" ? pos.y : null,
      value: v,
    });
  }
  return out;
}

/**
 * The host's blob upload limit. Returns null if unknown (not every PDS
 * answers describeServer), in which case only our own cap applies.
 */
export async function hostBlobLimit(did: string): Promise<number | null> {
  try {
    const identity = await resolveIdentity(did);
    if (!identity?.pds) return null;
    const res = await fetch(`${identity.pds}/xrpc/com.atproto.server.describeServer`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const out = (await readJsonBounded(res, MAX_ERROR_BYTES)) as { blobUploadLimit?: unknown };
    return typeof out.blobUploadLimit === "number" ? out.blobUploadLimit : null;
  } catch {
    return null;
  }
}

/** Why this file can't go on the desktop, or null if it can. */
export function refuseReason(
  existing: DesktopFile[],
  file: File,
  hostLimit: number | null,
): string | null {
  if (existing.length >= MAX_FILES) {
    return `The desktop is full (${MAX_FILES} files). Delete one to make room.`;
  }
  const cap = hostLimit ? Math.min(MAX_FILE_BYTES, hostLimit) : MAX_FILE_BYTES;
  if (file.size > cap) {
    return `${file.name} is ${formatBytes(file.size)}. The limit is ${formatBytes(cap)} per file.`;
  }
  const used = existing.reduce((n, f) => n + f.size, 0);
  if (used + file.size > MAX_TOTAL_BYTES) {
    return `Not enough desktop space. ${formatBytes(used)} of ${formatBytes(MAX_TOTAL_BYTES)} used.`;
  }
  return null;
}

export async function addDesktopFile(
  did: string,
  file: File,
  at: { x: number; y: number },
): Promise<void> {
  await withHomeSpace(did, async ({ fetch: f, space }) => {
    const blob = await uploadBlob(f, file, file.type);
    await createSpaceRecord(f, {
      space,
      repo: did,
      collection: FILE_COLLECTION,
      record: {
        $type: FILE_COLLECTION,
        file: blob,
        name: file.name.slice(0, 128) || "file",
        position: { x: Math.round(at.x), y: Math.round(at.y) },
        createdAt: new Date().toISOString(),
      },
    });
  });
}

async function ownFetch(did: string) {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  return f;
}

export async function moveDesktopFile(
  did: string,
  file: DesktopFile,
  x: number,
  y: number,
): Promise<void> {
  const f = await ownFetch(did);
  await putSpaceRecord(f, {
    space: homeSpaceUri(did),
    repo: did,
    collection: FILE_COLLECTION,
    rkey: file.rkey,
    record: {
      ...file.value,
      $type: FILE_COLLECTION,
      position: { x: Math.round(x), y: Math.round(y) },
    },
  });
}

export async function removeDesktopFile(did: string, rkey: string): Promise<void> {
  const f = await ownFetch(did);
  await deleteSpaceRecord(f, {
    space: homeSpaceUri(did),
    repo: did,
    collection: FILE_COLLECTION,
    rkey,
  });
}

/** Files from a drop. Folders are reported via hadFolder instead of being flattened. */
export function filesFromDrop(dt: DataTransfer): { files: File[]; hadFolder: boolean } {
  const files: File[] = [];
  let hadFolder = false;
  const items = dt.items ? Array.from(dt.items) : [];
  if (items.length) {
    for (const item of items) {
      if (item.kind !== "file") continue;
      const entry = (item as DataTransferItem & {
        webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
      }).webkitGetAsEntry?.();
      if (entry?.isDirectory) {
        hadFolder = true;
        continue;
      }
      const f = item.getAsFile();
      if (f) files.push(f);
    }
    return { files, hadFolder };
  }
  return { files: Array.from(dt.files), hadFolder };
}
