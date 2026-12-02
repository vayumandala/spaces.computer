/**
 * Web Push for the syncer, so people with no open tabs still get notified of
 * invites and chat messages. Uses RFC 8030 delivery, RFC 8291 payload
 * encryption (aes128gcm) and RFC 8292 VAPID (ES256), all with node:crypto.
 * The payload is only { kind, space? }, with no message text or names.
 */

import { createECDH, createPrivateKey, createPublicKey, createCipheriv, createSign, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SPACE_URI_PREFIX, fromLegacySpaceUri, holderOf, spaceAuthorityOf, spaceTypeOf } from "./protocol.mjs";

// ---- encodings and validation -----------------------------------------------

const b64u = (buf) => Buffer.from(buf).toString("base64url");

/** Decodes unpadded base64url of exactly `length` bytes. Returns null otherwise. */
function decodeKey(value, length) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== length || b64u(bytes) !== value) return null;
  return bytes;
}

/** Chat space URI: at:space/<did>/computer.spaces.chat/<key>. */
export const CHAT_TYPE = "computer.spaces.chat";
export const isChatSpace = (space) => space.startsWith(SPACE_URI_PREFIX) && spaceTypeOf(space) === CHAT_TYPE;
const authorityOf = spaceAuthorityOf;

export const MAX_ENDPOINT_LENGTH = 2048;

/**
 * Whether `endpoint` is an https URL on a known browser push service. The
 * syncer POSTs to this URL, so anything else (such as an internal address)
 * is rejected before it is stored.
 */
export function isPushEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return false;
  const host = url.hostname;
  return (
    host === "fcm.googleapis.com" ||
    host === "updates.push.services.mozilla.com" ||
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.apple\.com$/.test(host) ||
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.notify\.windows\.com$/.test(host)
  );
}

/** Parses a browser's PushSubscription JSON into { endpoint, p256dh, auth }. Returns null if invalid. */
export function parseSubscription(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { endpoint, keys } = value;
  if (!isPushEndpoint(endpoint) || !keys || typeof keys !== "object") return null;
  if (!decodeKey(keys.p256dh, 65) || !decodeKey(keys.auth, 16)) return null;
  // The browser's key must be on the curve, or encryption fails later.
  const point = decodeKey(keys.p256dh, 65);
  if (point[0] !== 4) return null;
  try {
    createPublicKey({
      key: { kty: "EC", crv: "P-256", x: b64u(point.subarray(1, 33)), y: b64u(point.subarray(33)) },
      format: "jwk",
    });
  } catch {
    return null;
  }
  return { endpoint, p256dh: keys.p256dh, auth: keys.auth };
}

// ---- VAPID (RFC 8292) -------------------------------------------------------

function vapidFromJwk(jwk) {
  if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256") return null;
  const x = decodeKey(jwk.x, 32);
  const y = decodeKey(jwk.y, 32);
  if (!x || !y || !decodeKey(jwk.d, 32)) return null;
  try {
    const privateKey = createPrivateKey({ key: jwk, format: "jwk" });
    return { privateKey, publicKey: b64u(Buffer.concat([Buffer.from([4]), x, y])) };
  } catch {
    return null;
  }
}

/**
 * Loads the server's P-256 key pair from `dir/vapid.json`, creating it on
 * first start (mode 0600, written to a temp file and renamed). The key is
 * kept so subscriptions made against it stay valid across restarts.
 */
export function loadVapid(dir) {
  const file = join(dir, "vapid.json");
  let text = null;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    // Only create a key when the file is missing. Other errors must not replace a key in use.
    if (e?.code !== "ENOENT") throw e;
  }
  if (text !== null) {
    let kept = null;
    try {
      kept = vapidFromJwk(JSON.parse(text));
    } catch {
      // not JSON
    }
    if (!kept) throw new Error(`${file} does not hold a P-256 key. Fix or remove it.`);
    // This is the service's signing key, so keep it owner-only even if it was placed by hand.
    chmodSync(file, 0o600);
    return kept;
  }
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  mkdirSync(dir, { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  rmSync(temp, { force: true });
  writeFileSync(temp, JSON.stringify(jwk), { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
  return vapidFromJwk(jwk);
}

const VAPID_LIFETIME_S = 12 * 3600;

/** Builds the `Authorization` header for a push to `endpoint`. */
export function vapidAuthorization(vapid, endpoint, subject, nowMs = Date.now()) {
  const header = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64u(
    JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + VAPID_LIFETIME_S, sub: subject }),
  );
  const input = `${header}.${claims}`;
  // ES256 signatures are the raw r || s pair, not DER.
  const sig = createSign("sha256").update(input).sign({ key: vapid.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${input}.${b64u(sig)}, k=${vapid.publicKey}`;
}

// ---- payload encryption (RFC 8291, aes128gcm) --------------------------------

const RECORD_SIZE = 4096;

/**
 * Builds a push body: the header (salt, record size, sender key) and one
 * encrypted record. `ephemeral` and `salt` are for tests.
 */
export function encryptPayload({ p256dh, auth }, plaintext, { ephemeral, salt } = {}) {
  const uaPublic = decodeKey(p256dh, 65);
  const authSecret = decodeKey(auth, 16);
  const data = Buffer.from(plaintext);
  if (!uaPublic || !authSecret) throw new Error("Bad subscription keys");
  if (data.length > RECORD_SIZE - 17 - 1) throw new Error("Payload too large");

  const ecdh = ephemeral ?? createECDH("prime256v1");
  if (!ephemeral) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const nonceSalt = salt ?? randomBytes(16);
  const cek = Buffer.from(hkdfSync("sha256", ikm, nonceSalt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, nonceSalt, Buffer.from("Content-Encoding: nonce\0"), 12));

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // 0x02 marks the last record (here, the only one).
  const record = Buffer.concat([cipher.update(Buffer.concat([data, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  nonceSalt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, record]);
}

/**
 * Converts push.json from an older syncer so every space URI (muted chats,
 * removal markers, rosters, proofs) uses the at:space/ form. The next save
 * writes it back in that form. Idempotent.
 */
export function legacyPushState(parsed) {
  if (!parsed || typeof parsed !== "object") return parsed;
  const keys = (o, f = fromLegacySpaceUri) =>
    o && typeof o === "object" ? Object.fromEntries(Object.entries(o).map(([k, v]) => [f(k), v])) : o;
  const filters = Object.fromEntries(
    Object.entries(parsed.filters ?? {}).map(([did, f]) => [
      did,
      f && typeof f === "object" && Array.isArray(f.muted) ? { ...f, muted: f.muted.map(fromLegacySpaceUri) } : f,
    ]),
  );
  return {
    ...parsed,
    filters,
    spaces: keys(parsed.spaces),
    rosters: keys(parsed.rosters),
    rosterRevs: keys(parsed.rosterRevs),
    // Removal markers are keyed `${did}\n${space}`.
    removals: keys(parsed.removals, (k) => {
      const at = k.indexOf("\n");
      return at < 0 ? k : `${k.slice(0, at)}\n${fromLegacySpaceUri(k.slice(at + 1))}`;
    }),
  };
}

/** Max entries in a preferences list (blocked, muted). See src/lib/spaces/preferences.ts. */
const MAX_LIST = 1000;
const FILTER_DID_RE = /^did:(plc|web):[A-Za-z0-9._%:-]{1,256}$/;
const isSpaceRef = (s) => typeof s === "string" && s.length <= 640 && s.startsWith(SPACE_URI_PREFIX);

/** A filter's revision is the preferences' updatedAt, as an ISO time. */
const FILTER_REV_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

/**
 * Parses the owner's preferences sent by a desktop: { reach, blocked, muted }.
 * A list over the cap (or one the desktop reports as overflowed) cannot be
 * applied in full, so the filter is closed and nothing is pushed. That is
 * safer than pushing something the person blocked. Returns null if malformed.
 */
function parseFilter(value) {
  if (!value || typeof value !== "object" || !["anyone", "contacts", "nobody", "open"].includes(value.reach)) return null;
  if (!Array.isArray(value.blocked) || !Array.isArray(value.muted)) return null;
  // Normalize to one fixed-width form so string order matches time order.
  const at = typeof value.rev === "string" && value.rev.length <= 40 && FILTER_REV_RE.test(value.rev) ? Date.parse(value.rev) : NaN;
  const rev = Number.isFinite(at) ? { rev: new Date(at).toISOString() } : {};
  // `closed` records that a stored filter overflowed. It must survive a
  // restart, or the emptied lists would let everything through.
  if (value.closed === true || value.overflow === true || value.blocked.length > MAX_LIST || value.muted.length > MAX_LIST) {
    const full = value.closed === true && value.full === true ? { full: true } : {};
    return { reach: "nobody", blocked: [], muted: [], closed: true, ...full, ...rev };
  }
  return {
    reach: value.reach,
    blocked: value.blocked.filter((d) => typeof d === "string" && FILTER_DID_RE.test(d)),
    muted: value.muted.filter(isSpaceRef),
    ...rev,
  };
}

/** Reach levels from most to least restrictive. Lower notifies for fewer invites. */
const REACH_ORDER = ["nobody", "contacts", "anyone", "open"];

/** Merges two filters into one that allows only what both allow. Keeps `held`'s revision. */
function stricter(held, older) {
  const rev = held.rev ? { rev: held.rev } : {};
  // A filter closed for lack of room has none of the owner's restrictions,
  // so the older copy's additions cannot be kept either. The result stays
  // closed (no longer marked as only closed for room) until a newer revision
  // arrives. Resending the held revision does not reopen it.
  if (held.closed || older.closed) return { reach: "nobody", blocked: [], muted: [], closed: true, ...rev };
  const blocked = [...new Set([...held.blocked, ...older.blocked])];
  const muted = [...new Set([...held.muted, ...older.muted])];
  if (blocked.length > MAX_LIST || muted.length > MAX_LIST) return { reach: "nobody", blocked: [], muted: [], closed: true, ...rev };
  const reach = REACH_ORDER[Math.min(REACH_ORDER.indexOf(held.reach), REACH_ORDER.indexOf(older.reach))];
  return { reach, blocked, muted, ...rev };
}

/** Whether the account's preferences let this notification through. */
function permitted(filter, job) {
  if (!filter || filter.closed) return false;
  if (job.kind === "invite") {
    // The syncer does not know contacts, so "contacts" reach does not notify.
    return (filter.reach === "anyone" || filter.reach === "open") && !filter.blocked.includes(job.from);
  }
  return !filter.muted.includes(job.space);
}

// ---- subscriptions, proofs and delivery -------------------------------------

const DAY_MS = 24 * 3600_000;
const SAVE_DELAY_MS = 500;
/** Delay before retrying a failed write. */
const RETRY_DELAY_MS = 5_000;
const SEND_TIMEOUT_MS = 10_000;

const envNumber = (name, fallback, min = 1) => Math.max(min, Number(process.env[name]) || fallback);
const MAX_DEVICES_PER_DID = 5;
const MAX_PUSH_ACCOUNTS = envNumber("MAX_PUSH_ACCOUNTS", 20_000);
/** Max accounts with push devices per holder. did:webs under one domain count together. */
const MAX_PUSH_ACCOUNTS_PER_HOLDER = envNumber("MAX_PUSH_ACCOUNTS_PER_HOLDER", 50);
/**
 * Max stored size of one account's filter, in bytes. A full filter of real
 * DIDs and chats (a thousand of each) is about 130 KB. Max-length entries
 * would be several times that, and all filters share one file.
 */
const MAX_FILTER_BYTES = envNumber("MAX_PUSH_FILTER_BYTES", 160 * 1024);
/** Max total size of all filters, in bytes. */
const MAX_FILTERS_BYTES = envNumber("MAX_PUSH_FILTERS_BYTES", 64 * 1024 * 1024);
const MAX_PUSH_SPACES = envNumber("MAX_PUSH_SPACES", 50_000);
const MAX_PROVEN_PER_SPACE = envNumber("MAX_PUSH_PROVEN_PER_SPACE", 200);
/**
 * Max chat proofs per holder (with a separate equal cap for proofs waiting
 * on a roster). Past it, that holder's oldest are dropped, so someone in more
 * chats than this gets pushes for the most recently proven ones.
 */
const MAX_PUSH_SPACES_PER_HOLDER = envNumber("MAX_PUSH_SPACES_PER_HOLDER", 1000);
/** Max members in one roster. A bigger roster is rejected and only the owner gets pushes. */
export const MAX_ROSTER_MEMBERS = 1000;
/** Max members across all rosters. Past it, the sender's oldest rosters are dropped first. */
const MAX_ROSTER_ENTRIES = envNumber("MAX_PUSH_ROSTER_ENTRIES", 200_000);
/** Max members across one owner's rosters. Past it, that owner's oldest rosters are dropped. */
const MAX_OWNER_ROSTER_ENTRIES = envNumber("MAX_PUSH_ROSTER_ENTRIES_PER_OWNER", 20_000);
/** Max rosters per owner. Past it, that owner's oldest are dropped. */
const MAX_OWNER_ROSTERS = envNumber("MAX_PUSH_ROSTERS_PER_OWNER", 1000);
const PROOF_TTL_MS = 7 * DAY_MS;
const PER_PAIR_MS = 60_000;
/** Longer than any credential lifetime (an hour at most), plus 10 minutes for clock skew. */
const REMOVAL_MEMORY_MS = 70 * 60_000;
/**
 * A credential must be issued at least this long after a removal to count,
 * since the host's clock may be behind ours. A member re-added within the
 * margin proves access with their next credential.
 */
const CREDENTIAL_SKEW_MS = 60_000;
/**
 * Limits for proofs from accounts not on a chat's roster. A newly added
 * member can connect before the owner's new roster arrives. These are kept
 * in memory only, up to this many per chat (oldest dropped) and for this long.
 */
const MAX_PENDING_PER_SPACE = 50;
const PENDING_PROOF_MS = 3600_000;
/** A revision is a time in ms on the owner's clock. */
export const isRev = (rev) => Number.isSafeInteger(rev) && rev > 0;
const GLOBAL_PER_MIN = envNumber("MAX_PUSHES_PER_MIN", 600);
const MAX_CONCURRENT = 8;
const MAX_QUEUED = 1000;

/**
 * A space -> Map(did -> entry) table with per-holder counts. `at(entry)`
 * orders entries (oldest dropped first). `seen(entry)` is the time passed to
 * `lapsed(time)`. `stats` counts entries dropped to stay within the caps.
 */
function proofTable({ maxSpaces, maxPerSpace, perHolder, at, seen = at, lapsed }) {
  const bySpace = new Map();
  /** holder -> Map(`${did}\n${space}` -> [did, space]), oldest first. */
  const byHolder = new Map();
  /** n -> Set(holder) of holders with n entries, so the largest is found without a scan. */
  const holding = new Map();
  let most = 0;
  /**
   * Lower bound on entry times (exact after each scan). A full table only
   * scans for lapsed entries when one could exist.
   */
  let earliest = Infinity;
  const stats = { overShare: 0, forRoom: 0 };

  function recount(holder, from, to) {
    if (from) {
      const set = holding.get(from);
      set.delete(holder);
      if (!set.size) holding.delete(from);
    }
    if (to) {
      if (!holding.has(to)) holding.set(to, new Set());
      holding.get(to).add(holder);
    }
    if (to > most) most = to;
    while (most && !holding.has(most)) most -= 1;
  }

  function remove(did, space) {
    const who = bySpace.get(space);
    if (!who?.delete(did)) return false;
    if (!who.size) bySpace.delete(space);
    const holder = holderOf(did);
    const mine = byHolder.get(holder);
    mine.delete(`${did}\n${space}`);
    recount(holder, mine.size + 1, mine.size);
    if (!mine.size) byHolder.delete(holder);
    return true;
  }

  /** The holder's oldest entry, as [did, space, time]. */
  function oldestOf(holder) {
    let found = null;
    for (const [did, space] of byHolder.get(holder)?.values() ?? []) {
      const t = at(bySpace.get(space).get(did));
      if (!found || t < found[2]) found = [did, space, t];
    }
    return found;
  }

  const dropOldest = (holder) => {
    const [did, space] = oldestOf(holder);
    remove(did, space);
  };

  /**
   * Frees one space: the holder's space with the fewest proofs (oldest on a
   * tie), with all proofs in it. Removing single proofs instead could take one
   * from every space in the table before any space was freed.
   */
  function dropSpaceOf(holder) {
    let pick = null;
    for (const [did, space] of byHolder.get(holder).values()) {
      const who = bySpace.get(space);
      const t = at(who.get(did));
      if (!pick || who.size < pick.n || (who.size === pick.n && t < pick.t)) pick = { space, n: who.size, t };
    }
    for (const did of [...bySpace.get(pick.space).keys()]) remove(did, pick.space);
    return pick.n;
  }

  function prune(gone) {
    let changed = false;
    let low = Infinity;
    for (const [space, who] of [...bySpace]) {
      for (const [did, entry] of [...who]) {
        if (gone(did, entry) && remove(did, space)) changed = true;
        else low = Math.min(low, seen(entry));
      }
    }
    earliest = low;
    return changed;
  }

  function put(did, space, entry) {
    const holder = holderOf(did);
    const key = `${did}\n${space}`;
    let who = bySpace.get(space);
    if (who?.has(did)) {
      // Refresh: this becomes the holder's newest entry.
      who.set(did, entry);
      earliest = Math.min(earliest, seen(entry));
      const mine = byHolder.get(holder);
      mine.delete(key);
      mine.set(key, [did, space]);
      return;
    }
    while ((byHolder.get(holder)?.size ?? 0) >= perHolder) {
      // Older than all the holder's entries, so it would be dropped first anyway.
      if (at(entry) < oldestOf(holder)[2]) {
        stats.overShare += 1;
        return;
      }
      dropOldest(holder);
      stats.overShare += 1;
    }
    // Dropping may have emptied this space via another of the holder's accounts.
    who = bySpace.get(space);
    if (!who) {
      if (bySpace.size >= maxSpaces && lapsed(earliest)) prune((_, e) => lapsed(seen(e)));
      while (bySpace.size >= maxSpaces) {
        const own = byHolder.get(holder)?.size ?? 0;
        stats.forRoom += dropSpaceOf(own >= most ? holder : holding.get(most).values().next().value);
      }
      who = new Map();
      bySpace.set(space, who);
    }
    who.set(did, entry);
    earliest = Math.min(earliest, seen(entry));
    const mine = byHolder.get(holder) ?? new Map();
    byHolder.set(holder, mine);
    mine.set(key, [did, space]);
    recount(holder, mine.size - 1, mine.size);
    while (who.size > maxPerSpace) {
      const oldest = [...who].reduce((a, b) => (at(b[1]) < at(a[1]) ? b : a))[0];
      remove(oldest, space);
    }
  }

  return {
    get: (space) => bySpace.get(space),
    spaces: () => bySpace.entries(),
    size: () => bySpace.size,
    put,
    remove,
    prune,
    /** Drops all of `did`'s entries. */
    forget(did) {
      for (const [d, space] of [...(byHolder.get(holderOf(did))?.values() ?? [])]) if (d === did) remove(d, space);
    },
    stats,
  };
}

/**
 * Push state and delivery. `online(did)` returns whether the account has an
 * open stream (so it does not need a push). `denied(did)` returns whether it
 * is on the deny list. `send` is a fetch-like transport that tests replace.
 */
export function createPush({
  dir,
  subject,
  online,
  denied,
  send = fetch,
  now = Date.now,
  // Roster caps; tests pass small ones.
  maxRosterEntries = MAX_ROSTER_ENTRIES,
  maxOwnerRosterEntries = MAX_OWNER_ROSTER_ENTRIES,
  maxOwnerRosters = MAX_OWNER_ROSTERS,
  // Filter and account caps; tests pass small ones.
  maxFilterBytes = MAX_FILTER_BYTES,
  maxFiltersBytes = MAX_FILTERS_BYTES,
  maxAccountsPerHolder = MAX_PUSH_ACCOUNTS_PER_HOLDER,
  // Proof caps; tests pass small ones.
  maxProofSpaces = MAX_PUSH_SPACES,
  maxSpacesPerHolder = MAX_PUSH_SPACES_PER_HOLDER,
}) {
  // online(did, space): the account has an open stream (watching `space`, if given).
  const file = join(dir, "push.json");
  const vapid = loadVapid(dir);
  /** did -> [{ endpoint, p256dh, auth }], newest last. */
  let devices = new Map();
  /** did -> { reach, blocked }: which invites may notify, from the account's preferences. */
  let filters = new Map();
  /** did -> stored filter size, plus the total. */
  const filterSizes = new Map();
  let filtersBytes = 0;
  /**
   * Stores `filter` for `did`. If it is over its size cap or the remaining
   * total, a closed filter is stored instead, so nothing is pushed to that
   * account rather than something its owner blocked.
   */
  function holdFilter(did, filter, merged = false) {
    dropFilter(did);
    let size = Buffer.byteLength(JSON.stringify(filter));
    // A filter that is already closed is stored as is. It is only a few
    // bytes, and re-closing it for room would wrongly mark a permanently
    // closed filter as retryable.
    if (!filter.closed && (size > maxFilterBytes || filtersBytes + size > maxFiltersBytes)) {
      // `full` means closed for room, not by the owner, so a resend of the
      // same copy is retried instead of merged. Not set after a merge, since
      // the copy alone would lose the blocks merged into it.
      const full = merged ? {} : { full: true };
      filter = { reach: "nobody", blocked: [], muted: [], closed: true, ...full, ...(filter.rev ? { rev: filter.rev } : {}) };
      size = Buffer.byteLength(JSON.stringify(filter));
    }
    filters.set(did, filter);
    filterSizes.set(did, size);
    filtersBytes += size;
  }
  function dropFilter(did) {
    filtersBytes -= filterSizes.get(did) ?? 0;
    filterSizes.delete(did);
    filters.delete(did);
  }
  /** space -> Map(did -> last proven time, ms). */
  const proven = proofTable({
    maxSpaces: maxProofSpaces,
    maxPerSpace: MAX_PROVEN_PER_SPACE,
    perHolder: maxSpacesPerHolder,
    at: (at) => at,
    lapsed: (t) => t <= now() - PROOF_TTL_MS,
  });
  /** space -> Set(did): members from the owner's latest roster, excluding the owner. Oldest first. */
  const rosters = new Map();
  /** space -> revision of the stored roster. */
  const rosterRevs = new Map();
  let rosterEntries = 0;
  /** owner -> { spaces: Set(space), oldest first; entries: total members across them }. */
  const owners = new Map();
  /**
   * `${did}\n${space}` -> { at, rev }: when a removal was received (ms, local
   * clock) and the owner's revision for it. Kept only as long as an older
   * credential could still be presented.
   */
  const removed = new Map();
  /** space -> Map(did -> { at, iat }): proofs from accounts not on the roster. In memory only. */
  const pending = proofTable({
    maxSpaces: maxProofSpaces,
    maxPerSpace: MAX_PENDING_PER_SPACE,
    perHolder: maxSpacesPerHolder,
    // Ordered by credential time, like proofs. Dropped an hour after arrival.
    at: (held) => (Number.isFinite(held.iat) ? Math.min(held.iat, held.at) : held.at),
    seen: (held) => held.at,
    lapsed: (t) => now() - t >= PENDING_PROOF_MS,
  });
  const stats = { sent: 0, failed: 0 };

  try {
    chmodSync(file, 0o600);
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  // Start empty only if the file is missing. If it cannot be read or parsed,
  // fail startup and leave the file alone. Starting empty would overwrite
  // every account's devices, filters and rosters on the next save.
  let text = null;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") throw new Error(`push state ${file} could not be read (${e?.code ?? e}). Fix or move it aside.`);
  }
  /** Set when the caps dropped proofs from the file, so it gets rewritten. */
  let trimmed = false;
  if (text !== null) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(`push state ${file} is not valid JSON. Fix or move it aside.`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`push state ${file} is not an object. Fix or move it aside.`);
    }
    const parsed = legacyPushState(raw);
    for (const [did, list] of Object.entries(parsed?.devices ?? {})) {
      const kept = (Array.isArray(list) ? list : []).map(parseStored).filter(Boolean).slice(-MAX_DEVICES_PER_DID);
      if (kept.length) devices.set(did, kept);
    }
    for (const [did, f] of Object.entries(parsed?.filters ?? {})) {
      const filter = devices.has(did) ? parseFilter(f) : null;
      if (filter) holdFilter(did, filter);
    }
    // Keep removal markers across restarts while a credential issued before
    // the removal could still be presented.
    for (const [key, mark] of Object.entries(parsed?.removals ?? {})) {
      // Pushes are only for chats. Drop markers an older version kept for
      // other space types.
      if (!isChatSpace(key.split("\n")[1] ?? "")) continue;
      if (Number.isFinite(mark?.at) && isRev(mark?.rev) && now() - mark.at < REMOVAL_MEMORY_MS) {
        removed.set(key, { at: mark.at, rev: mark.rev });
      }
    }
    const revs = parsed?.rosterRevs ?? {};
    for (const [space, list] of Object.entries(parsed?.rosters ?? {})) {
      if (!isChatSpace(space) || !Array.isArray(list) || list.length > MAX_ROSTER_MEMBERS || !isRev(revs[space])) continue;
      putRoster(space, list.filter((d) => typeof d === "string" && FILTER_DID_RE.test(d)), revs[space]);
    }
    // Load oldest first under the current caps. A file written before a cap
    // existed, or with larger caps, keeps each holder's newest proofs.
    const cutoff = now() - PROOF_TTL_MS;
    const kept = [];
    for (const [space, who] of Object.entries(parsed?.spaces ?? {})) {
      for (const [did, at] of Object.entries(who ?? {})) if (Number.isFinite(at) && at > cutoff) kept.push([did, space, at]);
    }
    kept.sort((a, b) => a[2] - b[2]);
    for (const [did, space, at] of kept) proven.put(did, space, at);
    let left = 0;
    for (const [, who] of proven.spaces()) left += who.size;
    trimmed = left < kept.length;
  }

  function parseStored(entry) {
    return entry && parseSubscription({ endpoint: entry.endpoint, keys: { p256dh: entry.p256dh, auth: entry.auth } });
  }

  // -- persistence (same scheme as invites): changes are counted, writes are
  // coalesced, a removal is acknowledged only once it is on disk, and there
  // is a synchronous flush at exit.
  /** Changes made, and how many are on disk. */
  let changeGen = 0;
  let savedGen = 0;
  /** The running write loop, or null. */
  let writeLoop = null;
  /** Callers waiting for their change to reach disk. */
  let waiters = [];
  let timer = null;
  let retryTimer = null;

  const snapshot = () =>
    JSON.stringify({
      devices: Object.fromEntries(devices),
      filters: Object.fromEntries(filters),
      spaces: Object.fromEntries([...proven.spaces()].map(([space, who]) => [space, Object.fromEntries(who)])),
      removals: Object.fromEntries(removed),
      rosters: Object.fromEntries([...rosters].map(([space, who]) => [space, [...who]])),
      rosterRevs: Object.fromEntries(rosterRevs),
    });

  /** Incremented by each synchronous flush, so a background write started earlier does not overwrite it. */
  let flushes = 0;

  async function writeSnapshot() {
    const before = flushes;
    await mkdir(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    await rm(tmp, { force: true });
    await writeFile(tmp, snapshot(), { mode: 0o600, flag: "wx" });
    // The rename is the commit. It is synchronous, so no flush can run in
    // between and an older snapshot cannot replace a newer one.
    if (flushes !== before) {
      // Superseded. Delete the temp file so endpoints and keys are not left behind.
      await rm(tmp, { force: true });
      return;
    }
    renameSync(tmp, file);
  }

  function settleWaiters(gen, error) {
    const left = [];
    for (const w of waiters) {
      if (w.gen > gen) left.push(w);
      else if (error) w.reject(error);
      else w.resolve();
    }
    waiters = left;
  }

  /**
   * Writes until every change so far is on disk. A failed write rejects the
   * callers its snapshot covered. Unsaved changes are retried a few seconds
   * later.
   */
  function runWrites() {
    if (writeLoop || savedGen >= changeGen) return;
    writeLoop = (async () => {
      try {
        while (savedGen < changeGen) {
          // Read before the write, so the snapshot includes at least this generation.
          const gen = changeGen;
          try {
            await writeSnapshot();
          } catch (e) {
            console.error("push: persist failed:", e.message);
            settleWaiters(gen, e);
            if (waiters.length === 0) break;
            continue;
          }
          savedGen = Math.max(savedGen, gen);
          settleWaiters(gen);
        }
      } finally {
        writeLoop = null;
        if (savedGen < changeGen && !retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            runWrites();
          }, RETRY_DELAY_MS);
          retryTimer.unref?.();
        }
      }
    })();
  }

  /** Resolves once every change made so far is on disk; rejects if that write fails. */
  function saved() {
    const gen = changeGen;
    if (savedGen >= gen) return Promise.resolve();
    return new Promise((resolve, reject) => {
      waiters.push({ gen, resolve, reject });
      runWrites();
    });
  }

  function saveSoon() {
    changeGen += 1;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      runWrites();
    }, SAVE_DELAY_MS);
    timer.unref?.();
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (savedGen >= changeGen) return;
    const gen = changeGen;
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = `${file}.flush.tmp`;
      rmSync(tmp, { force: true });
      writeFileSync(tmp, snapshot(), { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
      // Only a successful flush cancels an older background write.
      flushes += 1;
      savedGen = Math.max(savedGen, gen);
      settleWaiters(gen);
    } catch (e) {
      console.error("push: persist failed:", e.message);
    }
  }

  if (trimmed) saveSoon();

  // -- devices
  function removeEndpoint(endpoint, onlyDid, exceptDid) {
    let changed = false;
    for (const [did, list] of devices) {
      if ((onlyDid && did !== onlyDid) || did === exceptDid) continue;
      const kept = list.filter((d) => d.endpoint !== endpoint);
      if (kept.length === list.length) continue;
      changed = true;
      if (kept.length) devices.set(did, kept);
      else {
        devices.delete(did);
        forgetProofs(did);
      }
    }
    if (changed) saveSoon();
    return changed;
  }

  function forgetProofs(did) {
    dropFilter(did);
    proven.forget(did);
    pending.forget(did);
  }

  const dropPending = (did, space) => pending.remove(did, space);

  /** Adds or refreshes a device for this account. A device belongs to one account at a time. */
  function addDevice(did, subscription) {
    const sub = parseSubscription(subscription);
    if (!sub) return false;
    const mine = devices.get(did) ?? [];
    const same = mine.find((d) => d.endpoint === sub.endpoint);
    if (same && same.p256dh === sub.p256dh && same.auth === sub.auth) return true;
    if (!mine.length && !devices.has(did)) {
      if (devices.size >= MAX_PUSH_ACCOUNTS) return false;
      const holder = holderOf(did);
      let theirs = 0;
      for (const other of devices.keys()) if (holderOf(other) === holder) theirs += 1;
      if (theirs >= maxAccountsPerHolder) return false;
    }
    removeEndpoint(sub.endpoint, null, did);
    const list = (devices.get(did) ?? []).filter((d) => d.endpoint !== sub.endpoint);
    list.push(sub);
    while (list.length > MAX_DEVICES_PER_DID) list.shift();
    devices.set(did, list);
    saveSoon();
    return true;
  }

  function removeDevice(did, endpoint) {
    if (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
    return removeEndpoint(endpoint, did);
  }

  /** Whether `did` may get pushes for `space`: the owner or someone on its roster. */
  function eligible(did, space) {
    return did === authorityOf(space) || rosters.get(space)?.has(did) === true;
  }

  /** Removes a roster and its count against the owner. */
  function dropRoster(space) {
    const who = rosters.get(space);
    if (!who) return;
    rosters.delete(space);
    rosterRevs.delete(space);
    rosterEntries -= who.size;
    const owner = holderOf(authorityOf(space));
    const mine = owners.get(owner);
    mine.spaces.delete(space);
    mine.entries -= who.size;
    if (!mine.spaces.size) owners.delete(owner);
  }

  /**
   * Stores a roster as the owner's newest. Room is made only by dropping the
   * same owner's oldest rosters (did:web owners grouped by domain), so one
   * owner cannot evict another's. Returns false if the table is full and the
   * owner has none of its own to drop.
   */
  function putRoster(space, members, rev) {
    const authority = authorityOf(space);
    const owner = holderOf(authority);
    const next = new Set(members.filter((d) => d !== authority));
    dropRoster(space);
    const mine = owners.get(owner) ?? { spaces: new Set(), entries: 0 };
    const full = () => rosters.size >= MAX_PUSH_SPACES || rosterEntries + next.size > maxRosterEntries;
    // A chat whose roster is dropped for room only pushes to its owner until the roster is resent.
    while (
      mine.spaces.size &&
      (mine.spaces.size >= maxOwnerRosters || mine.entries + next.size > maxOwnerRosterEntries || full())
    ) {
      dropRoster(mine.spaces.values().next().value);
    }
    if (full() || next.size > maxOwnerRosterEntries) return false;
    rosters.set(space, next);
    rosterRevs.set(space, rev);
    rosterEntries += next.size;
    mine.spaces.add(space);
    mine.entries += next.size;
    owners.set(owner, mine);
    return true;
  }

  /** Removes `did`'s proof for `space` and any queued pushes to it for that space. */
  function dropProof(did, space) {
    if (proven.remove(did, space)) saveSoon();
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].did === did && queue[i].space === space) queue.splice(i, 1);
    }
  }

  /**
   * Replaces a chat's roster with the owner's member list as of revision
   * `rev`. A roster that is not newer than the stored one is ignored.
   * Returns true if the roster was stored.
   */
  function setRoster(space, members, rev) {
    if (!isChatSpace(space) || !Array.isArray(members) || members.length > MAX_ROSTER_MEMBERS || !isRev(rev)) return false;
    if ((rosterRevs.get(space) ?? 0) >= rev) return false;
    const kept = putRoster(
      space,
      members.filter((did) => (removed.get(`${did}\n${space}`)?.rev ?? 0) < rev),
      rev,
    );
    for (const did of [...(proven.get(space)?.keys() ?? [])]) {
      if (!eligible(did, space)) dropProof(did, space);
    }
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].space === space && !eligible(queue[i].did, space)) queue.splice(i, 1);
    }
    const at = now();
    for (const [did, held] of [...(pending.get(space) ?? [])]) {
      if (at - held.at >= PENDING_PROOF_MS) dropPending(did, space);
      else if (eligible(did, space)) {
        dropPending(did, space);
        if (issuedAfterRemoval(did, space, held.iat)) {
          prove(did, space, Number.isFinite(held.iat) ? Math.min(held.iat, held.at) : held.at);
        }
      }
    }
    saveSoon();
    return kept;
  }

  /**
   * Records that `did` is no longer a member of `space` as of the owner's
   * revision `rev`. Removes them from the roster and drops their proof and
   * any queued pushes for that space, even if the stored roster is newer.
   */
  function forgetMember(did, space, rev) {
    if (!isRev(rev) || !isChatSpace(space)) return false;
    // A credential issued before this (cached by the member, or still being
    // verified) must not restore the proof. recordProofs rejects it. A roster
    // no newer than this or the stored one must not re-add them either.
    // setRoster handles that.
    const key = `${did}\n${space}`;
    const before = removed.get(key);
    removed.delete(key);
    if (removed.size >= MAX_PUSH_SPACES) removed.delete(removed.keys().next().value);
    removed.set(key, { at: now(), rev: Math.max(rev, before?.rev ?? 0, rosterRevs.get(space) ?? 0) });
    if (rosters.get(space)?.delete(did)) {
      rosterEntries -= 1;
      owners.get(holderOf(authorityOf(space))).entries -= 1;
    }
    dropPending(did, space);
    saveSoon();
    dropProof(did, space);
    return true;
  }

  /**
   * Whether a credential issued at `iat` (ms) can prove `did` reads `space`.
   * It must be issued after the last removal plus the clock-skew margin.
   */
  function issuedAfterRemoval(did, space, iat) {
    return (removed.get(`${did}\n${space}`)?.at ?? -Infinity) + CREDENTIAL_SKEW_MS <= iat;
  }

  /** Records that `did` can read `space` as of `at`. */
  function prove(did, space, at) {
    const before = proven.get(space)?.get(did);
    if (before !== undefined && at - before < 3600_000) return;
    proven.put(did, space, at);
    saveSoon();
  }

  /** Holds a proof from someone not on the roster until a roster lists them. */
  function holdPending(did, space, at, iat) {
    const held = pending.get(space)?.get(did);
    // Keep the later issue time, so re-presenting an older credential does not shorten the proof.
    pending.put(did, space, { at, iat: held && held.iat > iat ? held.iat : iat });
  }

  /**
   * Records that `did` can read each of `spaces` (chats only). `issued` maps
   * a space to the issue time (ms) of the credential presented for it. A
   * missing time means now.
   */
  function recordProofs(did, spaces, issued) {
    if (!devices.has(did)) return;
    const at = now();
    for (const space of spaces) {
      if (!isChatSpace(space)) continue;
      const iat = issued?.get(space) ?? at;
      if (!issuedAfterRemoval(did, space, iat)) continue;
      const asOf = Number.isFinite(iat) ? Math.min(iat, at) : at;
      if (rosters.has(space) && !eligible(did, space)) holdPending(did, space, at, iat);
      else prove(did, space, asOf);
    }
  }

  function sweep() {
    const cutoff = now() - PROOF_TTL_MS;
    let changed = proven.prune((did, at) => at <= cutoff || !devices.has(did));
    for (const [key, { at }] of removed) {
      if (now() - at < REMOVAL_MEMORY_MS) continue;
      removed.delete(key);
      changed = true;
    }
    pending.prune((_, held) => now() - held.at >= PENDING_PROOF_MS);
    for (const [key, at] of lastSent) if (now() - at >= PER_PAIR_MS) lastSent.delete(key);
    if (changed) saveSoon();
  }
  setInterval(sweep, 10 * 60_000).unref?.();

  // -- delivery
  const lastSent = new Map(); // `${did}\n${space ?? ""}` -> ms
  let minute = { start: 0, count: 0 };
  const queue = [];
  let running = 0;

  /** Whether this account can get another push for this space (or for invites) yet. */
  function pairFree(did, space) {
    const last = lastSent.get(`${did}\n${space ?? ""}`);
    return last === undefined || now() - last >= PER_PAIR_MS;
  }

  /** Takes one send from the per-minute budget. Charged per device. */
  function spendBudget() {
    const at = now();
    if (at - minute.start >= 60_000) minute = { start: at, count: 0 };
    if (minute.count >= GLOBAL_PER_MIN) return false;
    minute.count += 1;
    return true;
  }

  async function deliver(device, body, ttl) {
    try {
      const res = await send(device.endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        headers: {
          authorization: vapidAuthorization(vapid, device.endpoint, subject, now()),
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: String(ttl),
          urgency: "normal",
        },
        body: encryptPayload(device, body),
      });
      // Discard the body to free the connection.
      res.body?.cancel?.().catch?.(() => {});
      if (res.status >= 200 && res.status < 300) stats.sent += 1;
      else {
        stats.failed += 1;
        // The subscription is gone (revoked by the person or dropped by the browser).
        if (res.status === 404 || res.status === 410) removeEndpoint(device.endpoint);
      }
    } catch {
      stats.failed += 1;
    }
  }

  function pump() {
    while (running < MAX_CONCURRENT && queue.length) {
      const job = queue.shift();
      // The device may have been removed or moved to another account while queued.
      if (!devices.get(job.did)?.some((d) => d.endpoint === job.device.endpoint)) continue;
      // The owner's preferences may also have changed.
      if (!permitted(filters.get(job.did), job)) continue;
      running += 1;
      void deliver(job.device, job.body, job.ttl).finally(() => {
        running -= 1;
        pump();
      });
    }
  }

  /** Queues a push to each of `did`'s devices. Does not wait for delivery. */
  function enqueue(did, space, payload, ttl, from) {
    const list = devices.get(did);
    if (!list?.length || denied(did) || online(did, space)) return;
    if (!permitted(filters.get(did), { kind: payload.kind, from, space })) return;
    if (!pairFree(did, space)) return;
    const body = JSON.stringify(payload);
    let queued = false;
    for (const device of list) {
      if (queue.length >= MAX_QUEUED || !spendBudget()) {
        stats.failed += 1;
        continue;
      }
      queue.push({ did, device, body, ttl, kind: payload.kind, from, space });
      queued = true;
    }
    if (queued) lastSent.set(`${did}\n${space ?? ""}`, now());
    pump();
  }

  return {
    vapidPublicKey: vapid.publicKey,
    addDevice,
    removeDevice,
    recordProofs,
    forgetMember,
    setRoster,
    /**
     * Sets the account's invite reach, blocked senders and muted chats, sent
     * from any of its desktops. Only stored for accounts with a device. A copy
     * no newer than the stored one is merged with it and cannot undo a block.
     */
    setFilter(did, value) {
      let filter = parseFilter(value);
      if (!filter || !devices.has(did)) return;
      const before = filters.get(did);
      // Equal revisions merge too. A merge keeps the stored revision, and a
      // resend of the copy it was merged from must not undo it.
      // A filter closed for lack of room holds none of the owner's settings,
      // so a resend of the same revision is retried as is.
      const retry = before?.full === true && filter.rev === before.rev;
      const merged = !!before?.rev && (filter.rev ?? "") <= before.rev && !retry;
      if (merged) filter = stricter(before, filter);
      if (before && JSON.stringify(before) === JSON.stringify(filter)) return;
      holdFilter(did, filter, merged);
      saveSoon();
    },
    /** Called when an invite has been accepted for `to`. */
    notifyInvite(to, from) {
      // The desktop drops invites its owner's preferences block, so a push for
      // one would point at nothing. No push is sent without preferences.
      enqueue(to, null, { kind: "invite" }, DAY_MS / 1000, from);
    },
    /** Called when a chat space had a write (by `writer`, if known) or its registration expired. */
    notifyChat(space, writer) {
      if (!isChatSpace(space)) return;
      const cutoff = now() - PROOF_TTL_MS;
      for (const [did, at] of proven.get(space) ?? []) {
        if (did === writer || at <= cutoff || !eligible(did, space)) continue;
        enqueue(did, space, { kind: "chat", space }, 3600);
      }
    },
    saved,
    /** The stored filter revision for an account with push devices ("" if none). Null if it has no devices. */
    filterRev: (did) => (devices.has(did) ? (filters.get(did)?.rev ?? "") : null),
    counts: () => ({
      pushDevices: [...devices.values()].reduce((n, l) => n + l.length, 0),
      pushesSent: stats.sent,
      pushesFailed: stats.failed,
      pushChats: proven.size(),
      // Proofs dropped to stay within the caps: over a holder's share, or for room in a full table.
      pushProofsOverShare: proven.stats.overShare,
      pushProofsForRoom: proven.stats.forRoom,
      pushPendingOverShare: pending.stats.overShare,
      pushPendingForRoom: pending.stats.forRoom,
    }),
    flush,
    sweep,
    idle: () => running === 0 && queue.length === 0,
  };
}
