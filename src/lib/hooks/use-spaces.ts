"use client";

/**
 * React Query hooks over the spaces core. The UI reads all space data through these.
 */

import { useRef } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import {
  getSpaceCredential,
  type SessionFetch,
  type SpaceCredential,
} from "@/lib/spaces/credential";
import {
  collectRepoPages,
  describeSpace,
  interpretMintFailure,
  listWriters,
  listSpaces,
  MAX_RECORD_BYTES,
  readRepoRecords,
  recordBytes,
  type LiveRecord,
  type RepoRef,
  type SpaceInfo,
} from "@/lib/spaces/client";
import type { NormalizedSpaceConfig } from "@/lib/spaces/config";
import { resolveIdentity, type ResolvedIdentity } from "@/lib/identity/resolve";
import { spaceAuthority } from "@/lib/spaces/uri";
import { isSpaceDeleted, Refusal, XrpcError } from "@/lib/spaces/errors";

async function requireSessionFetch(did: string): Promise<SessionFetch> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  return f;
}

/** Identity for any actor (handle or DID). Public, no session needed. */
export function useIdentity(actor: string | null) {
  return useQuery<ResolvedIdentity | null>({
    queryKey: ["identity", actor],
    enabled: !!actor,
    staleTime: 5 * 60_000,
    queryFn: () => resolveIdentity(actor!),
  });
}

/** The active user's spaces (listSpaces on their own PDS, all pages). */
export function useMySpaces() {
  const session = useActiveSession();
  return useQuery<SpaceInfo[]>({
    queryKey: ["my-spaces", session?.did],
    enabled: !!session && session.spacesCapable !== false,
    queryFn: async ({ signal }) => {
      const f = await requireSessionFetch(session!.did);
      const all: SpaceInfo[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; ; page++) {
        // Fail loudly rather than return a partial list, which would silently drop volumes and chats.
        if (cursor !== undefined) {
          if (seen.has(cursor)) throw new Error("The host returned a page of spaces twice.");
          if (page >= 50) throw new Error("Too many spaces to list.");
          seen.add(cursor);
        }
        // Pass the abort signal so a cancelled read stops at the next page.
        const out = await listSpaces(f, { limit: 100, cursor }, signal);
        all.push(...(out.spaces ?? []));
        if (!out.cursor) break;
        cursor = out.cursor;
      }
      return all;
    },
  });
}

/**
 * Retries a space host read up to twice, after a short wait, on a 5xx
 * error. Hosts sometimes fail reads under a burst of requests to one
 * account, and reads are safe to repeat. Other errors are thrown at once.
 */
export async function againOnHostFailure<T>(run: () => Promise<T>, waits: readonly number[] = [250, 1000]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (!(e instanceof XrpcError) || e.status < 500 || attempt >= waits.length) throw e;
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }
}

export type SpaceAccessState =
  | { state: "no-session" }
  | { state: "denied"; error: XrpcError }
  | { state: "absent"; error: XrpcError }
  | { state: "unsupported"; error: XrpcError }
  | { state: "error"; error: unknown }
  | {
      state: "ready";
      credential: SpaceCredential;
      /** The config for a space I own. Null for others' spaces, since getSpace only returns it to the owner. */
      config: NormalizedSpaceConfig | null;
      spaceHost: string;
      repos: RepoRef[];
      /** The authority's resolved DID (the URI may use a handle). */
      authorityDid: string;
      /** The signed-in account this result is for. */
      viewerDid: string;
    };

/**
 * Opens a space: mints a credential, describes it and lists its writers.
 * Each failure maps to its own state. The mint error shows whether the
 * space exists only for my own spaces. Other authorities return
 * SpaceNotFound to anyone without access, so there it means denied, and
 * only SpaceDeleted means the space is gone.
 */
export function spaceAccessQueryOptions(did: string | undefined, spaceUri: string | null) {
  return queryOptions<SpaceAccessState>({
    queryKey: ["space-access", did, spaceUri],
    enabled: !!spaceUri,
    retry: false,
    // Keep the previous result while refreshing so the window doesn't blank,
    // but only for the same account and space.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === did && prevQuery?.queryKey[2] === spaceUri ? prev : undefined,
    queryFn: async (): Promise<SpaceAccessState> => {
      if (!did) return { state: "no-session" };
      try {
        const f = await requireSessionFetch(did);
        const credential = await getSpaceCredential(did, f, spaceUri!);

        const authority = spaceAuthority(spaceUri!);
        const identity = await resolveIdentity(authority);
        const spaceHost = identity?.spaceHost;
        if (!spaceHost) {
          return {
            state: "error",
            error: new XrpcError(502, "ServiceNotResolvable", authority),
          };
        }

        const own = identity.did === did;
        const described = own
          ? await againOnHostFailure(() => describeSpace(f, null, spaceUri!))
          : null;
        const { repos } = await collectRepoPages((cursor) =>
          againOnHostFailure(() =>
            listWriters(credential.fetch, spaceHost, {
              space: spaceUri!,
              limit: 1000,
              cursor,
            }),
          ),
        );
        return {
          state: "ready",
          credential,
          config: described?.config ?? null,
          spaceHost,
          repos,
          authorityDid: identity.did,
          viewerDid: did,
        };
      } catch (error) {
        if (error instanceof XrpcError) {
          const existence = interpretMintFailure(error);
          if (existence === "absent" && isSpaceDeleted(error)) return { state: "absent", error };
          if (existence === "absent") {
            // The URI may use a handle for the authority. If it doesn't
            // resolve, the owner is unknown.
            const authority = spaceAuthority(spaceUri!);
            const owner = authority.startsWith("did:")
              ? authority
              : (await resolveIdentity(authority).catch(() => null))?.did;
            if (!owner) return { state: "error", error };
            return owner === did ? { state: "absent", error } : { state: "denied", error };
          }
          if (existence === "present") return { state: "denied", error };
          if (error.status === 404 || error.status === 501) {
            return { state: "unsupported", error };
          }
        }
        return { state: "error", error };
      }
    },
  });
}

export function useSpaceAccess(spaceUri: string | null) {
  const session = useActiveSession();
  return useQuery(spaceAccessQueryOptions(session?.did, spaceUri));
}

export interface SpaceRecord extends LiveRecord {
  /** The writer whose repo holds this record. */
  author: string;
}

export interface SpaceContents {
  records: SpaceRecord[];
  /** Collection NSID → record count. */
  collections: Record<string, number>;
  /** Repos whose read failed, with the error message. */
  failures: { did: string; message: string }[];
  /**
   * Repos read in full with listRecords, so a record missing from them is
   * really absent. Repos read through the oplog fallback are in oplogRepos.
   */
  readRepos: string[];
  /**
   * Repos read by replaying the oplog, used when listRecords is unsupported.
   * The oplog keeps every op for the life of the space, so this is a full
   * read and counts as read (see wasRead).
   */
  oplogRepos: string[];
  /** True when any repo was read via the oplog fallback. */
  usedOplogFallback: boolean;
  /** Writers beyond the read cap, whose records this view omits. */
  truncatedRepos: number;
  /** Records refused for being larger than MAX_RECORD_BYTES, by writer. */
  refused: { did: string; rkey: string }[];
}

const MAX_CONTENT_REPOS = 25;
/**
 * Throws if the read is unusable. If the viewer's own repo or every repo
 * failed, the result can't show what is saved, so it is an error and the
 * last good contents stay. If only other members' repos failed, the rest
 * is shown with the failures listed.
 */
export function assertReadable(
  viewerDid: string,
  attempted: string[],
  failures: { did: string; message: string }[],
): void {
  if (failures.length === 0) return;
  const own = failures.find((f) => f.did === viewerDid);
  if (own || failures.length >= attempted.length) {
    throw new Error(own?.message ?? failures[0].message);
  }
}

/**
 * A space's contents: every writer's records merged, newest first, each
 * tagged with its author. If one writer's PDS is down, the rest still load.
 */
export function spaceContentsQueryOptions(
  spaceUri: string | null,
  access: SpaceAccessState | undefined,
) {
  const ready = access?.state === "ready" ? access : null;
  return queryOptions<SpaceContents>({
    queryKey: [
      "space-contents",
      spaceUri,
      ready?.credential.token.slice(-12),
      ready?.repos.map((r) => `${r.did}@${r.repoRev}`).join(","),
      ready?.viewerDid,
    ],
    enabled: !!spaceUri && !!ready,
    retry: false,
    // The key includes the credential and repo revisions, so it changes
    // whenever access refreshes. Without a placeholder the contents would
    // flicker on every write. Only reuse data for the same space and the
    // same account, so one account never sees another's reads.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === spaceUri && prevQuery.queryKey[4] === ready?.viewerDid ? prev : undefined,
    queryFn: async () => {
      // Past the cap, read the most recent writers. They are the people
      // using the space now, including the reader right after they write.
      const repos = [...ready!.repos]
        .sort((a, b) => (b.repoRev ?? "").localeCompare(a.repoRev ?? ""))
        .slice(0, MAX_CONTENT_REPOS);
      const truncatedRepos = Math.max(0, ready!.repos.length - MAX_CONTENT_REPOS);
      const failures: { did: string; message: string }[] = [];
      const readRepos: string[] = [];
      const oplogRepos: string[] = [];
      const refused: { did: string; rkey: string }[] = [];
      let usedOplogFallback = false;
      const perRepo = await Promise.all(
        repos.map(async (repo) => {
          try {
            const identity = await resolveIdentity(repo.did);
            if (!identity?.pds) throw new Error("Couldn't find this writer's PDS");
            const out = await readRepoRecords(ready!.credential.fetch, identity.pds, {
              space: spaceUri!,
              repo: repo.did,
            });
            if (out.source === "listRepoOps") {
              usedOplogFallback = true;
              oplogRepos.push(repo.did);
            } else readRepos.push(repo.did);
            const kept: SpaceRecord[] = [];
            for (const r of out.records) {
              if (recordBytes(r.value) > MAX_RECORD_BYTES) refused.push({ did: repo.did, rkey: r.rkey });
              else kept.push({ ...r, author: repo.did });
            }
            return kept;
          } catch (e) {
            failures.push({
              did: repo.did,
              message: e instanceof Error ? e.message : String(e),
            });
            return [];
          }
        }),
      );
      assertReadable(ready!.viewerDid, repos.map((r) => r.did), failures);
      const records = perRepo.flat();
      const { recordDate } = await import("@/lib/spaces/tid");
      records.sort(
        (a, b) =>
          (recordDate(b)?.getTime() ?? 0) - (recordDate(a)?.getTime() ?? 0),
      );
      const collections: Record<string, number> = {};
      for (const r of records) {
        collections[r.collection] = (collections[r.collection] ?? 0) + 1;
      }
      return { records, collections, failures, readRepos, oplogRepos, usedOplogFallback, truncatedRepos, refused };
    },
  });
}

/**
 * Whether a writer's records were read by either method (not failed and
 * within the read cap). A record missing from a read repo is gone. For an
 * unread repo, its state is unknown.
 */
export function wasRead(contents: Pick<SpaceContents, "readRepos" | "oplogRepos">, did: string): boolean {
  return contents.readRepos.includes(did) || contents.oplogRepos.includes(did);
}

/**
 * Each query's data, or its last good data for the same key after a failed
 * read. A failed query has no data, and the window should not show the
 * records as deleted.
 */
export function useLastData<T>(keys: string[], datas: (T | undefined)[]): (T | undefined)[] {
  const last = useRef(new Map<string, T>());
  const live = new Set(keys);
  for (const key of last.current.keys()) if (!live.has(key)) last.current.delete(key);
  return datas.map((data, i) => {
    if (data !== undefined) last.current.set(keys[i], data);
    return data ?? last.current.get(keys[i]);
  });
}

/**
 * Contents from an earlier read, minus writers removed since, or undefined
 * once the space is gone. A fresh read is returned unchanged.
 */
export function retainedContents(
  kept: SpaceContents | undefined,
  fresh: SpaceContents | undefined,
  access: SpaceAccessState | undefined,
): SpaceContents | undefined {
  if (access?.state === "absent") return undefined;
  if (!kept || kept === fresh || access?.state !== "ready") return kept;
  const writers = new Set(access.repos.map((r) => r.did));
  return { ...kept, records: kept.records.filter((r) => writers.has(r.author)) };
}

export function useSpaceContents(spaceUri: string | null, access: SpaceAccessState | undefined) {
  const session = useActiveSession();
  const query = useQuery(spaceContentsQueryOptions(spaceUri, access));
  const [kept] = useLastData([`${session?.did}|${spaceUri}`], [query.data]);
  const data = retainedContents(kept, query.data, access);
  // Report my own oversized record as an error, not as missing.
  const refusedOwn = !!session && !!data?.refused.some((r) => r.did === session.did);
  const error = query.error ?? (refusedOwn ? new Refusal("One of your records is too large to open.") : null);
  return { ...query, data, error };
}

/** Concurrent identity lookups per handle query. */
const HANDLE_LOOKUPS_AT_ONCE = 8;
/**
 * Maximum handles resolved per set. Member lists come from other hosts and
 * can be any length. Past this cap the rest show as full DIDs.
 */
export const MAX_HANDLES_RESOLVED = 300;

/** Resolves many DIDs to handles (cached per sorted set), in the order given. */
export function useResolvedHandles(dids: string[]) {
  const wanted = [...new Set(dids)].slice(0, MAX_HANDLES_RESOLVED);
  const key = [...wanted].sort();
  return useQuery<Record<string, string>>({
    queryKey: ["handles", key.join(",")],
    enabled: key.length > 0,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const out: Record<string, string> = {};
      let next = 0;
      const lane = async () => {
        while (next < wanted.length) {
          const did = wanted[next++];
          const id = await resolveIdentity(did).catch(() => null);
          out[did] = id?.handle ?? did;
        }
      };
      await Promise.all(Array.from({ length: Math.min(HANDLE_LOOKUPS_AT_ONCE, wanted.length) }, lane));
      return out;
    },
  });
}
