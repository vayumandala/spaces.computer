/**
 * Typed client for the com.atproto.space.* and com.atproto.memberspace.*
 * methods, using plain fetch (no SDK or codegen). SessionFetch is bound to
 * the user's PDS. SpaceCredential.fetch is an HTTP-signed fetch against any
 * space host or repo host.
 */

import {
  MANAGED_POLICY,
  MEMBER_POLICY,
  normalizeSpaceConfig,
  PERSONAL_POLICY,
  type NormalizedSpaceConfig,
} from "./config";
import {
  changedElsewhere,
  deletedElsewhere,
  isAccessDenied,
  isRecordGone,
  isSpaceAbsent,
  MAX_ERROR_BYTES,
  MAX_JSON_BYTES,
  Refusal,
  readJsonBounded,
  readTextBounded,
  throwXrpcError,
  XrpcError } from "./errors";

/**
 * Whether an error is a real protocol answer (space absent, access refused,
 * or a read limit hit) that should be thrown. Other errors (404/501
 * unrouted, a 401 AuthMissing from a host that proxies unknown methods, a
 * param-validation 400) fall back from listRecords to replaying listRepoOps.
 */
function isAnswer(e: unknown): boolean {
  return (
    isSpaceAbsent(e) ||
    isAccessDenied(e) ||
    (e instanceof XrpcError && (e.error === "RepoTooLong" || e.error === "ResponseTooLarge" || e.error === "MalformedResponse"))
  );
}
import type { SessionFetch } from "./credential";
import { trackWrite } from "./pending-writes";
import { isNsid, isRecordKey } from "./uri";

type AnyFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Build a fetch against an absolute host from a credential/plain fetcher. */
function hostFetch(fetchImpl: AnyFetch, host: string): AnyFetch {
  return (pathname, init) =>
    fetchImpl(new URL(pathname, host).toString(), init);
}

/** Max JSON size of one record from a writer. Larger records are rejected. */
export const MAX_RECORD_BYTES = 100 * 1024;

/** A record value's JSON size in bytes. */
export function recordBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
  } catch {
    return Infinity;
  }
}

/** Timeout for one read from a host. */
export const READ_TIMEOUT_MS = 15_000;
/** Timeout for a blob download, including the body. */
export const BLOB_TIMEOUT_MS = 120_000;
/** Max size of one blob read from another member's host. */
export const MAX_BLOB_BYTES = 50 * 1024 * 1024;

/** Combine the caller's signal with a timeout of `ms`. */
export function withDeadline(ms: number, signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function xrpcGet<T>(
  fetchImpl: AnyFetch,
  nsid: string,
  params: Record<string, string | number | boolean | undefined>,
  /** Called with the response size, for totals across pages. */
  onBytes?: (n: number) => void,
  /** An outer deadline, such as one for the whole repo. */
  signal?: AbortSignal,
): Promise<T> {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
  const res = await fetchImpl(`/xrpc/${nsid}${qs ? `?${qs}` : ""}`, {
    headers: { accept: "application/json" },
    signal: withDeadline(READ_TIMEOUT_MS, signal),
  });
  if (!res.ok) await throwXrpcError(res);
  return (await readJsonBounded(res, MAX_JSON_BYTES, onBytes)) as T;
}

async function xrpcPost<T>(
  fetchImpl: AnyFetch,
  nsid: string,
  input: unknown,
): Promise<T> {
  const res = await fetchImpl(`/xrpc/${nsid}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
  if (!res.ok) await throwXrpcError(res);
  const text = await readTextBounded(res, MAX_JSON_BYTES);
  return (text ? JSON.parse(text) : {}) as T;
}

// ---- wire types (tolerant of host differences) -----------------------

export interface SpaceInfo {
  uri: string;
  isOwner?: boolean;
  isMember?: boolean;
  createdAt?: string;
}

export interface RepoRef {
  did: string;
  repoRev: string;
  /** Commit data (Lexicon bytes), kept in its wire representation. */
  data: unknown;
  spaceRev: string;
  /** Removed from the writer set (a repoRemoved entry). Has no repoRev or data. */
  removed?: true;
}

export interface RepoOp {
  rev: string;
  collection: string;
  rkey: string;
  cid?: string | null;
  prev?: string;
  value?: unknown;
}

export interface SignedCommitWire {
  ver?: number;
  rev?: string;
  [k: string]: unknown;
}

export interface LiveRecord {
  collection: string;
  rkey: string;
  cid: string | null;
  value: unknown;
  rev: string;
}

// ---- reads: own PDS (OAuth session) ----------------------------------------

export async function listSpaces(
  session: SessionFetch,
  params: { spaceType?: string; did?: string; limit?: number; cursor?: string } = {},
  signal?: AbortSignal,
): Promise<{ spaces: SpaceInfo[]; cursor?: string }> {
  const { did, ...rest } = params;
  const out = await xrpcGet<{ spaces?: { space?: unknown }[]; cursor?: string }>(
    session,
    "com.atproto.space.listSpaces",
    { ...rest, ...(did ? { spaceDid: did } : {}) },
    undefined,
    signal,
  );
  const spaces = (out.spaces ?? []).flatMap((s) => (typeof s.space === "string" ? [{ uri: s.space }] : []));
  return { spaces, cursor: out.cursor };
}

// ---- reads: space host / repo host -----------------------------------------

export interface DescribedSpace {
  config: NormalizedSpaceConfig;
}

/**
 * Describe a space the user owns. getSpace only works for the owner over
 * OAuth. Space credentials are refused, so members can't read another
 * person's policy this way.
 */
export async function describeSpace(
  fetchImpl: AnyFetch,
  host: string | null,
  space: string,
): Promise<DescribedSpace> {
  const f = host ? hostFetch(fetchImpl, host) : fetchImpl;
  const body = await xrpcGet<unknown>(f, "com.atproto.space.getSpace", { space });
  return { config: normalizeSpaceConfig(body) };
}

const REPO_WRITE = "com.atproto.space.defs#repoWrite";
const REPO_REMOVED = "com.atproto.space.defs#repoRemoved";

/** One page of the writer set. Removed repos are marked `removed`. */
export async function listWriters(
  fetchImpl: AnyFetch,
  host: string | null,
  params: { space: string; limit?: number; cursor?: string },
): Promise<{ repos: RepoRef[]; cursor?: string; entries: number }> {
  const f = host ? hostFetch(fetchImpl, host) : fetchImpl;
  const out = await xrpcGet<{ repos?: Record<string, unknown>[]; cursor?: string }>(
    f,
    "com.atproto.space.listWriters",
    params,
  );
  const repos = (out.repos ?? []).flatMap((r): RepoRef[] => {
    if (typeof r.repo !== "string" || typeof r.spaceRev !== "string") return [];
    if (r.$type === REPO_WRITE && typeof r.repoRev === "string") {
      return [{ did: r.repo, repoRev: r.repoRev, data: r.data, spaceRev: r.spaceRev }];
    }
    if (r.$type === REPO_REMOVED) {
      return [{ did: r.repo, repoRev: "", data: null, spaceRev: r.spaceRev, removed: true }];
    }
    return [];
  });
  return { repos, cursor: out.cursor, entries: out.repos?.length ?? 0 };
}

/**
 * Read the latest writer states until an empty page, retaining the last
 * checkpoint. A writer can reappear during pagination after another write.
 * Cursors are opaque strings; only entry spaceRev values order updates.
 * Repos removed from the writer set are left out of the result.
 */
export async function collectRepoPages(
  fetchPage: (cursor: string | undefined) => Promise<{ repos: RepoRef[]; cursor?: string; entries?: number }>,
  { cursor, maxPages = 50 }: { cursor?: string; maxPages?: number } = {},
): Promise<{ repos: RepoRef[]; cursor?: string }> {
  const repos = new Map<string, RepoRef>();
  const seen = new Set<string>();
  for (let page = 0; ; page++) {
    if (page >= maxPages) {
      throw new XrpcError(502, "TooManyWriters", "Too many writers to list.");
    }
    if (cursor !== undefined) {
      if (seen.has(cursor)) {
        throw new XrpcError(502, "InvalidResponse", "The host repeated a page of writers.");
      }
      seen.add(cursor);
    }
    const out = await fetchPage(cursor);
    // Check the raw entry count. A page of only unknown entry types isn't the end.
    if ((out.entries ?? out.repos.length) === 0) {
      return {
        repos: [...repos.values()]
          .filter((r) => !r.removed)
          .sort((a, b) => a.spaceRev.localeCompare(b.spaceRev)),
        cursor,
      };
    }
    for (const repo of out.repos) {
      const previous = repos.get(repo.did);
      if (!previous || repo.spaceRev > previous.spaceRev) repos.set(repo.did, repo);
    }
    if (typeof out.cursor !== "string") {
      throw new XrpcError(502, "InvalidResponse", "The host omitted the next page of writers.");
    }
    cursor = out.cursor;
  }
}

export async function listRepoOps(
  fetchImpl: AnyFetch,
  host: string | null,
  params: {
    space: string;
    repo: string;
    since?: string;
    limit?: number;
    cursor?: string;
    excludeValues?: boolean;
  },
  onBytes?: (n: number) => void,
  signal?: AbortSignal,
): Promise<{ ops: RepoOp[]; cursor?: string; commit?: SignedCommitWire }> {
  const f = host ? hostFetch(fetchImpl, host) : fetchImpl;
  return xrpcGet(f, "com.atproto.space.listRepoOps", params, onBytes, signal);
}

/** The op's collection/rkey key, when both are well formed, regardless of the rest. */
export function opKey(op: unknown): string | null {
  if (typeof op !== "object" || op === null) return null;
  const o = op as Record<string, unknown>;
  return isNsid(o.collection) && isRecordKey(o.rkey) ? `${o.collection}/${o.rkey}` : null;
}

/**
 * An op from another member's host as a record, or null if the collection
 * isn't an NSID, the key isn't a record key, or the cid isn't a string.
 * Callers skip null rows instead of failing the whole repo. A non-string
 * rev becomes "".
 */
export function wellFormedOp(op: unknown): RepoOp | null {
  if (typeof op !== "object" || op === null) return null;
  const o = op as Record<string, unknown>;
  if (!isNsid(o.collection) || !isRecordKey(o.rkey)) return null;
  if (o.cid != null && typeof o.cid !== "string") return null;
  return {
    collection: o.collection,
    rkey: o.rkey,
    rev: typeof o.rev === "string" ? o.rev : "",
    cid: (o.cid as string | null | undefined) ?? null,
    ...(typeof o.prev === "string" ? { prev: o.prev } : {}),
    ...("value" in o ? { value: o.value } : {}),
  };
}

export async function getRecord(
  fetchImpl: AnyFetch,
  host: string | null,
  params: { space: string; repo: string; collection: string; rkey: string },
): Promise<{ uri?: string; cid?: string; value?: unknown }> {
  const f = host ? hostFetch(fetchImpl, host) : fetchImpl;
  return xrpcGet(f, "com.atproto.space.getRecord", params);
}

export async function getLatestCommit(
  fetchImpl: AnyFetch,
  host: string | null,
  params: { space: string; repo: string },
): Promise<Record<string, unknown>> {
  const f = host ? hostFetch(fetchImpl, host) : fetchImpl;
  return xrpcGet(f, "com.atproto.space.getLatestCommit", params);
}

export interface UploadedBlobRef {
  $type: "blob";
  ref: { $link: string };
  mimeType: string;
  size: number;
}

/**
 * Upload a blob to the user's own PDS with com.atproto.repo.uploadBlob
 * (spaces have no upload method). Put the returned ref in a space record.
 * The reference keeps the blob from being garbage collected.
 */
export async function uploadBlob(
  session: SessionFetch,
  bytes: globalThis.Blob | ArrayBuffer,
  mimeType: string,
  init?: { signal?: AbortSignal },
): Promise<UploadedBlobRef> {
  const res = await trackWrite(
    session("/xrpc/com.atproto.repo.uploadBlob", {
      method: "POST",
      headers: {
        "content-type": mimeType || "application/octet-stream",
        accept: "application/json",
      },
      body: bytes,
      ...(init?.signal ? { signal: init.signal } : {}),
    }),
  );
  if (!res.ok) await throwXrpcError(res);
  const out = (await readJsonBounded(res, MAX_ERROR_BYTES)) as { blob?: UploadedBlobRef };
  if (!out.blob) {
    throw new XrpcError(502, "BadUpload", "uploadBlob returned no blob ref");
  }
  return out.blob;
}

/** Blob bytes as a Response, for callers to turn into an object URL. */
export async function getBlob(
  fetchImpl: AnyFetch,
  host: string | null,
  params: { space: string; repo: string; cid: string },
  init?: { signal?: AbortSignal },
): Promise<Response> {
  const f = host ? hostFetch(fetchImpl, host) : fetchImpl;
  const qs = `space=${encodeURIComponent(params.space)}&repo=${encodeURIComponent(params.repo)}&cid=${encodeURIComponent(params.cid)}`;
  const res = await f(`/xrpc/com.atproto.space.getBlob?${qs}`, {
    ...init,
    signal: withDeadline(BLOB_TIMEOUT_MS, init?.signal),
  });
  if (!res.ok) await throwXrpcError(res);
  return capBody(res, MAX_BLOB_BYTES);
}

/**
 * Limit a response body to `max` bytes. Fails at once if Content-Length is
 * over the limit, and mid-stream if the host sends more than that.
 */
export function capBody(res: Response, max: number): Response {
  const tooBig = () => new XrpcError(413, "BlobTooLarge", "This file is too large to open.");
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    void res.body?.cancel().catch(() => {});
    throw tooBig();
  }
  if (!res.body) return res;
  let seen = 0;
  const capped = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > max) controller.error(tooBig());
        else controller.enqueue(chunk);
      },
    }),
  );
  return new Response(capped, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** Max listRecords pages (100 records each) for one repo. */
const MAX_RECORD_PAGES = 200;
/** Max records or ops per page. We never request more than 1000. */
const MAX_PAGE_ITEMS = 1000;
/** Max records or ops read from one repo across all pages. */
export const MAX_REPO_ITEMS = 20_000;
/** Max response bytes read from one repo across all pages. */
export const MAX_REPO_BYTES = 64 * 1024 * 1024;

const repoTooLong = () => new XrpcError(502, "RepoTooLong", "Couldn't read the whole repo.");

const malformedList = (field: string) => new XrpcError(502, "MalformedResponse", `The host sent a malformed ${field} list.`);

/**
 * Timeout for reading one writer's whole repo. Each read also has its own
 * timeout. This one stops a host that answers each page just in time from
 * stalling the space for 200 pages.
 */
export const REPO_READ_TIMEOUT_MS = 45_000;

/** Counts one repo's pages against the limits. Throws when a writer goes over. */
function repoBudget() {
  let items = 0;
  let bytes = 0;
  return {
    signal: AbortSignal.timeout(REPO_READ_TIMEOUT_MS),
    onBytes(n: number) {
      bytes += n;
      if (bytes > MAX_REPO_BYTES) throw repoTooLong();
    },
    page(length: number) {
      if (length > MAX_PAGE_ITEMS) throw repoTooLong();
      items += length;
      if (items > MAX_REPO_ITEMS) throw repoTooLong();
    },
  };
}

type ListedRow = { collection?: string; rkey?: string; cid?: string; value?: unknown; rev?: string; uri?: string };

/** The well-formed rows of a listRecords response, in order. */
function listedRecords(raw: ListedRow[]): LiveRecord[] {
  return raw.flatMap((r) => {
    if (typeof r !== "object" || r === null) return [];
    // Some hosts return a uri instead of collection/rkey.
    let collection: unknown = r.collection;
    let rkey: unknown = r.rkey;
    if ((!collection || !rkey) && typeof r.uri === "string") {
      const segs = r.uri.split("/");
      rkey = segs[segs.length - 1];
      collection = segs[segs.length - 2];
    }
    const op = wellFormedOp({ collection, rkey, cid: r.cid, rev: r.rev, value: r.value });
    return op ? [{ collection: op.collection, rkey: op.rkey, cid: op.cid ?? null, value: r.value, rev: op.rev }] : [];
  });
}

/** One page of a newest-first listing. `cursor` is null when there's nothing older. */
export interface NewestPage {
  records: LiveRecord[];
  cursor: string | null;
  /** The whole collection, read with the fallback because the host can't list newest first. */
  whole?: true;
  /** The writer has no repo in the space. */
  absent?: true;
}

/**
 * One page of a writer's records in one collection, newest key first (the
 * host's order). `before` is the last key of the previous page, to detect
 * a page that doesn't continue below it. If the host lists in another
 * order or can't list at all, the whole collection is read with
 * readRepoRecords instead and the result is marked `whole`.
 */
export async function readNewestRecords(
  fetchImpl: AnyFetch,
  host: string | null,
  params: { space: string; repo: string; collection: string; limit: number; cursor?: string; before?: string },
): Promise<NewestPage> {
  const f = host ? hostFetch(fetchImpl, host) : fetchImpl;
  const limit = Math.max(1, Math.min(100, Math.floor(params.limit)));
  let bytes = 0;
  // Limit: a full page of max-size records plus room for the rest of the
  // response. A host that sends more falls back to the full read, which has
  // its own limits.
  let overPage = false;
  const onBytes = (n: number) => {
    bytes += n;
    if (bytes > 100 * MAX_RECORD_BYTES + 64 * 1024) {
      overPage = true;
      throw repoTooLong();
    }
  };
  let out: { records?: ListedRow[]; cursor?: string };
  try {
    out = await xrpcGet<{ records?: ListedRow[]; cursor?: string }>(
      f,
      "com.atproto.space.listRecords",
      { space: params.space, repo: params.repo, collection: params.collection, limit, cursor: params.cursor },
      onBytes,
      AbortSignal.timeout(REPO_READ_TIMEOUT_MS),
    );
    if (out.records !== undefined && !Array.isArray(out.records)) throw malformedList("records");
  } catch (e) {
    if (overPage) return wholeCollection(fetchImpl, host, params);
    if (e instanceof XrpcError && e.error === "RepoNotFound") return { records: [], cursor: null, absent: true };
    if (isAnswer(e) || !(e instanceof XrpcError)) throw e;
    return wholeCollection(fetchImpl, host, params);
  }
  // More records than requested, so the host's paging can't be trusted.
  if ((out.records?.length ?? 0) > limit) return wholeCollection(fetchImpl, host, params);
  const listed = listedRecords(out.records ?? []);
  const records = listed.filter((r) => r.collection === params.collection);
  // Records from other collections mean the host didn't filter, so its paging is useless here.
  if (records.length < listed.length) return wholeCollection(fetchImpl, host, params);
  let last = params.before;
  for (const r of records) {
    if (last !== undefined && !(r.rkey < last)) return wholeCollection(fetchImpl, host, params);
    last = r.rkey;
  }
  const cursor = typeof out.cursor === "string" && out.cursor && (out.records?.length ?? 0) > 0 ? out.cursor : null;
  return { records, cursor };
}

async function wholeCollection(
  fetchImpl: AnyFetch,
  host: string | null,
  params: { space: string; repo: string; collection: string },
): Promise<NewestPage> {
  const { records } = await readRepoRecords(fetchImpl, host, { space: params.space, repo: params.repo });
  const mine = records.filter((r) => r.collection === params.collection);
  mine.sort((a, b) => (a.rkey < b.rkey ? 1 : a.rkey > b.rkey ? -1 : 0));
  return { records: mine, cursor: null, whole: true };
}

/**
 * Read the live records of one writer's repo. Tries `listRecords` and falls
 * back to replaying `listRepoOps` from the start, reduced to live state.
 * Some hosts only serve the oplog.
 */
export async function readRepoRecords(
  fetchImpl: AnyFetch,
  host: string | null,
  params: { space: string; repo: string },
): Promise<{ records: LiveRecord[]; source: "listRecords" | "listRepoOps" }> {
  const f = host ? hostFetch(fetchImpl, host) : fetchImpl;
  const budget = repoBudget();
  try {
    // The listRecords lexicon caps limit at 100; follow the cursor.
    const raw: { collection?: string; rkey?: string; cid?: string; value?: unknown; rev?: string; uri?: string }[] = [];
    let listCursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; ; page++) {
      const out = await xrpcGet<{
        records?: { collection?: string; rkey?: string; cid?: string; value?: unknown; rev?: string; uri?: string }[];
        cursor?: string;
      }>(f, "com.atproto.space.listRecords", {
        ...params,
        limit: 100,
        cursor: listCursor,
      }, budget.onBytes, budget.signal);
      // Missing means an empty page. Present but not an array is a host error.
      if (out.records !== undefined && !Array.isArray(out.records)) throw malformedList("records");
      const got = out.records ?? [];
      budget.page(got.length);
      raw.push(...got);
      if (!out.cursor) break;
      // A partial list isn't the repo, so a host that repeats a cursor or
      // pages forever is an error. Other members' hosts aren't trusted.
      // 200 pages is 20k records, well past any real repo. `page` is
      // zero-based, so following this cursor reads page + 2 pages.
      if (seen.has(out.cursor) || page + 2 > MAX_RECORD_PAGES) {
        throw repoTooLong();
      }
      seen.add(out.cursor);
      listCursor = out.cursor;
    }
    const records = listedRecords(raw);
    // Dedupe records from overlapping pages.
    const once = new Map<string, LiveRecord>();
    for (const r of records) if (!once.has(`${r.collection}/${r.rkey}`)) once.set(`${r.collection}/${r.rkey}`, r);
    return { records: [...once.values()], source: "listRecords" };
  } catch (e) {
    // A repo never written to (or emptied and garbage collected) is empty.
    if (e instanceof XrpcError && e.error === "RepoNotFound") return { records: [], source: "listRecords" };
    // Fall back to the oplog (listRepoOps, which every spaces host serves)
    // unless the error is a real answer. A real auth failure shows up there too.
    if (isAnswer(e) || !(e instanceof XrpcError)) throw e;
  }

  // Fallback: reduce the oplog to live state.
  const live = new Map<string, LiveRecord>();
  let cursor: string | undefined;
  const seenOps = new Set<string>();
  for (let page = 0; ; page++) {
    if (page > 0 && cursor !== undefined) {
      if (seenOps.has(cursor) || page >= 100) {
        throw repoTooLong();
      }
      seenOps.add(cursor);
    }
    let out: Awaited<ReturnType<typeof listRepoOps>>;
    try {
      out = await listRepoOps(f, null, {
        space: params.space,
        repo: params.repo,
        limit: 1000,
        cursor,
      }, budget.onBytes, budget.signal);
      if (out.ops !== undefined && !Array.isArray(out.ops)) throw malformedList("ops");
      budget.page(out.ops?.length ?? 0);
    } catch (e) {
      if (e instanceof XrpcError && e.error === "RepoNotFound") return { records: [], source: "listRepoOps" };
      throw e;
    }
    for (const row of out.ops ?? []) {
      const op = wellFormedOp(row);
      if (!op) {
        // A malformed write to an existing record removes the old version.
        const key = opKey(row);
        if (key) live.delete(key);
        continue;
      }
      const key = `${op.collection}/${op.rkey}`;
      if (op.cid == null && !op.value) {
        live.delete(key);
      } else {
        live.set(key, {
          collection: op.collection,
          rkey: op.rkey,
          cid: op.cid ?? null,
          value: op.value,
          rev: op.rev,
        });
      }
    }
    if (!out.cursor) break;
    cursor = out.cursor;
  }
  return { records: [...live.values()], source: "listRepoOps" };
}

// ---- existence probe -------------------------------------------------------

export type SpaceExistence = "present" | "absent" | "unknown";

/**
 * Interpret a credential-mint failure. SpaceNotFound/SpaceDeleted means
 * absent. An authorization refusal means the space exists but this viewer
 * can't read it.
 */
export function interpretMintFailure(e: unknown): SpaceExistence {
  if (isSpaceAbsent(e)) return "absent";
  if (isAccessDenied(e)) return "present";
  return "unknown";
}

// ---- writes: own PDS (OAuth session) ---------------------------------------

export type SpaceWrite =
  | { $type: "com.atproto.space.applyWrites#create"; collection: string; rkey?: string; value: unknown }
  | { $type: "com.atproto.space.applyWrites#update"; collection: string; rkey: string; value: unknown }
  | { $type: "com.atproto.space.applyWrites#delete"; collection: string; rkey: string };

/**
 * Reject records over MAX_RECORD_BYTES before sending. A host might accept
 * one, and then every read of the space would fail on it.
 */
function assertReadable(record: unknown): void {
  const bytes = recordBytes(record);
  // No JSON at all (undefined, a function).
  if (bytes === 0) throw new Refusal("Nothing to save.");
  if (bytes > MAX_RECORD_BYTES) {
    throw new Refusal(`This is too large to save (over ${MAX_RECORD_BYTES / 1024} KB).`);
  }
}

/** One atomic transaction in one writer's slice of one space. No per-write fallback. */
export async function applySpaceWrites(
  session: SessionFetch,
  input: { space: string; repo: string; writes: SpaceWrite[] },
): Promise<{ results?: { $type?: string; uri?: string; cid?: string }[] }> {
  for (const w of input.writes) if ("value" in w) assertReadable(w.value);
  return trackWrite(xrpcPost(session, "com.atproto.space.applyWrites", {
    ...input,
    validate: false,
  }));
}

export async function createSpaceRecord(
  session: SessionFetch,
  input: {
    space: string;
    repo: string;
    collection: string;
    rkey?: string;
    record: unknown;
  },
): Promise<{ uri?: string; cid?: string }> {
  assertReadable(input.record);
  return trackWrite(xrpcPost(session, "com.atproto.space.createRecord", {
    ...input,
    validate: false,
  }));
}

export async function putSpaceRecord(
  session: SessionFetch,
  input: {
    space: string;
    repo: string;
    collection: string;
    rkey: string;
    record: unknown;
  },
): Promise<{ uri?: string; cid?: string }> {
  assertReadable(input.record);
  return trackWrite(xrpcPost(session, "com.atproto.space.putRecord", {
    ...input,
    validate: false,
  }));
}

/** Compare JSON records independently of object key order. */
export function recordJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(recordJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${recordJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

type RecordPlace = { space: string; repo: string; collection: string; rkey: string };
const placeKey = (at: RecordPlace) => [at.space, at.repo, at.collection, at.rkey].join(" ");

/** The last read-then-write started on each record in this page. */
const recordTurns = new Map<string, Promise<unknown>>();

/**
 * Run a read-then-write on one record after any earlier one on it has
 * finished. Two windows can write the same record (Tasks saves it, Calendar
 * checks it off), and their reads and writes must not interleave.
 */
export function inRecordTurn<T>(at: RecordPlace, run: () => Promise<T>): Promise<T> {
  const key = placeKey(at);
  const turn = (recordTurns.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
  recordTurns.set(key, turn);
  const done = () => {
    if (recordTurns.get(key) === turn) recordTurns.delete(key);
  };
  turn.then(done, done);
  return turn;
}

/**
 * Records this page sent that got no response, by record. The host may hold
 * one of them, so the next save takes a copy equal to it as this page's own
 * write and not as a change made elsewhere.
 */
const unanswered = new Map<string, string[]>();
const MAX_UNANSWERED_RECORDS = 100;
const MAX_UNANSWERED_PER_RECORD = 4;

function rememberUnanswered(key: string, record: unknown): void {
  const sent = [...(unanswered.get(key) ?? []), recordJson(record)].slice(-MAX_UNANSWERED_PER_RECORD);
  // Re-insert so the map stays ordered by last use.
  unanswered.delete(key);
  unanswered.set(key, sent);
  if (unanswered.size > MAX_UNANSWERED_RECORDS) unanswered.delete(unanswered.keys().next().value as string);
}

/** One version of a record, as a host returned it. */
export interface RecordVersion {
  cid?: string;
  value: unknown;
}

/**
 * Recheck the editor's starting version before replacing a file on the
 * writer's PDS. `over` in the result is the version the save replaced. It is
 * the editor's starting version, or this page's own earlier save if that
 * one's response was lost. It is absent when nothing was written.
 */
export async function editSpaceRecord(
  session: SessionFetch,
  space: string,
  original: Pick<LiveRecord, "collection" | "rkey" | "value" | "cid"> & { author: string },
  record: unknown,
  /** `noun` is what the editor calls the record in its messages. */
  options: { generatedUpdatedAt?: boolean; noun?: string } = {},
): Promise<{ cid?: string; value: unknown; over?: RecordVersion }> {
  const noun = options.noun ?? "file";
  if (original.value === undefined) throw new Refusal("Load the file contents before editing.");
  const where = { space, repo: original.author, collection: original.collection, rkey: original.rkey };
  const key = placeKey(where);
  return inRecordTurn(where, async () => {
    const current = await getRecord(session, null, where).catch((error: unknown) => {
      if (isRecordGone(error)) throw deletedElsewhere(noun);
      throw error;
    });
    if (current.value === undefined) throw new Refusal("Could not read the saved file. Try again.");
    // A previous save may have reached the PDS even if the browser lost the response.
    const content = (value: unknown) => {
      if (!options.generatedUpdatedAt || typeof value !== "object" || value === null || Array.isArray(value)) return value;
      const { updatedAt: _timestamp, ...rest } = value as Record<string, unknown>;
      return rest;
    };
    if (recordJson(content(current.value)) === recordJson(content(record))) {
      unanswered.delete(key);
      return { cid: current.cid, value: current.value };
    }
    // Some hosts omit CIDs. In that case compare the complete values.
    const unchanged = original.cid && current.cid
      ? original.cid === current.cid
      : recordJson(original.value) === recordJson(current.value);
    // An earlier save of this page that landed without its response, with more typed since.
    const ownWrite = unanswered.get(key)?.includes(recordJson(current.value)) ?? false;
    if (!unchanged && !ownWrite) throw changedElsewhere(noun);
    // The current protocol has no conditional put. A save from another device can still race this one.
    try {
      const saved = await putSpaceRecord(session, { ...where, record });
      unanswered.delete(key);
      return { cid: saved.cid, value: record, over: { cid: current.cid, value: current.value } };
    } catch (error) {
      // A Refusal is raised here, before anything is sent.
      if (!(error instanceof Refusal)) rememberUnanswered(key, record);
      throw error;
    }
  });
}

export async function deleteSpaceRecord(
  session: SessionFetch,
  input: { space: string; repo: string; collection: string; rkey: string },
): Promise<void> {
  await trackWrite(xrpcPost(session, "com.atproto.space.deleteRecord", input));
}

// ---- space management: own PDS (OAuth session) -----------------------------

/**
 * A space's policy as this app sets it. A members policy sets reading and
 * writing separately (publicRead, publicWrite). A managed policy leaves
 * both to a managing app. A personal space is only for its owner.
 * `publishMembers` makes the host publish the member list as records
 * (see listPublishedMembers). When omitted, the current value is kept.
 */
export type PolicyInput =
  | { kind: "members"; publicRead?: boolean; publicWrite?: boolean; publishMembers?: boolean }
  | { kind: "managed"; managingApp: string }
  | { kind: "personal" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/**
 * The policy object to send. updateSpace replaces the whole policy, so
 * settings this app doesn't edit (allowedApps, publishPolicy,
 * publishMembers) are copied from the current policy when $type is unchanged.
 */
export function policyToWire(p: PolicyInput, current?: unknown): Record<string, unknown> {
  const $type =
    p.kind === "members" ? MEMBER_POLICY : p.kind === "managed" ? MANAGED_POLICY : PERSONAL_POLICY;
  const kept: Record<string, unknown> = {};
  if (isRecord(current) && current.$type === $type) {
    for (const key of ["allowedApps", "publishPolicy", "publishMembers"]) {
      if (current[key] !== undefined && (key !== "publishMembers" || $type === MEMBER_POLICY)) {
        kept[key] = current[key];
      }
    }
  }
  switch (p.kind) {
    case "members":
      return {
        ...kept,
        ...(p.publishMembers !== undefined ? { publishMembers: p.publishMembers } : {}),
        $type,
        publicRead: p.publicRead === true,
        publicWrite: p.publicWrite === true,
      };
    case "managed":
      return { ...kept, $type, managingApp: p.managingApp };
    case "personal":
      return { $type };
  }
}

export async function createSpace(
  session: SessionFetch,
  input: { type: string; skey?: string; policy: PolicyInput },
): Promise<{ uri: string }> {
  const out = await trackWrite(xrpcPost<{ space?: unknown }>(session, "com.atproto.space.createSpace", {
    spaceType: input.type,
    ...(input.skey ? { skey: input.skey } : {}),
    policy: policyToWire(input.policy),
  }));
  if (typeof out.space !== "string") throw new XrpcError(502, "InvalidResponse", "The host didn't return the new space");
  return { uri: out.space };
}

/**
 * Replace a space's policy. The host replaces the whole policy. `current`
 * is the policy from the last getSpace, so fields this app doesn't edit
 * are kept. Changing $type switches policy kind, and the host permanently
 * deletes the old policy's state (such as a member list).
 */
export async function updateSpace(
  session: SessionFetch,
  input: { space: string; policy: PolicyInput; current?: unknown },
): Promise<void> {
  await trackWrite(xrpcPost(session, "com.atproto.space.updateSpace", {
    space: input.space,
    policy: policyToWire(input.policy, input.current),
  }));
}

export async function deleteSpace(
  session: SessionFetch,
  space: string,
): Promise<void> {
  await trackWrite(xrpcPost(session, "com.atproto.space.deleteSpace", { space }));
}

/**
 * Add or update a member with both flags: read access (under a member-list
 * read policy) and whether their writes are tracked and forwarded (under a
 * member-list write policy). Both are always set, so read the current
 * flags first when changing only one.
 */
export async function putMember(
  session: SessionFetch,
  input: { space: string; did: string; read: boolean; write: boolean },
): Promise<void> {
  await trackWrite(xrpcPost(session, "com.atproto.memberspace.putMembers", {
    space: input.space,
    members: [{ did: input.did, read: input.read, write: input.write }],
  }));
}

export async function removeMember(
  session: SessionFetch,
  input: { space: string; member: string },
): Promise<void> {
  await trackWrite(xrpcPost(session, "com.atproto.memberspace.removeMembers", {
    space: input.space,
    dids: [input.member],
  }));
}

export interface SpaceMember {
  did: string;
  /** Can read under a member-list read policy. A bare-DID entry (older shape) counts as both flags. */
  read: boolean;
  /** Writes are tracked under a member-list write policy. */
  write: boolean;
  /** True when the host sent both flags as booleans. When false, don't write the flags back. */
  flagsKnown: boolean;
}

export async function listMembers(
  session: SessionFetch,
  params: { space: string; limit?: number; cursor?: string },
): Promise<{ members: SpaceMember[]; cursor?: string }> {
  const out = await xrpcGet<{
    members?: ({ did?: string; read?: unknown; write?: unknown } | string)[];
    cursor?: string;
  }>(session, "com.atproto.memberspace.listMembers", params);
  const members = (out.members ?? [])
    .map((m): SpaceMember =>
      typeof m === "string"
        ? { did: m, read: true, write: true, flagsKnown: true }
        : {
            did: m.did ?? "",
            // A missing or non-boolean flag is not a grant.
            read: m.read === true,
            write: m.write === true,
            flagsKnown: typeof m.read === "boolean" && typeof m.write === "boolean",
          },
    )
    .filter((m) => m.did);
  return { members, cursor: out.cursor };
}

/**
 * Add someone who isn't a member yet. If the write fails but the member
 * list shows them anyway (the response was lost), it counts as success.
 * Otherwise the follow-up invite would be skipped, because a retry would
 * find them already listed.
 */
export async function addMember(
  session: SessionFetch,
  input: { space: string; did: string; read: boolean; write: boolean },
): Promise<void> {
  try {
    await putMember(session, input);
  } catch (e) {
    const listed = await listAllMembers(session, input.space).catch(() => null);
    if (listed?.some((m) => m.did === input.did)) return;
    throw e;
  }
}

/**
 * The full member list of a space the user owns. Pages are capped so a
 * host can't page forever. Hitting the cap with a cursor left is an
 * error, since a partial list isn't the list.
 */
export async function listAllMembers(session: SessionFetch, space: string): Promise<SpaceMember[]> {
  const all: SpaceMember[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; ; page++) {
    const out = await listMembers(session, { space, limit: 100, cursor });
    all.push(...out.members);
    if (!out.cursor) return all;
    if (seen.has(out.cursor) || page >= 100) {
      throw new XrpcError(502, "MemberListTooLong", "Couldn't read the whole member list.");
    }
    seen.add(out.cursor);
    cursor = out.cursor;
  }
}

/**
 * Turn on publishMembers for a member space the user owns, keeping the rest
 * of its current policy. Resolves true if it was off and is now on.
 */
export async function publishMemberList(
  session: SessionFetch,
  space: string,
  config: NormalizedSpaceConfig,
): Promise<boolean> {
  const wanted = (raw: unknown): raw is Record<string, unknown> =>
    isRecord(raw) && raw.$type === MEMBER_POLICY && raw.publishMembers !== true;
  if (!wanted(config.raw)) return false;
  // updateSpace replaces the whole policy, so build it from a fresh read.
  // A cached policy could undo a newer change.
  const raw = (await describeSpace(session, null, space)).config.raw;
  if (!wanted(raw)) return false;
  await updateSpace(session, {
    space,
    policy: { kind: "members", publicRead: raw.publicRead === true, publicWrite: raw.publicWrite === true, publishMembers: true },
    current: raw,
  });
  return true;
}

/** Collection for a published member list: one record per member in the authority's repo. */
export const MEMBER_RECORD_COLLECTION = "com.atproto.memberspace.member";

const MEMBER_DID_RE = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

/**
 * Parse a published member record, keyed by the member's DID, with read
 * and write flags. Record keys can't contain `%`, so a localhost did:web
 * uses a bare colon before the port (did:web:localhost:2583 for
 * did:web:localhost%3A2583).
 */
export function parseMemberRecord(rkey: string, value: unknown): SpaceMember | null {
  const did = rkey.replace(/^(did:web:[^:]+):(\d+)$/, "$1%3A$2");
  if (!MEMBER_DID_RE.test(did) || !isRecord(value)) return null;
  return {
    did,
    read: value.read === true,
    write: value.write === true,
    flagsKnown: typeof value.read === "boolean" && typeof value.write === "boolean",
  };
}

/** Max published member pages (2,000 people, well past any real space). */
const MAX_PUBLISHED_PAGES = 20;
const MAX_PUBLISHED_MEMBERS = 2000;

/**
 * The member list a space's host publishes, read with a space credential
 * from the authority's repo. Only the authority's repo counts. Null when
 * nothing is published (publishMembers off, or no members). Throws when
 * the full list can't be read.
 */
export async function listPublishedMembers(
  fetchImpl: AnyFetch,
  host: string | null,
  params: { space: string; authority: string },
): Promise<SpaceMember[] | null> {
  const f = host ? hostFetch(fetchImpl, host) : fetchImpl;
  const members = new Map<string, SpaceMember>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 1; ; page++) {
    let out: { records?: { collection?: unknown; rkey?: unknown; uri?: unknown; value?: unknown }[]; cursor?: string };
    try {
      out = await xrpcGet(f, "com.atproto.space.listRecords", {
        space: params.space,
        repo: params.authority,
        collection: MEMBER_RECORD_COLLECTION,
        limit: 100,
        cursor,
      });
    } catch (e) {
      // An authority that never wrote has no repo and no list.
      if (e instanceof XrpcError && e.error === "RepoNotFound") return null;
      throw e;
    }
    if (out.records !== undefined && !Array.isArray(out.records)) throw malformedList("records");
    for (const r of out.records ?? []) {
      // Some hosts return a uri instead of collection/rkey.
      const segs = typeof r.uri === "string" ? r.uri.split("/") : [];
      const collection = typeof r.collection === "string" ? r.collection : segs[segs.length - 2];
      const rkey = typeof r.rkey === "string" ? r.rkey : segs[segs.length - 1];
      // Skip other records from a host that ignores the collection filter.
      if (collection !== MEMBER_RECORD_COLLECTION || !rkey) continue;
      const m = parseMemberRecord(rkey, r.value);
      if (m) members.set(m.did, m);
    }
    // A host may return more rows per page than requested, so cap the total too.
    if (members.size > MAX_PUBLISHED_MEMBERS) {
      throw new XrpcError(502, "MemberListTooLong", "Couldn't read the whole member list.");
    }
    if (!out.cursor) break;
    if (seen.has(out.cursor) || page >= MAX_PUBLISHED_PAGES) {
      throw new XrpcError(502, "MemberListTooLong", "Couldn't read the whole member list.");
    }
    seen.add(out.cursor);
    cursor = out.cursor;
  }
  return members.size ? [...members.values()] : null;
}
