"use client";

/**
 * Live updates and invites via the space syncer. The syncer relays
 * per-write revision notices, and the desktop refetches with its own
 * credentials. The same stream carries chat invites. The stream is read
 * with fetch, not EventSource, which can't send an Authorization header.
 */

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { useAuthStore } from "@/stores/auth";
import { resolveIdentity } from "@/lib/identity/resolve";
import { forgetSpaceCredential, getSpaceCredential, rememberNotifyTokens } from "./credential";
import { XrpcError } from "./errors";
import { interpretMintFailure, listMembers } from "./client";
import { useLiveStatus } from "@/stores/live-status";
import {
  SYNCER_LXM_EVENTS,
  SYNCER_LXM_INVITE,
  SYNCER_LXM_INVITE_HANDLED,
  SYNCER_LXM_MEMBER_REMOVED,
  SYNCER_LXM_MEMBERS,
  SYNCER_SERVICE_AUD,
  sessionAsksForSyncer,
} from "./scopes";
import { SYNCER_HOST } from "@/lib/site";
import { noteSyncerFilter, pushBodyFields, syncLocalPush, usePushStatus } from "@/lib/push-state";
import { formatSpaceUri, parseAtIdentifier, spaceAuthority } from "./uri";

export const SYNCER_ENDPOINT = `https://${SYNCER_HOST}`;
/** Space signatures target a bare DID, unlike service-auth's service fragment. */
export const SYNCER_CREDENTIAL_AUDIENCE = `did:web:${SYNCER_HOST}`;

// The aud and lxm here must match the rpc: scope the sign-in was granted.
const SYNCER_SERVICE_DID = SYNCER_SERVICE_AUD;
const LXM_EVENTS = SYNCER_LXM_EVENTS;
const LXM_INVITE = SYNCER_LXM_INVITE;

interface ProvenSpace {
  space: string;
  credential: string;
  headers: Record<string, string>;
  expiresAt: number;
}

export interface LiveEvent {
  kind: "write" | "removed" | "deleted" | "hello" | "invite" | "resync";
  /** hello: the spaces this stream watches, of those presented. */
  spaces?: string[];
  /** hello: the token to register the syncer with, per space watched. */
  tokens?: Record<string, unknown>;
  /** hello: the account's push filter revision ("" for none). Absent when the account has no push device. */
  pushFilterRev?: string;
  /** hello: the syncer's VAPID public key (base64url), for subscribing to push. */
  vapidKey?: string;
  space?: string;
  repo?: string;
  repoRev?: string;
  data?: unknown;
  spaceRev?: string;
  prevSpaceRev?: string | null;
  /** invite: the syncer's invite id, the sender, and the arrival time. */
  id?: string;
  from?: string;
  at?: number;
}

/** The DID that anchors a space. */
function authorityOf(space: string): string {
  return spaceAuthority(space);
}

// ---- service auth --------------------------------------------------------------

/**
 * A short-lived token from the user's own host, addressed to the syncer.
 * "denied" means this sign-in can't get one (no grant, or signed out).
 * "unavailable" means the host failed for now and a retry may work. The
 * split keeps a brief outage from being treated as permanent.
 */
type TokenResult =
  | { ok: true; token: string }
  | { ok: false; reason: "denied" | "unavailable"; detail: string };

async function serviceAuthToken(did: string, lxm: string): Promise<TokenResult> {
  const f = await getSessionFetch(did);
  if (!f) {
    // No session fetch means the account is signed out, or the session
    // couldn't be restored yet (refresh in flight, host down). Only signed
    // out is a refusal. The other case is retried.
    const known = useAuthStore.getState().sessions.some((s) => s.did === did);
    return known
      ? { ok: false, reason: "unavailable", detail: "Couldn't restore the session." }
      : { ok: false, reason: "denied", detail: "Signed out." };
  }
  const qs = `aud=${encodeURIComponent(SYNCER_SERVICE_DID)}&lxm=${encodeURIComponent(lxm)}`;
  let res: Response;
  try {
    res = await f(`/xrpc/com.atproto.server.getServiceAuth?${qs}`, {
      headers: { accept: "application/json" },
    });
  } catch (e) {
    // offline, DNS, aborted
    return { ok: false, reason: "unavailable", detail: e instanceof Error ? e.message : String(e) };
  }
  if (!res.ok) {
    // 400 means a missing grant, and 401/403 are refusals. Anything else
    // (429, 5xx) is temporary. Keep the host's error text.
    let detail = `Your host returned HTTP ${res.status}.`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      if (body.error || body.message) detail += ` ${body.error ?? ""}${body.message ? `: ${body.message}` : ""}`;
    } catch {
      // no JSON body
    }
    const denied = res.status === 400 || res.status === 401 || res.status === 403;
    return { ok: false, reason: denied ? "denied" : "unavailable", detail };
  }
  try {
    const body = (await res.json()) as { token?: string };
    if (typeof body.token === "string") return { ok: true, token: body.token };
  } catch {
    // fall through
  }
  return { ok: false, reason: "unavailable", detail: "Your host returned no token." };
}

/** A token for an owner or invite route. Throws a readable error on failure. */
async function inviteToken(did: string, lxm: string = LXM_INVITE): Promise<string> {
  const auth = await serviceAuthToken(did, lxm);
  if (auth.ok) return auth.token;
  throw new Error(
    auth.reason === "denied"
      ? "Your sign-in can't send invites. Sign out and sign in again."
      : "Couldn't reach your host. Try again.",
  );
}

/** The server's error message for a failed call, or the fallback. */
async function failureMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown };
    if (typeof body.message === "string" && body.message) return body.message;
  } catch {
    // non-JSON body
  }
  return fallback;
}

// ---- invites -------------------------------------------------------------------

/**
 * The syncer only accepts spaces named by the owner's DID, so a space
 * opened from a handle link is converted here.
 */
async function spaceByOwnerDid(space: string): Promise<string> {
  const parsed = parseAtIdentifier(space);
  if (parsed.kind === "space" && !parsed.authority.isDid) {
    const owner = (await resolveIdentity(parsed.authority.raw).catch(() => null))?.did;
    if (!owner) throw new XrpcError(400, "InviteFailed", `No account found for ${parsed.authority.raw}.`);
    return formatSpaceUri(owner, parsed.spaceType, parsed.skey);
  }
  return space;
}

/**
 * Send an invite to `to` for a chat space you own. The syncer only relays
 * the pointer, and the recipient's browser verifies it with the space host.
 * Throws with the syncer's error message.
 */
export async function sendInvite(did: string, to: string, space: string): Promise<void> {
  space = await spaceByOwnerDid(space);
  const token = await inviteToken(did);
  const res = await fetch(`${SYNCER_ENDPOINT}/invite`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ to, space }),
    // Without a timeout, a stalled request leaves the caller pending forever.
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    // Keep the status. A 429 means the daily invite limit is reached, so
    // callers sending to many people can stop.
    throw new XrpcError(
      res.status,
      res.status === 429 ? "RateLimited" : "InviteFailed",
      await failureMessage(res, `Invite failed (HTTP ${res.status}).`),
    );
  }
}

/**
 * Post an owner's member notice to the syncer. Best effort, doesn't throw.
 * Retries once with a fresh token, since the syncer rejects reused tokens.
 * Resolves to the syncer's response body, or null on failure. `refused` is
 * called on a permanent refusal. `still` is checked before each send and
 * cancels the notice when it returns false.
 */
async function postOwnerNotice(
  did: string,
  path: "/space/members" | "/space/member-removed",
  body: Record<string, unknown>,
  refused?: () => void,
  still?: () => boolean,
): Promise<Record<string, unknown> | null> {
  const lxm = path === "/space/members" ? SYNCER_LXM_MEMBERS : SYNCER_LXM_MEMBER_REMOVED;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // Treat a stalled session restore as a failed attempt.
      const token = await withDeadline(inviteToken(did, lxm), 10_000);
      const space = await spaceByOwnerDid(String(body.space));
      if (still && !still()) return null;
      const res = await fetch(`${SYNCER_ENDPOINT}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...body, space }),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        const answer: unknown = await res.json().catch(() => null);
        return answer && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
      }
      // A 4xx refusal won't change on retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408) {
        refused?.();
        return null;
      }
    } catch {
      // offline or no token: retry
    }
  }
  return null;
}

const rosterKey = (did: string, space: string) => `os-roster:${did}:${space}`;
/** rosterKey -> the last member revision this tab used for the space. */
const memberRevs = new Map<string, number>();

/**
 * The next member revision for a space: the current time, bumped to be
 * greater than the last one this tab used. The syncer keeps the newest
 * revision, so a late older notice (a retry, a slow request) can't undo a
 * newer one.
 */
function nextMemberRev(did: string, space: string): number {
  const key = rosterKey(did, space);
  const rev = Math.max(Date.now(), (memberRevs.get(key) ?? 0) + 1);
  memberRevs.set(key, rev);
  return rev;
}

/**
 * Queue the removal notice for `member` before anything is sent, so closing
 * the tab mid-removal doesn't lose it. Returns its revision, or null for a
 * space the syncer doesn't track. Call this before removing the member.
 */
export function queueMemberRemoval(did: string, space: string, member: string): number | null {
  // The syncer only tracks chat members. (The type is a literal here
  // because chat.ts imports this file.)
  const parsed = parseAtIdentifier(space);
  if (parsed.kind !== "space" || parsed.spaceType !== "computer.spaces.chat") return null;
  const rev = nextMemberRev(did, space);
  const now = Date.now();
  keepPendingRemoval(did, { space, member, rev, at: now, lease: now + REMOVAL_LEASE_MS });
  return rev;
}

/**
 * Call when removing the member failed. A refusal from the host means they
 * weren't removed, so the queued notice is dropped. After a network failure
 * it stays queued, and the retry checks the member list first.
 */
export function memberRemovalFailed(
  did: string,
  space: string,
  member: string,
  rev: number | null,
  error: unknown,
): void {
  if (rev === null) return;
  const refused = error instanceof XrpcError && error.status >= 400 && error.status < 500 && error.status !== 408;
  if (refused) settlePendingRemoval(did, { space, member, rev, at: 0 });
  else releasePendingRemoval(did, { space, member, rev });
}

/**
 * Tell the syncer `member` was removed from a space you own, so it stops
 * sending them push notifications for it. The removal itself is already
 * done, and the syncer's data expires on its own. `rev` is from
 * queueMemberRemoval. The notice stays queued for retry until the syncer
 * takes it or refuses it for good.
 */
export async function notifyMemberRemoved(
  did: string,
  space: string,
  member: string,
  rev: number | null = queueMemberRemoval(did, space, member),
): Promise<boolean> {
  if (rev === null) return true;
  const removal = { space, member, rev, at: Date.now() };
  // The syncer applies a removal even if it arrives after a roster that
  // lists the member again. So clear the cached roster before and after the
  // send. That way a roster sent in between still goes out, and none sent
  // around the removal is cached.
  forgetRosterSent(did, space);
  try {
    let final = false;
    const taken =
      (await postOwnerNotice(
        did,
        "/space/member-removed",
        { space, member, rev },
        () => (final = true),
        () => !readdedSince(did, space, member, rev),
      )) !== null;
    // Otherwise it stays queued, or their device keeps getting push
    // notifications for the chat.
    if (taken || final) settlePendingRemoval(did, removal);
    // Keep this revision's entry and end its lease. A newer one is left alone.
    else if (!releasePendingRemoval(did, removal)) keepPendingRemoval(did, removal);
    return taken;
  } finally {
    forgetRosterSent(did, space);
  }
}

interface PendingRemoval {
  space: string;
  member: string;
  rev: number;
  at: number;
  /** Until when retries skip it, while the removal that queued it runs. */
  lease?: number;
}
const pendingKey = (did: string) => `os-removal-pending:${did}`;
/**
 * How long retries in any tab leave a newly queued removal alone. The member
 * may still be on the list until the removal finishes. A removal abandoned
 * by a closed tab is retried once this passes.
 */
const REMOVAL_LEASE_MS = 2 * 60_000;
/** After this long the syncer has stopped pushing to them anyway. */
const PENDING_REMOVAL_MS = 8 * 24 * 3600_000;
const MAX_PENDING_REMOVALS = 200;
/** How often queued removals are retried while a stream is open. */
const PENDING_RETRY_MS = 5 * 60_000;

function readPendingRemovals(did: string): PendingRemoval[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(pendingKey(did)) ?? "[]");
    if (!Array.isArray(raw)) return [];
    const cutoff = Date.now() - PENDING_REMOVAL_MS;
    return raw.filter(
      (r): r is PendingRemoval =>
        !!r &&
        typeof r.space === "string" &&
        typeof r.member === "string" &&
        typeof r.rev === "number" &&
        typeof r.at === "number" &&
        r.at > cutoff &&
        (r.lease === undefined || typeof r.lease === "number"),
    );
  } catch {
    return [];
  }
}

function writePendingRemovals(did: string, list: PendingRemoval[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(pendingKey(did));
    else localStorage.setItem(pendingKey(did), JSON.stringify(list.slice(-MAX_PENDING_REMOVALS)));
  } catch {
    // no storage: nothing is queued
  }
}

const readdedKey = (did: string) => `os-removal-readded:${did}`;

/** When each member was last re-added to a space, keyed by "space member", within the pending window. */
function readReadded(did: string): Record<string, number> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(readdedKey(did)) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const cutoff = Date.now() - PENDING_REMOVAL_MS;
    return Object.fromEntries(
      Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === "number" && e[1] > cutoff),
    );
  } catch {
    return {};
  }
}

/** Whether the member was re-added after the removal with this revision. */
function readdedSince(did: string, space: string, member: string, rev: number): boolean {
  return (readReadded(did)[`${space} ${member}`] ?? 0) > rev;
}

function keepPendingRemoval(did: string, removal: PendingRemoval): void {
  // Re-added while the removal was being sent, so drop it.
  if (readdedSince(did, removal.space, removal.member, removal.rev)) return;
  const all = readPendingRemovals(did);
  const same = (r: PendingRemoval) => r.space === removal.space && r.member === removal.member;
  // A newer removal of the same member replaces this one, so leave it and its lease.
  if (all.some((r) => same(r) && r.rev > removal.rev)) return;
  writePendingRemovals(did, [...all.filter((r) => !same(r)), removal]);
}

/** Record that a member was re-added, and drop any queued removal for them. */
export function dropPendingRemoval(did: string, space: string, member: string): void {
  try {
    const marks = readReadded(did);
    marks[`${space} ${member}`] = nextMemberRev(did, space);
    const newest = Object.entries(marks).sort((a, b) => b[1] - a[1]).slice(0, MAX_PENDING_REMOVALS);
    localStorage.setItem(readdedKey(did), JSON.stringify(Object.fromEntries(newest)));
  } catch {
    // no storage: nothing is queued either
  }
  const list = readPendingRemovals(did);
  const kept = list.filter((r) => r.space !== space || r.member !== member);
  if (kept.length !== list.length) writePendingRemovals(did, kept);
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Whether someone is on a space's member list, read from the user's host.
 * Used to drop queued removals for members re-added on another device.
 * Null when the full list couldn't be read.
 */
async function onMemberList(did: string, space: string, member: string): Promise<boolean | null> {
  try {
    const f = await withDeadline(getSessionFetch(did), 10_000);
    if (!f) return null;
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const out = await withDeadline(listMembers(f, { space, limit: 100, cursor }), 10_000);
      if (out.members.some((m) => m.did === member)) return true;
      if (!out.cursor) return false;
      cursor = out.cursor;
    }
    return null;
  } catch {
    return null;
  }
}

/** Remove a settled removal (accepted or permanently refused) from the queue. Matches this revision only. */
function settlePendingRemoval(did: string, removal: PendingRemoval): void {
  const list = readPendingRemovals(did);
  const kept = list.filter(
    (r) => r.space !== removal.space || r.member !== removal.member || r.rev !== removal.rev,
  );
  if (kept.length !== list.length) writePendingRemovals(did, kept);
}

/** End the lease on a queued removal, so retries send it now. False if this revision isn't queued. */
function releasePendingRemoval(did: string, removal: Pick<PendingRemoval, "space" | "member" | "rev">): boolean {
  const list = readPendingRemovals(did);
  const at = list.findIndex((r) => r.space === removal.space && r.member === removal.member && r.rev === removal.rev);
  if (at < 0) return false;
  if (list[at].lease === undefined) return true;
  const { lease: _l, ...released } = list[at];
  writePendingRemovals(did, list.map((r, i) => (i === at ? released : r)));
  return true;
}

/** Running retries, by account. */
const retryingRemovals = new Map<string, Promise<void>>();

/** Retry queued removals. */
export function retryPendingRemovals(did: string): Promise<void> {
  const running = retryingRemovals.get(did);
  if (running) return running;
  const run = (async () => {
    for (const queued of readPendingRemovals(did)) {
      // Re-read the queue before each, in case one was dropped meanwhile.
      const r = readPendingRemovals(did).find(
        (x) => x.space === queued.space && x.member === queued.member && x.rev === queued.rev,
      );
      if (!r || (r.lease !== undefined && r.lease > Date.now())) continue;
      // Send only once the host says they are off the list. Drop it if they
      // were re-added, and keep it while the list can't be read.
      const listed = await onMemberList(did, r.space, r.member);
      if (listed === true) {
        settlePendingRemoval(did, r);
        continue;
      }
      if (listed === null) continue;
      forgetRosterSent(did, r.space);
      let final = false;
      const answer = await postOwnerNotice(
        did,
        "/space/member-removed",
        { space: r.space, member: r.member, rev: r.rev },
        () => (final = true),
        () => readPendingRemovals(did).some((x) => x.space === r.space && x.member === r.member && x.rev === r.rev),
      );
      forgetRosterSent(did, r.space);
      // Accepted or permanently refused: don't retry.
      if (answer !== null || final) settlePendingRemoval(did, r);
    }
  })().finally(() => {
    retryingRemovals.delete(did);
  });
  retryingRemovals.set(did, run);
  return run;
}

function forgetRosterSent(did: string, space: string): void {
  const key = rosterKey(did, space);
  rosterForgets.set(key, (rosterForgets.get(key) ?? 0) + 1);
  // Replace the cached roster with the time it was cleared, so a roster
  // sent before then (in any tab) isn't cached when its response arrives.
  try {
    localStorage.setItem(key, JSON.stringify({ forgot: Date.now() }));
  } catch {
    // no storage: nothing cached
  }
}

/** The syncer rejects longer rosters. For larger chats only the owner gets push notifications. */
export const MAX_ROSTER_MEMBERS = 1000;
/** Resend an accepted roster after this long, in case the syncer dropped it. */
const ROSTER_RESEND_MS = 7 * 24 * 3600_000;

interface RosterSnapshot {
  list: string[];
  rev: number;
  /** When the snapshot was taken, and this tab's clear count then. A removal since means the roster is sent but not cached. */
  taken: number;
  forgets: number;
}
/**
 * Roster sends for one account and chat run one at a time. A roster
 * requested during a send waits. If several wait, only the newest is sent
 * and the others share its result.
 */
interface RosterLane {
  tail: Promise<unknown>;
  waiting: { snapshot: RosterSnapshot; result: Promise<boolean> } | null;
  turns: number;
}
const rosterLanes = new Map<string, RosterLane>();

async function rosterHash(members: string[]): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(members.join("\n")));
  return [...new Uint8Array(bytes.slice(0, 12))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Per account and chat, how many times a removal cleared this tab's cached roster. */
const rosterForgets = new Map<string, number>();

/** Send one roster, unless this browser sent the same one recently. */
async function deliverRoster(did: string, space: string, { list, rev, taken, forgets }: RosterSnapshot): Promise<boolean> {
  const hash = await rosterHash(list);
  const key = rosterKey(did, space);
  try {
    const kept = JSON.parse(localStorage.getItem(key) ?? "null") as { h?: unknown; at?: unknown } | null;
    if (kept?.h === hash && typeof kept.at === "number" && Date.now() - kept.at < ROSTER_RESEND_MS) return true;
  } catch {
    // no storage or unreadable: send
  }
  const answer = await postOwnerNotice(did, "/space/members", { space, members: list, rev });
  if (!answer) return false;
  // Accepted, but the syncer has a newer roster from another device. Don't
  // cache, so this one is sent again next time.
  if (answer.applied === false) return true;
  // A removal that finished meanwhile may have removed someone on this list.
  if ((rosterForgets.get(key) ?? 0) !== forgets) return true;
  try {
    const now = JSON.parse(localStorage.getItem(key) ?? "null") as { forgot?: unknown } | null;
    const forgot = typeof now?.forgot === "number" ? now.forgot : null;
    if (forgot !== null && forgot >= taken) return true;
    // Keep the last clear time next to the cached roster, so an older
    // roster from a slower tab still sees it.
    localStorage.setItem(key, JSON.stringify({ h: hash, at: Date.now(), ...(forgot !== null ? { forgot } : {}) }));
  } catch {
    // sent again next time
  }
  return true;
}

/**
 * Send the syncer the members of a chat the user owns (everyone who can
 * read it, excluding the owner). Only they and the owner get push
 * notifications for it. Sent only when it changed since this browser last
 * sent it, or after a week. Best effort, doesn't throw.
 */
export function sendRoster(did: string, space: string, members: string[]): Promise<boolean> {
  const list = [...new Set(members.filter((d) => d !== did))].sort();
  if (list.length > MAX_ROSTER_MEMBERS) return Promise.resolve(false);
  const key = rosterKey(did, space);
  const snapshot: RosterSnapshot = {
    list,
    rev: nextMemberRev(did, space),
    taken: Date.now(),
    forgets: rosterForgets.get(key) ?? 0,
  };
  let lane = rosterLanes.get(key);
  if (!lane) {
    lane = { tail: Promise.resolve(), waiting: null, turns: 0 };
    rosterLanes.set(key, lane);
  }
  // One is already waiting, so this newer roster replaces it.
  if (lane.waiting) {
    lane.waiting.snapshot = snapshot;
    return lane.waiting.result;
  }
  const l = lane;
  const waiting: { snapshot: RosterSnapshot; result: Promise<boolean> } = { snapshot, result: Promise.resolve(false) };
  waiting.result = l.tail.then(() => {
    l.waiting = null;
    return deliverRoster(did, space, waiting.snapshot).catch(() => false);
  });
  l.waiting = waiting;
  l.turns += 1;
  l.tail = waiting.result.finally(() => {
    l.turns -= 1;
    if (!l.turns && rosterLanes.get(key) === l) rosterLanes.delete(key);
  });
  return waiting.result;
}

/**
 * Tell the syncer an invite was handled so it deletes it. Each call gets a
 * fresh token because the syncer rejects reused tokens. The invite handler
 * limits how many run at once.
 */
export async function ackInvite(did: string, id: string): Promise<void> {
  const token = await inviteToken(did, SYNCER_LXM_INVITE_HANDLED);
  const res = await fetch(`${SYNCER_ENDPOINT}/invite/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    throw new Error(await failureMessage(res, `Couldn't clear the invite (HTTP ${res.status}).`));
  }
}

/**
 * Ask the syncer to remove this device's push subscription. This uses an
 * event stream request that is closed as soon as it responds. Best effort.
 * A leftover subscription is dropped once the push service reports it gone.
 */
export async function removePushFromSyncer(did: string, endpoint: string): Promise<void> {
  const auth = await serviceAuthToken(did, LXM_EVENTS);
  if (!auth.ok) return;
  const request = new AbortController();
  const timer = setTimeout(() => request.abort(), 5_000);
  try {
    const res = await fetch(`${SYNCER_ENDPOINT}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${auth.token}`, "content-type": "application/json" },
      body: JSON.stringify({ spaces: [], push: null, pushEndpoint: endpoint }),
      signal: request.signal,
    });
    await res.body?.cancel();
  } catch {
    // offline or refused
  } finally {
    clearTimeout(timer);
    request.abort();
  }
}

// ---- the event stream ------------------------------------------------------------

/** Reconnect callbacks for open streams, by account. */
const reconnectors = new Map<string, Set<() => void>>();

/** Reconnect this account's streams now, so they pick up changes such as a new push subscription. */
export function reconnectLive(did: string): void {
  for (const cut of reconnectors.get(did) ?? []) cut();
}

/** Parse one SSE frame's data lines. */
function readFrame(frame: string, onEvent: (e: LiveEvent) => void) {
  for (const line of frame.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      onEvent(JSON.parse(line.slice(5).trim()) as LiveEvent);
    } catch {
      // malformed frame: skip
    }
  }
}

/** Tracks the last revision per space on this stream to detect missed notices. Stores no content. */
function sequenceEvents(onEvent: (e: LiveEvent) => void): (e: LiveEvent) => void {
  const revisions = new Map<string, string>();
  return (event) => {
    if (!event || typeof event !== "object") return;
    if (event.kind === "deleted" && typeof event.space === "string") revisions.delete(event.space);
    if (event.kind === "write" || event.kind === "removed") {
      if (typeof event.space !== "string" || typeof event.repo !== "string" ||
          (event.kind === "write" && (typeof event.repoRev !== "string" || !event.repoRev)) ||
          typeof event.spaceRev !== "string" || !event.spaceRev ||
          (event.prevSpaceRev != null && typeof event.prevSpaceRev !== "string")) return;
      // Revisions are hints. Anyone with the space's token can send a
      // notice, so none is dropped for its revision, and a bad one costs at
      // most a refetch. A gap from the last revision triggers a resync.
      const previous = revisions.get(event.space);
      if (previous !== undefined && event.prevSpaceRev !== previous && event.spaceRev !== previous) {
        onEvent({ kind: "resync", space: event.space });
      }
      revisions.set(event.space, event.spaceRev);
    }
    onEvent(event);
  };
}

/** The first wait before reconnecting; each failure in a row doubles it. */
const RECONNECT_MIN_MS = 1_000;
/** The longest wait before reconnecting. */
const RECONNECT_MAX_MS = 60_000;

/** Randomize a wait to 75-125%, so clients disconnected together don't reconnect together. */
function jittered(ms: number): number {
  return Math.min(ms * (0.75 + Math.random() * 0.5), RECONNECT_MAX_MS);
}

/**
 * Stream events for a set of spaces. Returns a cleanup function.
 * Reconnects with backoff.
 *
 * An empty `spaces` still opens the stream, because invites arrive on it
 * and a new user with no spaces yet still needs to receive them.
 */
export function subscribeLive(
  did: string,
  spaces: string[],
  onEvent: (e: LiveEvent) => void,
): () => void {
  // A read-only sign-in, or one on a host without spaces, holds no grant
  // for the syncer. Its host would refuse the token, so no stream opens
  // and nothing reports a refusal. Checked again before each attempt,
  // since a host can be found to lack spaces after the stream starts.
  const asks = () => {
    const session = useAuthStore.getState().sessions.find((s) => s.did === did);
    return !session || sessionAsksForSyncer(session);
  };
  if (!asks()) return () => {};
  const controller = new AbortController();
  const eventsUrl = `${SYNCER_ENDPOINT}/events`;
  const deliver = sequenceEvents(onEvent);

  /**
   * Proof of read access to each space: the authority's credential plus an
   * HTTP signature addressed to the syncer. Spaces that can't be read are
   * skipped. A host that didn't respond is reported as `transient`.
   */
  const proveAccess = async () => {
    const f = await getSessionFetch(did);
    if (!f) return { proven: [], transient: spaces.length > 0, refusedAny: false };
    let transient = false;
    let refusedAny = false;
    // Spaces left out last time go first, in order, so a cap below the
    // count rotates through every space. Spaces the last round didn't reach
    // in time come next, then the rest in the given order.
    const wanted = new Set(spaces);
    const ordered = [...new Set([...leftOut, ...deferred, ...spaces])].filter((s) => wanted.has(s));
    const results: (ProvenSpace | null)[] = ordered.map(() => null);
    const attempted = new Set<string>();
    // Bound the whole round too, so stalled hosts don't keep the stream
    // from opening for the spaces that responded.
    const round = new AbortController();
    const endRound = () => round.abort();
    const roundTimer = setTimeout(endRound, PROVE_ROUND_MS);
    controller.signal.addEventListener("abort", endRound, { once: true });
    let next = 0;
    const worker = async () => {
      while (!round.signal.aborted && next < ordered.length) {
        const space = ordered[next];
        const slot = next++;
        attempted.add(space);
        // Per-space timeout, so one stalled host doesn't delay the others.
        const own = new AbortController();
        const cancel = () => own.abort();
        const timer = setTimeout(cancel, PROVE_SPACE_MS);
        round.signal.addEventListener("abort", cancel, { once: true });
        try {
          const credential = await getSpaceCredential(did, f, space, { signal: own.signal });
          // Stop waiting on timeout. A renewal in progress continues for other callers.
          const proof = await Promise.race([
            credential.proofFor(SYNCER_CREDENTIAL_AUDIENCE),
            new Promise<never>((_resolve, reject) => {
              if (own.signal.aborted) reject(own.signal.reason);
              own.signal.addEventListener("abort", () => reject(own.signal.reason), { once: true });
            }),
          ]);
          results[slot] = { space, ...proof };
        } catch (e) {
          const refused = e instanceof XrpcError && [400, 401, 403, 404].includes(e.status);
          // The user's own space may not exist yet (home before the first
          // write) but may by the next round, so retry it.
          const ownAbsent = refused && authorityOf(space) === did && interpretMintFailure(e) === "absent";
          if (!refused || ownAbsent) transient = true;
          else refusedAny = true;
        } finally {
          clearTimeout(timer);
          round.signal.removeEventListener("abort", cancel);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PROVE_CONCURRENCY, ordered.length) }, worker));
    clearTimeout(roundTimer);
    controller.signal.removeEventListener("abort", endRound);
    deferred = ordered.filter((s) => !attempted.has(s));
    if (deferred.length > 0) transient = true;
    return { proven: results.filter((r): r is ProvenSpace => r !== null), transient, refusedAny };
  };
  /** Proofs run in parallel. */
  const PROVE_CONCURRENCY = 6;
  /** Timeout for one space's proof. */
  const PROVE_SPACE_MS = 10_000;
  /** Timeout for a whole round of proofs. */
  const PROVE_ROUND_MS = 25_000;
  /** How long a stream missing some spaces runs before retrying them. */
  const REPROVE_MS = 30_000;
  /** Retry delay for spaces the host refused (e.g. after removal), in case access comes back. */
  const REFUSED_RETRY_MS = 5 * 60_000;
  /** A stream open this long counts as healthy and resets the backoff. */
  const HEALTHY_MS = 20_000;
  /** Longest silence (no frame, no ping) before the stream is treated as dead. */
  const QUIET_MS = 90_000;
  /**
   * Max spaces per stream, the syncer's limit. The list is ordered by
   * importance (open windows, then home, then chats), so the least recent
   * are cut.
   */
  const MAX_STREAM_SPACES = 100;
  /**
   * The syncer's /events body limit, minus some room for the surrounding
   * JSON. A space host can return a credential of any size, and an
   * oversized body would block the stream for every space. So proofs are
   * added in order while they fit in the space the push fields leave.
   */
  const MAX_EVENTS_BODY_BYTES = 256 * 1024 - 1024;
  /** Proofs larger than this are skipped. A normal one is about 2 KB. */
  const MAX_PROOF_BYTES = 8 * 1024;
  /** Split proofs into those that fit in `room` bytes and those that wait. */
  const fitProofs = (proven: ProvenSpace[], room: number) => {
    const sent: ProvenSpace[] = [];
    const waiting: ProvenSpace[] = [];
    let bytes = 0;
    for (const p of proven) {
      const { expiresAt: _expiresAt, ...proof } = p;
      const n = new TextEncoder().encode(JSON.stringify(proof)).length + 1;
      if (n > MAX_PROOF_BYTES) continue;
      if (sent.length < MAX_STREAM_SPACES && bytes + n <= room) {
        sent.push(p);
        bytes += n;
      } else {
        waiting.push(p);
      }
    }
    return { sent, waiting };
  };
  /** How often a set larger than the cap rotates to the spaces left out. */
  const ROTATE_MS = 5 * 60_000;
  /** Spaces sent on the last connection that the syncer didn't accept. */
  let leftOut: string[] = [];
  /** Spaces the last round of proofs didn't reach in time. */
  let deferred: string[] = [];
  const status = useLiveStatus.getState().set;
  /** Aborts the open stream, if any. The loop then reconnects. */
  let cutNow: (() => void) | null = null;
  const cutter = () => cutNow?.();
  reconnectors.set(did, (reconnectors.get(did) ?? new Set()).add(cutter));
  // A stream can stay open for days, so retry queued removals on a timer
  // as well as on reconnect.
  const removalRetries = setInterval(() => void retryPendingRemovals(did), PENDING_RETRY_MS);
  void (async () => {
    let delay = RECONNECT_MIN_MS;
    /** Consecutive streams our re-prove timer cut before they became healthy. */
    let quickReproves = 0;
    status("connecting");
    while (!controller.signal.aborted) {
      // Set on a 429. The wait is not jittered.
      let rateLimited = false;
      // Set when this iteration's stream is cut by our own re-prove timer.
      let reproving = false;
      /** When this iteration's stream opened; 0 if it never did. */
      let openedAt = 0;
      try {
        if (!asks()) {
          status("off");
          return;
        }
        const auth = await serviceAuthToken(did, LXM_EVENTS);
        if (controller.signal.aborted) return;
        // A refusal is permanent for this session. Other failures are retried.
        if (!auth.ok && auth.reason === "denied") {
          status("denied", `Your sign-in can't get live updates. ${auth.detail} Sign out and sign in again.`);
          useLiveStatus.getState().refuse(did);
          return;
        }
        if (auth.ok && useLiveStatus.getState().refusedDid === did) useLiveStatus.getState().refuse(null);
        if (!auth.ok) throw new Error(auth.detail);
        const { proven, transient, refusedAny } = await proveAccess();
        if (controller.signal.aborted) return;
        // Filled in before the request, once the push fields' size is known.
        let sent: ProvenSpace[] = [];
        let waiting: ProvenSpace[] = [];
        // Keep the stream open even with no proven spaces (a new account
        // with no home space yet), because invites arrive on it. Spaces
        // with temporary failures are retried next round.
        const conn = new AbortController();
        const stop = () => conn.abort();
        controller.signal.addEventListener("abort", stop, { once: true });
        cutNow = () => {
          reproving = true;
          conn.abort();
        };
        // Reconnect to re-prove soon if any space is missing, and always
        // before the earliest credential expires. Credentials (and their
        // registrations) usually last ten minutes, and a new one renews it.
        const wait = Math.min(
          transient ? REPROVE_MS : Infinity,
          refusedAny ? REFUSED_RETRY_MS : Infinity,
          ...proven.map((p) => Math.max(1_000, p.expiresAt - Date.now() - 60_000)),
        );
        let reprove = Number.isFinite(wait)
          ? setTimeout(() => {
              reproving = true;
              conn.abort();
            }, wait)
          : null;
        // The hello lists the spaces the syncer accepted. A space it
        // rejected (unresolvable DID document, bad proof) isn't live, so
        // retry it soon instead of waiting for the next renewal.
        let presented: string[] = [];
        /** Set once a lapsed registration has scheduled a reconnect. */
        let reregistering = false;
        /** Spaces whose lapsed registration this stream already handled. */
        const resynced = new Set<string>();
        const onFrame = (e: LiveEvent) => {
          if (e.kind === "hello" && typeof e.vapidKey === "string") usePushStatus.getState().setVapidKey(e.vapidKey);
          // Local preferences are newer than the syncer's push filter, so
          // reconnect once to send them.
          if (e.kind === "hello" && noteSyncerFilter(did, e.pushFilterRev)) {
            reproving = true;
            conn.abort();
            return;
          }
          if (e.kind === "hello" && Array.isArray(e.spaces)) {
            const taken = new Set(e.spaces.filter((s): s is string => typeof s === "string"));
            const missing = presented.filter((s) => !taken.has(s));
            leftOut = [...missing, ...waiting.map((p) => p.space)];
            // A new token means that space's credential was requested
            // without registering the syncer. Request it again now.
            const unregistered =
              e.tokens && typeof e.tokens === "object"
                ? rememberNotifyTokens(e.tokens).filter((s) => taken.has(s))
                : [];
            for (const space of unregistered) forgetSpaceCredential(did, space);
            // Retry spaces the syncer rejected soon. Spaces beyond the cap
            // rotate on a slower timer.
            const sooner =
              unregistered.length > 0
                ? 1_000
                : missing.length > 0
                  ? REPROVE_MS
                  : leftOut.length > 0
                    ? ROTATE_MS
                    : Infinity;
            if (sooner < wait) {
              if (reprove) clearTimeout(reprove);
              reprove = setTimeout(() => {
                reproving = true;
                conn.abort();
              }, sooner);
              if (missing.length > 0) status("open", `${missing.length} of ${presented.length} spaces not live yet`);
            }
          }
          // The space host's registration lapsed (for example, the desktop
          // slept through a renewal). Request the credential again, which
          // re-registers. A reconnect already scheduled is left alone.
          if (e.kind === "resync" && typeof e.space === "string" && presented.includes(e.space) && !resynced.has(e.space)) {
            resynced.add(e.space);
            forgetSpaceCredential(did, e.space);
            if (!reregistering) {
              reregistering = true;
              if (reprove) clearTimeout(reprove);
              reprove = setTimeout(() => {
                reproving = true;
                conn.abort();
              }, 1_000);
            }
          }
          deliver(e);
        };
        try {
          // The stored subscription may differ from the browser's.
          await syncLocalPush(did);
          const push = pushBodyFields(did);
          ({ sent, waiting } = fitProofs(proven, MAX_EVENTS_BODY_BYTES - new TextEncoder().encode(JSON.stringify(push)).length));
          presented = sent.map((p) => p.space);
          const res = await fetch(eventsUrl, {
            method: "POST",
            headers: {
              authorization: `Bearer ${auth.token}`,
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: JSON.stringify({
              spaces: sent.map(({ expiresAt: _expiresAt, ...proof }) => proof),
              ...push,
            }),
            signal: conn.signal,
          });
          // Don't retry a refusal for this set of spaces.
          if (res.status === 403) {
            status("denied", "Live updates refused the connection.");
            return;
          }
          if (res.status === 429) {
            // Rate limited. Retrying sooner would keep it limited.
            delay = RECONNECT_MAX_MS;
            rateLimited = true;
            throw new Error("Too many connections. Retrying in a minute.");
          }
          if (!res.ok || !res.body) throw new Error(`Live updates returned HTTP ${res.status}.`);

          status(
            "open",
            waiting.length > 0
              ? `Live for ${sent.length} of ${sent.length + waiting.length} spaces`
              : undefined,
          );
          openedAt = Date.now();
          // The syncer is reachable again, so send queued removals.
          void retryPendingRemovals(did);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          // The syncer pings every 25 seconds. A connection killed by sleep
          // or a network change can fail silently, so treat a long silence
          // as a dead connection.
          let quiet: ReturnType<typeof setTimeout> | null = null;
          const armQuiet = () => {
            if (quiet) clearTimeout(quiet);
            quiet = setTimeout(() => conn.abort(), QUIET_MS);
          };
          armQuiet();
          for (;;) {
            let chunk: ReadableStreamReadResult<Uint8Array>;
            try {
              chunk = await reader.read();
            } finally {
              if (quiet) clearTimeout(quiet);
            }
            const { done, value } = chunk;
            if (done) break;
            armQuiet();
            buffer += decoder.decode(value, { stream: true });
            let split;
            while ((split = buffer.indexOf("\n\n")) >= 0) {
              readFrame(buffer.slice(0, split), onFrame);
              buffer = buffer.slice(split + 2);
            }
          }
          // Closed by the server. A healthy stream reconnects quickly, and
          // one that closed at once backs off like a failure.
          if (!reproving && !controller.signal.aborted) status("reconnecting", "Live updates disconnected.");
        } finally {
          cutNow = null;
          if (reprove) clearTimeout(reprove);
          controller.signal.removeEventListener("abort", stop);
        }
      } catch (e) {
        if (controller.signal.aborted) return;
        if (!reproving) status("reconnecting", e instanceof Error ? e.message : String(e));
      }
      if (controller.signal.aborted) return;
      // A stream that ran for a while before ending (sleep, a network blip,
      // a credential renewal) resets the backoff.
      const healthy = openedAt > 0 && Date.now() - openedAt > HEALTHY_MS;
      if (healthy) {
        delay = RECONNECT_MIN_MS;
        quickReproves = 0;
      }
      // Cut by our own timer, so reconnect at once. Only for the first of
      // several short streams, so instantly expiring credentials can't
      // cause a tight loop.
      if (reproving && (healthy || quickReproves++ === 0)) continue;
      await new Promise((r) => setTimeout(r, rateLimited ? delay : jittered(delay)));
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    }
  })();

  return () => {
    const mine = reconnectors.get(did);
    mine?.delete(cutter);
    if (mine?.size === 0) reconnectors.delete(did);
    controller.abort();
    clearInterval(removalRetries);
    status("off");
  };
}

/** Test hooks only. */
export const __testing__ = { sequenceEvents };
