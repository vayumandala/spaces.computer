/**
 * The Console executor. Takes a typed line and returns output lines and the
 * next state. All network access goes through the context so tests can pass
 * fakes. The window builds the real context from the spaces client, the OAuth
 * session and the credential cache.
 */

import type { SessionFetch } from "@/lib/spaces/credential";
import { collectRepoPages } from "@/lib/spaces/client";
import type {
  DescribedSpace,
  LiveRecord,
  RepoRef,
  SpaceInfo,
  SpaceMember,
} from "@/lib/spaces/client";
import { isAccessDenied, isRecordNotFound, isSpaceAbsent, XrpcError } from "@/lib/spaces/errors";
import { formatSpaceRecordUri, formatSpaceUri, parseAtIdentifier, spaceAuthority } from "@/lib/spaces/uri";
import {
  accessWords,
  capLines,
  columns,
  describeLines,
  filterLines,
  formatRecord,
  helpLines,
  isNsid,
  locationLabel,
  parseLine,
  resolveLocation,
  ROOT,
  spaceFromPath,
  suggestCommand,
  type ConsoleLocation,
  type OutLine,
  type Whose,
} from "./commands";

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** The parts of the spaces client the Console uses. */
export interface ConsoleApi {
  listSpaces(
    session: SessionFetch,
    params: { limit?: number; cursor?: string },
  ): Promise<{ spaces: SpaceInfo[]; cursor?: string }>;
  describeSpace(f: Fetcher, host: string | null, space: string): Promise<DescribedSpace>;
  listWriters(
    f: Fetcher,
    host: string | null,
    params: { space: string; limit?: number; cursor?: string },
  ): Promise<{ repos: RepoRef[]; cursor?: string; entries?: number }>;
  readRepoRecords(
    f: Fetcher,
    host: string | null,
    params: { space: string; repo: string },
  ): Promise<{ records: LiveRecord[] }>;
  getRecord(
    f: Fetcher,
    host: string | null,
    params: { space: string; repo: string; collection: string; rkey: string },
  ): Promise<{ uri?: string; cid?: string; value?: unknown }>;
  listMembers(
    session: SessionFetch,
    params: { space: string; limit?: number; cursor?: string },
  ): Promise<{ members: SpaceMember[]; cursor?: string }>;
  putMember(
    session: SessionFetch,
    input: { space: string; did: string; read: boolean; write: boolean },
  ): Promise<void>;
  deleteSpaceRecord(
    session: SessionFetch,
    input: { space: string; repo: string; collection: string; rkey: string },
  ): Promise<void>;
}

export interface Identity {
  did: string;
  handle: string | null;
  pds: string | null;
  spaceHost: string | null;
}

export type OpenTarget =
  | { kind: "space"; uri: string }
  | { kind: "folder"; space: string; collection: string }
  | {
      kind: "record";
      space: string;
      author: string;
      collection: string;
      rkey: string;
      value: unknown;
    };

export interface ConsoleContext {
  did: string;
  handle: string;
  /** The user's PDS, when known. */
  host: string | null;
  /** The home space URI. */
  home: string;
  /** The OAuth session's fetch, for writes and own-PDS reads. Throws when signed out. */
  sessionFetch(): Promise<SessionFetch>;
  /** A credential-bound fetch for reading a space. */
  credentialFor(space: string): Promise<{ fetch: Fetcher }>;
  /** Resolve a handle or DID, or null. `fresh` skips the handle cache. */
  resolve(actor: string, opts?: { fresh?: boolean }): Promise<Identity | null>;
  api: ConsoleApi;
  openOnDesktop(target: OpenTarget): void;
  /** Send an invite to someone just added to a space. Throws if sending fails. */
  invite?(to: string, space: string): Promise<void>;
  /**
   * Remove a member. Throws if the host refuses. `notified` resolves to
   * whether the syncer got the removal (so it stops pushing to them).
   */
  removePerson(member: string, space: string): Promise<{ notified: Promise<boolean> }>;
}

export interface Pending {
  /** Confirmation shown before the write. */
  prompt: string;
  run: () => Promise<OutLine[]>;
}

export interface ConsoleState {
  loc: ConsoleLocation;
  /** A write waiting for `y`. */
  pending: Pending | null;
  /** Collections from the last ls in this space, for Tab completion. */
  collections: string[];
  /** Record keys from the last ls in this folder, for Tab completion. */
  records: string[];
}

export const INITIAL_STATE: ConsoleState = { loc: ROOT, pending: null, collections: [], records: [] };

export interface RunResult {
  state: ConsoleState;
  lines: OutLine[];
  /** Set by clear. The window empties its log. */
  clear?: boolean;
}

/** Max writers read per space. Output notes when more were skipped. */
export const MAX_WRITERS = 25;
/** Max pages of 100 members to read before failing. */
const MAX_MEMBER_PAGES = 20;
/** How long to wait for the syncer to confirm a removal. */
export const SYNCER_NOTICE_MS = 10_000;

const text = (t: string): OutLine => ({ text: t });
const err = (t: string): OutLine => ({ text: t, kind: "error" });
const muted = (t: string): OutLine => ({ text: t, kind: "muted" });

export function errorText(e: unknown): string {
  if (e instanceof XrpcError) {
    if (e.error === "SessionExpired") return "Signed out. Sign in again.";
    if (isSpaceAbsent(e)) return "No such space.";
    if (isAccessDenied(e)) return "No access to this space.";
    if (isRecordNotFound(e)) return "No such record.";
    return e.message || e.error;
  }
  return e instanceof Error ? e.message : String(e);
}

// ---- reading a space -------------------------------------------------------

interface OpenedSpace {
  fetch: Fetcher;
  spaceHost: string;
}

async function openSpace(ctx: ConsoleContext, space: string): Promise<OpenedSpace> {
  const parsed = parseAtIdentifier(space);
  if (parsed.kind !== "space") throw new XrpcError(400, "InvalidRequest", "Not a space URI.");
  const cred = await ctx.credentialFor(space);
  const identity = await ctx.resolve(parsed.authority.raw);
  if (!identity?.spaceHost) {
    throw new XrpcError(502, "ServiceNotResolvable", `No space host for ${parsed.authority.raw}.`);
  }
  return { fetch: cred.fetch, spaceHost: identity.spaceHost };
}

/** The space URI with the owner as a DID, since a path may use a handle. */
async function canonicalSpace(ctx: ConsoleContext, space: string): Promise<string> {
  const p = parseAtIdentifier(space);
  if (p.kind !== "space" || p.authority.raw.startsWith("did:")) return space;
  const id = await ctx.resolve(p.authority.raw);
  if (!id) throw new XrpcError(400, "InvalidRequest", `No account named ${p.authority.raw}.`);
  return formatSpaceUri(id.did, p.spaceType, p.skey);
}

/**
 * Read every page or throw. A partial writer or member list would give a
 * wrong answer about who is in a space, so a repeated cursor or too many
 * pages is an error.
 */
async function pageAll<T>(
  what: string,
  maxPages: number,
  fetchPage: (cursor: string | undefined) => Promise<{ items: T[]; cursor?: string }>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; ; page++) {
    if (cursor !== undefined) {
      if (seen.has(cursor)) throw new Error(`Server returned a repeated page of ${what}.`);
      if (page >= maxPages) throw new Error(`Too many ${what} to list (${all.length} read).`);
      seen.add(cursor);
    }
    const out = await fetchPage(cursor);
    all.push(...out.items);
    if (!out.cursor) break;
    cursor = out.cursor;
  }
  return all;
}

async function writers(ctx: ConsoleContext, opened: OpenedSpace, space: string): Promise<RepoRef[]> {
  const { repos } = await collectRepoPages(
    (cursor) => ctx.api.listWriters(opened.fetch, opened.spaceHost, { space, limit: 1000, cursor }),
    { maxPages: 10 },
  );
  return repos;
}

type AuthoredRecord = LiveRecord & { author: string };

interface SpaceListing {
  records: AuthoredRecord[];
  failed: number;
  /** Writers past the cap that were not read. */
  skipped: number;
  total: number;
}

async function readAll(ctx: ConsoleContext, space: string): Promise<SpaceListing> {
  const opened = await openSpace(ctx, space);
  const repos = await writers(ctx, opened, space);
  const read = repos.slice(0, MAX_WRITERS);
  let failed = 0;
  const perRepo = await Promise.all(
    read.map(async (repo) => {
      try {
        const identity = await ctx.resolve(repo.did);
        if (!identity?.pds) throw new Error("no PDS");
        const out = await ctx.api.readRepoRecords(opened.fetch, identity.pds, { space, repo: repo.did });
        return out.records.map((r) => ({ ...r, author: repo.did }));
      } catch {
        failed += 1;
        return [];
      }
    }),
  );
  return {
    records: perRepo.flat(),
    failed,
    skipped: Math.max(0, repos.length - MAX_WRITERS),
    total: repos.length,
  };
}

function listingNotes(l: SpaceListing): OutLine[] {
  const notes: OutLine[] = [];
  if (l.skipped > 0) notes.push(muted(`Read ${MAX_WRITERS} of ${l.total} writers.`));
  if (l.failed > 0) notes.push(muted(`${l.failed} ${l.failed === 1 ? "writer" : "writers"} couldn't be read.`));
  return notes;
}

async function handlesFor(ctx: ConsoleContext, dids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(dids)];
  const out = new Map<string, string>();
  // Batch lookups so a long member list doesn't start hundreds at once.
  const AT_ONCE = 8;
  for (let i = 0; i < unique.length; i += AT_ONCE) {
    const pairs = await Promise.all(
      unique.slice(i, i + AT_ONCE).map(async (did) => {
        const id = await ctx.resolve(did).catch(() => null);
        return [did, id?.handle ?? did] as const;
      }),
    );
    for (const [did, handle] of pairs) out.set(did, handle);
  }
  return out;
}

/** Whether the caller owns the space. Resolves the owner, since a URI may use a handle. */
async function isOwner(ctx: ConsoleContext, space: string): Promise<boolean> {
  const p = parseAtIdentifier(space);
  if (p.kind !== "space") return false;
  if (p.authority.raw === ctx.did) return true;
  if (p.authority.raw.startsWith("did:")) return false;
  const id = await ctx.resolve(p.authority.raw).catch(() => null);
  return id?.did === ctx.did;
}

async function whoIs(ctx: ConsoleContext, who: string): Promise<{ did: string; label: string } | null> {
  // Skip the cache: this account is about to gain or lose access.
  const id = await ctx.resolve(who, { fresh: true });
  if (id) return { did: id.did, label: id.handle ? `${id.handle} (${id.did})` : id.did };
  if (who.startsWith("did:")) return { did: who, label: who };
  return null;
}

// ---- the commands ----------------------------------------------------------

type Handler = (
  args: string[],
  flags: Record<string, string | true>,
  state: ConsoleState,
  ctx: ConsoleContext,
) => Promise<RunResult>;

const keep = (state: ConsoleState, lines: OutLine[]): RunResult => ({ state, lines });

/** Aligned columns with a header row. The header is muted so the filter skips it. */
function withHeader(header: string[], rows: string[][]): OutLine[] {
  const [first, ...rest] = columns([header, ...rows]);
  return [muted(first), ...rest.map(text)];
}

const whoseOf = (ctx: ConsoleContext): Whose => ({ did: ctx.did, home: ctx.home });

async function listAt(loc: ConsoleLocation, state: ConsoleState, ctx: ConsoleContext): Promise<RunResult> {
  if (!loc.space) {
    const session = await ctx.sessionFetch();
    const spaces = await pageAll<SpaceInfo>("spaces", 50, async (cursor) => {
      const out = await ctx.api.listSpaces(session, { limit: 100, cursor });
      return { items: out.spaces ?? [], cursor: out.cursor };
    });
    if (spaces.length === 0) return keep(state, [muted("No spaces yet.")]);
    // Each line is a path cd accepts: type/key for yours, owner/type/key
    // for others. Yours first, then by owner.
    const owners = spaces
      .map((s) => parseAtIdentifier(s.uri))
      .filter((p) => p.kind === "space" && p.authority.raw !== ctx.did)
      .map((p) => (p.kind === "space" ? p.authority.raw : ""));
    const names = await handlesFor(ctx, owners);
    const rows = spaces.map((s) => {
      const p = parseAtIdentifier(s.uri);
      if (p.kind !== "space") return { sort: 2, row: [s.uri, "?", "?"] };
      const mine = p.authority.raw === ctx.did;
      if (s.uri === ctx.home) return { sort: 0, row: [`${p.spaceType}/${p.skey}`, ctx.handle, "yours, home (~)"] };
      if (mine) return { sort: 1, row: [`${p.spaceType}/${p.skey}`, ctx.handle, "yours"] };
      const owner = names.get(p.authority.raw) ?? p.authority.raw;
      return { sort: 2, row: [`${owner}/${p.spaceType}/${p.skey}`, owner, "member"] };
    });
    rows.sort((a, b) => a.sort - b.sort || a.row[0].localeCompare(b.row[0]));
    return keep(state, withHeader(["space", "owner", "role"], rows.map((r) => r.row)));
  }

  const listing = await readAll(ctx, loc.space);
  if (!loc.collection) {
    const counts = new Map<string, number>();
    for (const r of listing.records) counts.set(r.collection, (counts.get(r.collection) ?? 0) + 1);
    const names = [...counts.keys()].sort();
    const next = loc.space === state.loc.space ? { ...state, collections: names } : state;
    if (names.length === 0) return keep(next, [muted("No records yet."), ...listingNotes(listing)]);
    const rows = names.map((c) => [c, `${counts.get(c)} ${counts.get(c) === 1 ? "record" : "records"}`]);
    return keep(next, [...withHeader(["folder", "holds"], rows), ...listingNotes(listing)]);
  }

  const inCollection = listing.records.filter((r) => r.collection === loc.collection);
  if (inCollection.length === 0) {
    return keep(state, [muted(`No records in ${loc.collection}.`), ...listingNotes(listing)]);
  }
  const handles = await handlesFor(ctx, inCollection.map((r) => r.author));
  inCollection.sort((a, b) => b.rkey.localeCompare(a.rkey));
  // Key first (cat, open and rm take it), then author.
  const rows = inCollection.map((r) => [r.rkey, handles.get(r.author) ?? r.author]);
  const here = loc.space === state.loc.space && loc.collection === state.loc.collection;
  const next = here ? { ...state, records: [...new Set(inCollection.map((r) => r.rkey))] } : state;
  return keep(next, [...withHeader(["record", "written by"], rows), ...listingNotes(listing)]);
}

const ls: Handler = async (args, _flags, state, ctx) => {
  if (args.length === 0) return listAt(state.loc, state, ctx);
  const r = resolveLocation(state.loc, args[0], whoseOf(ctx));
  if (!r.ok) return keep(state, [err(r.error)]);
  const loc = r.loc.space ? { ...r.loc, space: await canonicalSpace(ctx, r.loc.space) } : r.loc;
  return listAt(loc, state, ctx);
};

const cd: Handler = async (args, _flags, state, ctx) => {
  const r = resolveLocation(state.loc, args[0], whoseOf(ctx));
  if (!r.ok) return keep(state, [err(r.error)]);
  const loc = r.loc.space ? { ...r.loc, space: await canonicalSpace(ctx, r.loc.space) } : r.loc;
  const changed = loc.space !== state.loc.space;
  // Get a credential on entry so a bad URI or missing access fails here,
  // not on the next ls.
  if (changed && loc.space) await openSpace(ctx, loc.space);
  return keep({ ...state, loc, collections: changed ? [] : state.collections, records: [] }, []);
};

const pwd: Handler = async (_args, _flags, state, ctx) => {
  const { space, collection } = state.loc;
  if (!space) return keep(state, [text("/")]);
  const p = parseAtIdentifier(space);
  const names: Record<string, string> = {};
  if (p.kind === "space" && p.authority.raw !== ctx.did) {
    const id = await ctx.resolve(p.authority.raw).catch(() => null);
    if (id?.handle) names[p.authority.raw] = id.handle;
  }
  // Path, then its URI.
  const lines = [text(locationLabel(state.loc, whoseOf(ctx), names)), text(space)];
  if (collection) lines.push(text(collection));
  return keep(state, lines);
};

const whoami: Handler = async (_args, _flags, state, ctx) =>
  keep(
    state,
    columns([
      ["handle", ctx.handle],
      ["did", ctx.did],
      ["pds", ctx.host ?? "unknown"],
    ]).map(text),
  );

const cat: Handler = async (args, _flags, state, ctx) => {
  const target = args[0];
  if (!target) return keep(state, [err("Usage: cat <record>")]);
  if (target.startsWith("at:")) {
    const p = parseAtIdentifier(target);
    if (p.kind !== "space-record") {
      return keep(state, [err("Not a record URI. Use at:space/did/type/key/author/collection/rkey.")]);
    }
    const opened = await openSpace(ctx, p.space);
    const author = await ctx.resolve(p.author.raw);
    if (!author?.pds) return keep(state, [err(`No PDS for ${p.author.raw}.`)]);
    const out = await ctx.api.getRecord(opened.fetch, author.pds, {
      space: p.space,
      repo: author.did,
      collection: p.collection,
      rkey: p.rkey,
    });
    return keep(state, [text(formatSpaceRecordUri(p.space, author.did, p.collection, p.rkey)), ...formatRecord(out.value).map(text)]);
  }
  const { space, collection } = state.loc;
  if (!space || !collection) return keep(state, [err("Not in a folder. cd into one or use a full URI.")]);
  const listing = await readAll(ctx, space);
  const hits = listing.records.filter((r) => r.collection === collection && r.rkey === target);
  if (hits.length === 0) return keep(state, [err(`No record ${target} in ${collection}.`), ...listingNotes(listing)]);
  const lines: OutLine[] = [];
  for (const r of hits) {
    lines.push(text(formatSpaceRecordUri(space, r.author, r.collection, r.rkey)));
    lines.push(...formatRecord(r.value).map(text));
  }
  return keep(state, lines);
};

const members: Handler = async (args, flags, state, ctx) => {
  const space = state.loc.space;
  if (!space) return keep(state, [err("Not in a space. cd into one first.")]);
  const sub = args[0];

  if (!sub) {
    if (!(await isOwner(ctx, space))) {
      return keep(state, [err("Only the owner can list members.")]);
    }
    const session = await ctx.sessionFetch();
    // Full list or an error. A partial list would misreport who can read.
    const all = await pageAll<SpaceMember>("members", MAX_MEMBER_PAGES, async (cursor) => {
      const out = await ctx.api.listMembers(session, { space, limit: 100, cursor });
      return { items: out.members ?? [], cursor: out.cursor };
    });
    if (all.length === 0) return keep(state, [muted("No members.")]);
    const handles = await handlesFor(ctx, all.map((m) => m.did));
    const rows = all.map((m) => {
      const h = handles.get(m.did);
      return [m.did, h && h !== m.did ? h : "-", accessWords(m)];
    });
    return keep(state, columns(rows).map(text));
  }

  if (sub !== "add" && sub !== "remove") {
    return keep(state, [err("Usage: members [add|remove] <handle>")]);
  }
  if (!(await isOwner(ctx, space))) {
    return keep(state, [err("Only the owner can change members.")]);
  }
  const who = args[1];
  if (!who) return keep(state, [err(`Usage: members ${sub} <handle>`)]);
  const target = await whoIs(ctx, who);
  if (!target) return keep(state, [err(`No account named ${who}.`)]);

  if (sub === "add") {
    // Read-only is the word read-only after the handle, or --read-only.
    // A flag value turns it off only when it is an explicit no. Reject any
    // other flag so a typo doesn't grant write access.
    const unknownFlag = Object.keys(flags).find((k) => k !== "read-only");
    if (unknownFlag) {
      return keep(state, [err(`Unknown option --${unknownFlag}. Usage: members add <handle> [read-only]`)]);
    }
    const ro = flags["read-only"];
    const readOnly =
      args[2]?.toLowerCase() === "read-only" ||
      (ro !== undefined && !["false", "0", "no", "off"].includes(String(ro).toLowerCase()));
    const pending: Pending = {
      prompt: readOnly
        ? `Give ${target.label} read access? y to confirm.`
        : `Give ${target.label} read and write access? y to confirm.`,
      run: async () => {
        const session = await ctx.sessionFetch();
        // Re-read the list now. An existing member keeps their current
        // flags, which another session may have changed.
        const listed = await pageAll<SpaceMember>("members", MAX_MEMBER_PAGES, async (cursor) => {
          const out = await ctx.api.listMembers(session, { space, limit: 100, cursor });
          return { items: out.members ?? [], cursor: out.cursor };
        });
        if (listed.some((m) => m.did === target.did)) {
          return [muted(`${target.label} is already a member.`)];
        }
        try {
          await ctx.api.putMember(session, { space, did: target.did, read: true, write: !readOnly });
        } catch (e) {
          // The write may have landed even though the response failed. If
          // they are listed now, treat it as added and still send the invite.
          const now = await pageAll<SpaceMember>("members", MAX_MEMBER_PAGES, async (cursor) => {
            const out = await ctx.api.listMembers(session, { space, limit: 100, cursor });
            return { items: out.members ?? [], cursor: out.cursor };
          }).catch(() => null);
          if (!now?.some((m) => m.did === target.did)) throw e;
        }
        const added = text(`Added ${target.did}${readOnly ? " (read only)" : ""}.`);
        // The member is added either way. Only the invite can fail here.
        const sent = await (ctx.invite?.(target.did, space) ?? Promise.resolve()).then(
          () => true,
          () => false,
        );
        return sent ? [added] : [added, err("Couldn't send the invite.")];
      },
    };
    return keep({ ...state, pending }, [muted(pending.prompt)]);
  }
  const pending: Pending = {
    prompt: `Remove ${target.label}? Their records here will be hidden. y to confirm.`,
    run: async () => {
      const { notified } = await ctx.removePerson(target.did, space);
      const removed = text(`Removed ${target.did}.`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gaveUp = new Promise<"waiting">((resolve) => (timer = setTimeout(() => resolve("waiting"), SYNCER_NOTICE_MS)));
      const told = await Promise.race([notified.catch(() => false), gaveUp]).finally(() => clearTimeout(timer));
      if (told === "waiting") return [removed, muted("No reply from the syncer yet.")];
      return told ? [removed] : [removed, err("Couldn't notify the syncer.")];
    },
  };
  return keep({ ...state, pending }, [muted(pending.prompt)]);
};

const rm: Handler = async (args, _flags, state, ctx) => {
  const { space, collection } = state.loc;
  if (!space || !collection) return keep(state, [err("Not in a folder. cd into one first.")]);
  const rkey = args[0];
  if (!rkey) return keep(state, [err("Usage: rm <record>")]);
  const opened = await openSpace(ctx, space);
  const host = ctx.host ?? (await ctx.resolve(ctx.did))?.pds ?? null;
  if (!host) return keep(state, [err("Couldn't find your PDS.")]);
  const mine = await ctx.api.readRepoRecords(opened.fetch, host, { space, repo: ctx.did });
  const hit = mine.records.find((r) => r.collection === collection && r.rkey === rkey);
  if (!hit) {
    return keep(state, [err(`You have no record ${rkey} in ${collection}.`)]);
  }
  const uri = formatSpaceRecordUri(space, ctx.did, collection, rkey);
  const pending: Pending = {
    prompt: `Delete ${uri}? y to confirm.`,
    run: async () => {
      const session = await ctx.sessionFetch();
      await ctx.api.deleteSpaceRecord(session, { space, repo: ctx.did, collection, rkey });
      return [text(`Deleted ${uri}.`)];
    },
  };
  return keep({ ...state, pending }, [muted(pending.prompt)]);
};

const open: Handler = async (args, _flags, state, ctx) => {
  const target = args[0];
  const { space, collection } = state.loc;

  if (!target) {
    if (!space) return keep(state, [err("Usage: open <path>")]);
    if (collection) {
      ctx.openOnDesktop({ kind: "folder", space, collection });
      return keep(state, [text(`Opened ${collection} in ${space}`)]);
    }
    ctx.openOnDesktop({ kind: "space", uri: space });
    return keep(state, [text(`Opened ${space}`)]);
  }

  if (target.startsWith("at:")) {
    const p = parseAtIdentifier(target);
    if (p.kind === "space") {
      ctx.openOnDesktop({ kind: "space", uri: p.uri });
      return keep(state, [text(`Opened ${p.uri}`)]);
    }
    if (p.kind === "space-record") {
      const opened = await openSpace(ctx, p.space);
      const author = await ctx.resolve(p.author.raw);
      if (!author?.pds) return keep(state, [err(`No PDS for ${p.author.raw}.`)]);
      const out = await ctx.api.getRecord(opened.fetch, author.pds, {
        space: p.space,
        repo: author.did,
        collection: p.collection,
        rkey: p.rkey,
      });
      const uri = formatSpaceRecordUri(p.space, author.did, p.collection, p.rkey);
      ctx.openOnDesktop({
        kind: "record",
        space: p.space,
        author: author.did,
        collection: p.collection,
        rkey: p.rkey,
        value: out.value,
      });
      return keep(state, [text(`Opened ${uri}`)]);
    }
    return keep(state, [err("Not a space or space record URI.")]);
  }

  const byPath = target === "~" ? ctx.home : spaceFromPath(target, ctx.did);
  if (byPath) {
    const uri = await canonicalSpace(ctx, byPath);
    ctx.openOnDesktop({ kind: "space", uri });
    return keep(state, [text(`Opened ${uri}`)]);
  }

  if (space && isNsid(target)) {
    ctx.openOnDesktop({ kind: "folder", space, collection: target });
    return keep(state, [text(`Opened ${target} in ${space}`)]);
  }

  if (space && collection && !isNsid(target)) {
    const listing = await readAll(ctx, space);
    const hits = listing.records.filter((r) => r.collection === collection && r.rkey === target);
    if (hits.length === 0) return keep(state, [err(`No record ${target} in ${collection}.`), ...listingNotes(listing)]);
    const lines: OutLine[] = [];
    for (const r of hits) {
      ctx.openOnDesktop({ kind: "record", space, author: r.author, collection, rkey: r.rkey, value: r.value });
      lines.push(text(`Opened ${formatSpaceRecordUri(space, r.author, collection, r.rkey)}`));
    }
    return keep(state, lines);
  }
  if (space) return keep(state, [err(`No folder or record named ${target}.`)]);
  return keep(state, [err(`No space at ${target}.`)]);
};

const info: Handler = async (_args, _flags, state, ctx) => {
  const space = state.loc.space;
  if (!space) return keep(state, [err("Not in a space. cd into one first.")]);
  // getSpace only works for the signed-in owner.
  if (spaceAuthority(await canonicalSpace(ctx, space)) !== ctx.did) {
    return keep(state, [err("Only the owner can view this space's settings.")]);
  }
  const described = await ctx.api.describeSpace(await ctx.sessionFetch(), null, space);
  return keep(state, describeLines(space, described.config).map(text));
};

const HANDLERS: Record<string, Handler> = {
  ls,
  cd,
  pwd,
  whoami,
  cat,
  members,
  rm,
  open,
  info,
  space: info,
  help: async (args, _f, state) => keep(state, helpLines(args[0]).map(text)),
  // clear is handled before dispatch. Listed here for the option check.
  clear: async (_a, _f, state) => keep(state, []),
};

// ---- the loop --------------------------------------------------------------

/** Run one typed line. Returns output lines and the next state. */
export async function run(state: ConsoleState, line: string, ctx: ConsoleContext): Promise<RunResult> {
  const trimmed = line.trim();

  if (state.pending) {
    const next = { ...state, pending: null };
    const answer = trimmed.toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      return keep(next, [muted("Cancelled.")]);
    }
    try {
      return keep(next, await state.pending.run());
    } catch (e) {
      return keep(next, [err(errorText(e))]);
    }
  }

  if (trimmed === "") return keep(state, []);
  const parsed = parseLine(trimmed);
  // No command takes options, so reject things like ls -l instead of
  // looking for a folder named -l. Commands that take a record key allow a
  // single leading dash, since keys can start with one.
  const takesKey = ["cat", "rm", "open"].includes(parsed.name);
  const option = parsed.args.find((a) => (takesKey ? a.startsWith("--") : a.startsWith("-") && a !== "-"));
  if (option && parsed.name !== "members" && Object.hasOwn(HANDLERS, parsed.name)) {
    return keep(state, [
      err(
        `${parsed.name} takes no options. ${
          parsed.name === "ls" ? "Add | text to filter." : "See help " + parsed.name + "."
        }`,
      ),
    ]);
  }
  if (parsed.name === "clear") return { state, lines: [], clear: true };
  // Own keys only, so "constructor" or "__proto__" don't hit Object properties.
  const handler = Object.hasOwn(HANDLERS, parsed.name) ? HANDLERS[parsed.name] : undefined;
  if (typeof handler !== "function") {
    const guess = suggestCommand(parsed.name);
    return keep(state, [
      err(guess ? `No command ${parsed.name}. Did you mean ${guess}?` : `No command ${parsed.name}. Type help for the list.`),
    ]);
  }

  let result: RunResult;
  try {
    result = await handler(parsed.args, parsed.flags, state, ctx);
  } catch (e) {
    return keep(state, [err(errorText(e))]);
  }

  // Filter and cap only the data lines. A leading header and trailing
  // notes or errors are kept in place.
  const firstData = result.lines.findIndex((l) => !l.kind);
  const lead = firstData === -1 ? result.lines : result.lines.slice(0, firstData);
  const tail = firstData === -1 ? [] : result.lines.slice(firstData);
  const data = tail.filter((l) => !l.kind).map((l) => l.text);
  const rest = tail.filter((l) => l.kind);
  const shown = capLines(filterLines(data, parsed.filter));
  const lines: OutLine[] = shown.map(text);
  if (parsed.filter && shown.length === 0) lines.push(muted(`No lines match ${parsed.filter}.`));
  return { ...result, lines: [...lead, ...lines, ...rest] };
}
