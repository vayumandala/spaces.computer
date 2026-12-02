"use client";

/**
 * A chat's messages, updated incrementally. Each writer's messages are
 * listed newest first, a page at a time, only as far back as the view
 * needs. Per-repo state is kept in a module cache keyed by account, space
 * and writer. It is not persisted.
 */

import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { resolveIdentity } from "@/lib/identity/resolve";
import { assertReadable, useLastData, type SpaceAccessState, type SpaceRecord } from "@/lib/hooks/use-spaces";
import {
  listRepoOps,
  opKey,
  wellFormedOp,
  MAX_RECORD_BYTES,
  MAX_REPO_BYTES,
  MAX_REPO_ITEMS,
  REPO_READ_TIMEOUT_MS,
  readNewestRecords,
  recordBytes,
  type LiveRecord,
  type RepoRef,
} from "@/lib/spaces/client";
import type { SpaceCredential } from "@/lib/spaces/credential";
import { XrpcError } from "@/lib/spaces/errors";
import { compareMessages, latestUnlisted, MESSAGE_COLLECTION, sentAt } from "@/lib/spaces/chat";
import { useUnreadSignals } from "@/lib/hooks/use-unread";

interface RepoSync {
  /** Newest rev applied. The next read requests ops after it. */
  rev: string | null;
  /** The writer's messages by collection/rkey. Other records are not kept. */
  records: Map<string, LiveRecord>;
  /** Messages over the size limit. Counted but not kept. */
  refused: Set<string>;
  /** Cursor for the next older page, or null once every message has been listed. */
  older: string | null;
  /** Oldest message listed so far. Older messages from this writer are not loaded. */
  frontier: LiveRecord | null;
  /** Number of older pages read, and their cursors. */
  pages: number;
  cursors: Set<string>;
  /** JSON bytes of the kept messages, capped at the whole-repo limit. */
  bytes: number;
}

const cache = new Map<string, RepoSync>();

/** Concurrent writer reads when a chat loads. */
const MAX_PARALLEL_READS = 6;
/** Messages loaded at first, and how many more each time older ones are requested. */
export const HISTORY_PAGE = 200;
/** All messages, used for export. */
const ALL_HISTORY = Number.MAX_SAFE_INTEGER;
/** Records per older page. The first page is sized by firstPageSize. */
const OLDER_PAGE = 100;
/** Maximum older pages read per writer, matching the whole-repo limit. */
const MAX_OLDER_PAGES = 200;
/** Writers kept in the cache across chats. The least recently read are evicted first. */
const MAX_HELD_REPOS = 200;

function holdSync(key: string, sync: RepoSync): void {
  cache.delete(key);
  cache.set(key, sync);
  for (const old of cache.keys()) {
    if (cache.size <= MAX_HELD_REPOS) break;
    cache.delete(old);
  }
}

/** Adds a message record to a writer's state, or marks it refused if it is over the size limit. */
function keep(sync: Pick<RepoSync, "records" | "refused">, r: LiveRecord): void {
  if (r.collection !== MESSAGE_COLLECTION) return;
  const k = `${r.collection}/${r.rkey}`;
  if (recordBytes(r.value) > MAX_RECORD_BYTES) {
    sync.records.delete(k);
    sync.refused.add(k);
  } else {
    sync.records.set(k, r);
    sync.refused.delete(k);
  }
}

/**
 * First page size per writer. In a small chat this usually covers the
 * newest HISTORY_PAGE in one page each. In a big chat it stays small, and
 * writers are read further only when the view needs it.
 */
export function firstPageSize(want: number, writers: number): number {
  return Math.max(10, Math.min(100, Math.ceil(want / Math.max(1, writers)) + 10));
}

/** Runs `work` over `items`, at most `limit` at a time, with results in order. */
export async function inTurns<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

const cacheKey = (did: string, space: string, repo: string) => `${did}|${space}|${repo}`;

/**
 * Clears cached state for an account on sign-out. Also clears live-stream
 * revs, which would otherwise mark the next account's chats unread.
 */
export function clearChatCache(did?: string): void {
  useUnreadSignals.getState().clear();
  // Stop in-flight reads for that account from refilling the cache.
  generation += 1;
  if (!did) return cache.clear();
  for (const key of cache.keys()) if (key.startsWith(`${did}|`)) cache.delete(key);
}

/** Incremented on every clear. Syncs started before a clear don't write to the cache. */
let generation = 0;

function newestRev(records: Iterable<LiveRecord>): string | null {
  let best: string | null = null;
  for (const r of records) if (r.rev && (!best || r.rev > best)) best = r.rev;
  return best;
}

/** In-flight work, one chain per cache entry, so entries are edited one at a time. */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Runs `work` on a writer's entry after any work already running on it.
 * If reads interleaved, a stale page from an earlier read could restore a
 * record that a later read saw deleted.
 */
function queued<T>(key: string, work: (startedIn: number) => Promise<T>): Promise<T> {
  const prev = inFlight.get(key) ?? Promise.resolve();
  // Capture the generation now so work queued before a clear doesn't write
  // to the cache after it.
  const startedIn = generation;
  const run = prev.catch(() => {}).then(() => work(startedIn));
  inFlight.set(key, run);
  void run
    .catch(() => {})
    .finally(() => {
      if (inFlight.get(key) === run) inFlight.delete(key);
    });
  return run;
}

/** Reads a writer's newest messages the first time, then only changes. */
function syncRepo(
  did: string,
  credential: SpaceCredential,
  space: string,
  repo: RepoRef,
  firstPage: number,
): Promise<RepoSync> {
  return queued(cacheKey(did, space, repo.did), (startedIn) =>
    syncRepoNow(did, credential, space, repo, firstPage, startedIn),
  );
}

/** Reads a writer's next older page of messages, continuing from `base`. */
function readOlder(
  did: string,
  credential: SpaceCredential,
  space: string,
  repo: string,
  base: RepoSync,
): Promise<RepoSync> {
  return queued(cacheKey(did, space, repo), (startedIn) => readOlderNow(did, credential, space, repo, base, startedIn));
}

async function pdsOf(repo: string): Promise<string> {
  const identity = await resolveIdentity(repo);
  if (!identity?.pds) throw new Error("Couldn't find this writer's PDS");
  return identity.pds;
}

const bytesOf = (records: LiveRecord[]) => records.reduce((n, r) => n + recordBytes(r.value), 0);

const copyOf = (sync: RepoSync): RepoSync => ({
  ...sync,
  records: new Map(sync.records),
  refused: new Set(sync.refused),
  cursors: new Set(sync.cursors),
});

async function syncRepoNow(
  did: string,
  credential: SpaceCredential,
  space: string,
  repo: RepoRef,
  firstPage: number,
  startedIn: number,
): Promise<RepoSync> {
  const pds = await pdsOf(repo.did);
  const key = cacheKey(did, space, repo.did);
  const held = cache.get(key);

  // Read the newest page. The next read requests ops after the writer's
  // rev from listWriters. That rev was read before this page, so nothing
  // written after the page is missed.
  const fresh = async (): Promise<RepoSync> => {
    const out = await readNewestRecords(credential.fetch, pds, {
      space,
      repo: repo.did,
      collection: MESSAGE_COLLECTION,
      limit: firstPage,
    });
    const sync: RepoSync = {
      rev: repo.repoRev || newestRev(out.records),
      records: new Map(),
      refused: new Set(),
      older: out.cursor,
      frontier: out.records.at(-1) ?? null,
      pages: 0,
      cursors: new Set(),
      bytes: 0,
    };
    for (const r of out.records) keep(sync, r);
    sync.bytes = bytesOf([...sync.records.values()]);
    if (startedIn === generation) holdSync(key, sync);
    return sync;
  };

  if (!held || !held.rev) return fresh();

  // Apply ops after the held rev to a copy, and replace the cached entry
  // only once every page is in. Fall back to a fresh read if the host can't
  // serve ops since that rev (the window rolled past it, or an older
  // generation) or if the writer grows past the full-read limits.
  try {
    let cursor: string | undefined;
    let rev = held.rev;
    const staged = copyOf(held);
    const seen = new Set<string>();
    const deadline = AbortSignal.timeout(REPO_READ_TIMEOUT_MS);
    // Same response byte limit as a full read, across all pages.
    let bytes = 0;
    const onBytes = (n: number) => {
      bytes += n;
      if (bytes > MAX_REPO_BYTES) throw new Error("oplog too large");
    };
    for (let page = 0; ; page++) {
      // Don't apply a partial set of ops, since a missed delete would leave
      // a message in place. If it runs too long, do a fresh read.
      if (cursor !== undefined) {
        if (seen.has(cursor) || page >= 100) throw new Error("oplog too long");
        seen.add(cursor);
      }
      const out = await listRepoOps(credential.fetch, pds, {
        space,
        repo: repo.did,
        since: held.rev,
        limit: 1000,
        cursor,
      }, onBytes, deadline);
      for (const row of out.ops ?? []) {
        const op = wellFormedOp(row);
        // Skipping a malformed op on a kept message would leave it stale
        // past the held rev, so do a fresh read instead.
        if (!op) {
          if (opKey(row)) throw new Error("malformed op");
          continue;
        }
        const k = `${op.collection}/${op.rkey}`;
        if (op.cid == null && !op.value) {
          staged.records.delete(k);
          staged.refused.delete(k);
        } else {
          keep(staged, {
            collection: op.collection,
            rkey: op.rkey,
            cid: op.cid ?? null,
            value: op.value,
            rev: op.rev,
          });
        }
        if (op.rev > rev) rev = op.rev;
      }
      if (staged.records.size + staged.refused.size > MAX_REPO_ITEMS) throw new Error("writer too large");
      if (!out.cursor) break;
      cursor = out.cursor;
    }
    staged.rev = rev;
    // Recount from what is kept, so older pages add to the right total.
    staged.bytes = bytesOf([...staged.records.values()]);
    if (staged.bytes > MAX_REPO_BYTES) throw new Error("writer too large");
    if (startedIn === generation) holdSync(key, staged);
    return staged;
  } catch {
    return fresh();
  }
}

async function readOlderNow(
  did: string,
  credential: SpaceCredential,
  space: string,
  repo: string,
  base: RepoSync,
  startedIn: number,
): Promise<RepoSync> {
  const key = cacheKey(did, space, repo);
  // The cache may be newer than this read's copy. If the entry was evicted
  // (more writers than the cache holds), continue from this read's copy.
  const held = cache.get(key) ?? base;
  if (held.older === null) return held;
  if (held.cursors.has(held.older) || held.pages >= MAX_OLDER_PAGES) {
    throw new XrpcError(502, "RepoTooLong", "Couldn't read the whole repo.");
  }
  const pds = await pdsOf(repo);
  const out = await readNewestRecords(credential.fetch, pds, {
    space,
    repo,
    collection: MESSAGE_COLLECTION,
    limit: OLDER_PAGE,
    cursor: held.older,
    before: held.frontier?.rkey,
  });
  const next = copyOf(held);
  next.cursors.add(held.older);
  next.pages += 1;
  if (out.whole || out.absent) {
    // The repo was read whole, or is gone, so this is every message.
    next.records = new Map();
    next.refused = new Set();
  }
  for (const r of out.records) keep(next, r);
  next.older = out.cursor;
  next.frontier = out.records.at(-1) ?? next.frontier;
  // Recount from what is kept, so messages already loaded from ops count once.
  next.bytes = bytesOf([...next.records.values()]);
  if (next.records.size + next.refused.size > MAX_REPO_ITEMS || next.bytes > MAX_REPO_BYTES) {
    throw new XrpcError(502, "RepoTooLong", "Couldn't read the whole repo.");
  }
  if (startedIn === generation) holdSync(key, next);
  return next;
}

/** One writer's messages as read so far, for historyView. */
export interface WriterHistory {
  author: string;
  records: LiveRecord[];
  refused: number;
  /** Oldest message listed, or null if none yet. */
  frontier: LiveRecord | null;
  /** True once every message from this writer has been listed. */
  complete: boolean;
}

/**
 * The messages the view can show: those newer than anything an incomplete
 * writer could still have unlisted. While fewer than `want` can be shown,
 * `needs` lists the writers to read further.
 */
export function historyView(
  writers: WriterHistory[],
  want: number,
  now = Date.now(),
): { messages: SpaceRecord[]; refused: number; more: boolean; needs: string[] } {
  const all = writers
    .flatMap((w) => w.records.map((r) => ({ ...r, author: w.author }) as SpaceRecord))
    .sort((a, b) => compareMessages(a, b, now));
  const open = writers.filter((w) => !w.complete);
  // An incomplete writer with nothing listed yet blocks everything.
  const reach = (w: WriterHistory) => (w.frontier ? latestUnlisted(w.frontier.rkey, now) : Infinity);
  const stop = open.reduce((t, w) => Math.max(t, reach(w)), -Infinity);
  const messages = all.filter((m) => sentAt(m, now) > stop);
  const refused = writers.reduce((n, w) => n + w.refused, 0);
  if (open.length === 0 || messages.length >= want) return { messages, refused, more: open.length > 0, needs: [] };
  const target = all.length >= want ? sentAt(all[all.length - want], now) : -Infinity;
  const needs = open.filter((w) => reach(w) >= target).map((w) => w.author);
  return { messages, refused, more: true, needs };
}

const historyOf = (author: string, sync: RepoSync): WriterHistory => ({
  author,
  records: [...sync.records.values()],
  refused: sync.refused.size,
  frontier: sync.frontier,
  complete: sync.older === null,
});

export interface ChatMessages {
  messages: SpaceRecord[];
  /** Writers whose repo couldn't be read, with the error message. */
  failures: { did: string; message: string }[];
  /** Messages left out for being over the size limit. */
  refused: number;
  /** True when older messages are available. */
  more: boolean;
}

/**
 * The newest `want` messages of a chat (or more, where a writer's page goes
 * further back), oldest first by send time, each tagged with its author.
 * Throws if my own repo or every repo failed.
 */
export async function readChatHistory(
  did: string,
  credential: SpaceCredential,
  space: string,
  repos: RepoRef[],
  want: number,
): Promise<ChatMessages> {
  const failures: { did: string; message: string }[] = [];
  const read = new Map<string, RepoSync>();
  const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const failed = (repo: string, e: unknown) => {
    read.delete(repo);
    failures.push({ did: repo, message: reason(e) });
  };
  /**
   * Writers whose older page failed. What was already read is kept, but
   * they are not retried in this read. They count as complete for the view,
   * so where they stopped doesn't hide older messages from other writers.
   * Their failure is reported instead.
   */
  const stuck = new Map<string, string>();
  const firstPage = firstPageSize(want, repos.length);
  await inTurns(repos, MAX_PARALLEL_READS, async (repo) => {
    try {
      read.set(repo.did, await syncRepo(did, credential, space, repo, firstPage));
    } catch (e) {
      failed(repo.did, e);
    }
  });
  const now = Date.now();
  for (;;) {
    const writers = [...read].map(([author, sync]) => {
      const w = historyOf(author, sync);
      return stuck.has(author) ? { ...w, complete: true } : w;
    });
    const view = historyView(writers, want, now);
    const needs = view.needs;
    if (needs.length === 0) {
      assertReadable(did, repos.map((r) => r.did), failures);
      for (const [repo, message] of stuck) failures.push({ did: repo, message });
      // A stuck writer has older messages left, so loading older can retry them.
      return { messages: view.messages, failures, refused: view.refused, more: view.more || stuck.size > 0 };
    }
    // Each pass reads at least one writer a page further, and pages per
    // writer are capped, so this loop terminates.
    await inTurns(needs, MAX_PARALLEL_READS, async (repo) => {
      try {
        read.set(repo, await readOlder(did, credential, space, repo, read.get(repo)!));
      } catch (e) {
        stuck.set(repo, reason(e));
      }
    });
  }
}


/**
 * A chat space's messages, oldest first by send time (see compareMessages),
 * each tagged with its author. If my own repo or every repo fails, the
 * query errors and the messages already shown stay.
 */
export function useChatMessages(
  did: string | null,
  space: string,
  access: SpaceAccessState | undefined,
) {
  const ready = access?.state === "ready" ? access : null;
  // How many messages the view wants, for this account and chat.
  const viewKey = `${did}|${space}`;
  const [depth, setDepth] = useState({ key: viewKey, want: HISTORY_PAGE });
  const want = depth.key === viewKey ? depth.want : HISTORY_PAGE;
  const query = useQuery<ChatMessages>({
    // Re-run when writers join (a new repo), not when their revs change.
    queryKey: ["chat-messages", space, did, ready?.repos.map((r) => r.did).sort().join(","), want],
    enabled: !!did && !!ready,
    retry: false,
    // Keep previous messages while loading, for the same account and chat only.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === space && prevQuery.queryKey[2] === did ? prev : undefined,
    queryFn: () => readChatHistory(did!, ready!.credential, space, ready!.repos, want),
  });
  // A failed read under a new key has no data, so keep the last messages for
  // this account and chat. The error is still shown.
  const [kept] = useLastData([`${did}|${space}`], [query.data]);
  const data = retainedMessages(kept, query.data, access);
  // Count what is already shown. Cached writers or new messages can put more
  // on screen than was requested.
  const shown = data?.messages.length ?? 0;
  const { refetch, isFetching } = query;
  const atAll = want === ALL_HISTORY;
  /** Requests HISTORY_PAGE more older messages. If already loading all, refetches. */
  const loadOlder = useCallback(() => {
    if (atAll) {
      if (!isFetching) void refetch();
      return;
    }
    setDepth((d) => ({
      key: viewKey,
      want: Math.min(ALL_HISTORY, Math.max(d.key === viewKey ? d.want : HISTORY_PAGE, shown) + HISTORY_PAGE),
    }));
  }, [atAll, isFetching, refetch, shown, viewKey]);
  /**
   * Requests every message. Calling it again after that read finishes (for
   * example, after a writer failed) refetches. Does nothing while a read is
   * in progress.
   */
  const loadAll = useCallback(() => {
    if (!atAll) return setDepth({ key: viewKey, want: ALL_HISTORY });
    if (!isFetching) void refetch();
  }, [atAll, isFetching, refetch, viewKey]);
  return { ...query, data, loadOlder, loadAll };
}

/**
 * Messages from an earlier read, minus writers removed since, or undefined
 * once the space is gone. A fresh read is returned unchanged.
 */
export function retainedMessages(
  kept: ChatMessages | undefined,
  fresh: ChatMessages | undefined,
  access: SpaceAccessState | undefined,
): ChatMessages | undefined {
  if (access?.state === "absent") return undefined;
  if (!kept || kept === fresh || access?.state !== "ready") return kept;
  const writers = new Set(access.repos.map((r) => r.did));
  return { ...kept, messages: kept.messages.filter((m) => writers.has(m.author)) };
}
