/**
 * The space syncer: change notices and invites for open desktops. Space
 * hosts push repo and space revisions here on every write. The daemon fans
 * each notice out over SSE to the desktops that proved they can read that
 * space, and holds invites until the recipient's desktop picks them up.
 */

import { createServer } from "node:http";
import { chmodSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify as nodeVerify } from "node:crypto";
import { join } from "node:path";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import {
  credentialSigningKey,
  DID_RE,
  holderOf,
  streamRoom,
  isCompressedKeyMultibase,
  isNotifyToken,
  notifyToken,
  parseSpaceUpdate,
  SPACE_URI_RE,
  fromLegacySpaceUri,
  spaceAuthorityOf,
  verifyEventSpaceAccess,
} from "./protocol.mjs";
import { fetchPinned } from "./pinned-fetch.mjs";
import { isPublicAddress } from "./public-address.mjs";
import { MAX_ROSTER_MEMBERS, createPush, isChatSpace, isRev } from "./push.mjs";

/**
 * Resolve names with c-ares directly instead of getaddrinfo, so a slow
 * nameserver only delays its own lookup and does not tie up the libuv
 * threads that file reads share. Each try has a timeout and the whole
 * lookup has a deadline.
 */
const resolver = new Resolver({ timeout: 2_000, tries: 2 });
const DNS_DEADLINE_MS = 6_000;

/** All A and AAAA addresses for a name. Empty if it has neither. */
async function addressesOf(name) {
  if (isIP(name)) return [{ address: name, family: isIP(name) }];
  const of = (asked, family) =>
    asked.then(
      (list) => list.map((address) => ({ address, family })),
      (e) => {
        if (e?.code === "ENODATA" || e?.code === "ENOTFOUND") return [];
        throw e;
      },
    );
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("lookup timed out")), DNS_DEADLINE_MS);
  });
  try {
    const [v4, v6] = await Promise.race([Promise.all([of(resolver.resolve4(name), 4), of(resolver.resolve6(name), 6)]), deadline]);
    return [...v4, ...v6];
  } finally {
    clearTimeout(timer);
  }
}

const PUBLIC_HOST = process.env.PUBLIC_HOST ?? "syncer.spaces.computer";
const SERVICE_DID = `did:web:${PUBLIC_HOST}`;
const SERVICE_ID = `${SERVICE_DID}#atproto_space_syncer`;
const PORT = Number(process.env.PORT ?? 3101);
const HOST = process.env.HOST?.trim() || "127.0.0.1";
const DATA_DIR = process.env.DATA_DIR ?? "/data";
const PLC_URL = process.env.PLC_URL ?? "https://plc.directory";
const ALLOWED_ORIGINS = (
  process.env.ALLOWED_ORIGINS ??
  "https://spaces.computer,http://127.0.0.1:4000,http://localhost:4000,http://127.0.0.1:3000,http://localhost:3000"
)
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

// Number of reverse proxies in front of this service (default 1). Only that
// many right-hand entries of X-Forwarded-For are trusted. Entries further
// left come from the client. The per-address budgets depend on this, so the
// proxy must set or append X-Forwarded-For and this number must match its
// depth. 0 ignores the header and uses the socket address. Anything other
// than a whole number falls back to the default.
const TRUSTED_PROXY_HOPS = (() => {
  const raw = process.env.TRUSTED_PROXY_HOPS?.trim();
  if (!raw) return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 1;
})();

/**
 * The key an address is budgeted under. An IPv6 client usually controls a
 * whole /64, so IPv6 addresses collapse to their /64 prefix. A v4-mapped
 * address maps to the plain v4 address.
 */
function addressKey(ip) {
  const addr = String(ip ?? "").split("%")[0].toLowerCase();
  const mapped = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (!addr.includes(":")) return addr;
  const [head, tail] = addr.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  const prefix = groups.slice(0, 4).map((g) => parseInt(g, 16));
  if (prefix.length < 4 || prefix.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return addr;
  return `${prefix.map((n) => n.toString(16)).join(":")}::/64`;
}

function clientIp(req) {
  return addressKey(rawClientIp(req));
}

function rawClientIp(req) {
  if (TRUSTED_PROXY_HOPS > 0) {
    const chain = String(req.headers["x-forwarded-for"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    // A chain shorter than the proxy depth has no entry written by our
    // proxies, so ignore it.
    if (chain.length >= TRUSTED_PROXY_HOPS) {
      return chain[chain.length - TRUSTED_PROXY_HOPS];
    }
  }
  return req.socket.remoteAddress || "";
}

// Values for the token's lxm claim (aud and lxm are both checked), one per
// route. They are not XRPC methods and have no lexicon. The routes are the
// plain paths below.
const LXM_EVENTS = "computer.spaces.syncer.events";
const LXM_INVITE = "computer.spaces.syncer.invite";
const LXM_INVITE_HANDLED = "computer.spaces.syncer.inviteHandled";
const LXM_MEMBERS = "computer.spaces.syncer.members";
const LXM_MEMBER_REMOVED = "computer.spaces.syncer.memberRemoved";

// ---- small utils -----------------------------------------------------------

function decodeJwtPayload(token) {
  const parts = String(token).split(".");
  if (parts.length !== 3) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

class XrpcError extends Error {
  constructor(status, error, message) {
    super(message ?? error ?? `HTTP ${status}`);
    this.status = status;
    this.error = error ?? "Unknown";
  }
}

/**
 * Returns the host's addresses if all are public, and null if the name has
 * no addresses or any is private. A failed lookup throws, so the caller can
 * treat it as transient.
 */
async function publicAddress(host) {
  const name = host.split(":")[0];
  const addresses = await addressesOf(name);
  if (addresses.length === 0) return null;
  if (!addresses.every((a) => isPublicAddress(a.address))) return null;
  return addresses;
}

/**
 * An unverified token's issuer decides what we resolve, and we must resolve
 * before checking the signature because the key is in the DID document. So
 * the DID syntax is restricted: an exact plc identifier, or a did:web host
 * that is a public name rather than a loopback or internal one.
 */
const PLC_DID_RE = /^did:plc:[a-z2-7]{24}$/;
const PUBLIC_HOST_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

function webDidUrl(did) {
  const parts = did.slice("did:web:".length).split(":").map(decodeURIComponent);
  const host = parts[0] ?? "";
  // Require a dotted name with an alphabetic TLD. This rejects localhost,
  // 127.0.0.1, *.internal and other non-public names.
  if (!PUBLIC_HOST_RE.test(host)) return null;
  if (/\.(local|internal|home\.arpa)$/i.test(host)) return null;
  const path = parts.slice(1);
  if (path.some((p) => !SEGMENT_RE.test(p))) return null;
  return path.length === 0
    ? `https://${host}/.well-known/did.json`
    : `https://${host}/${path.join("/")}/did.json`;
}

const MAX_JSON_BYTES = 1_000_000;

/**
 * Read at most `limit` bytes. res.text() would buffer the whole body
 * before we could check its size.
 */
async function readCapped(res, limit) {
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new XrpcError(502, "ResponseTooLarge", "response exceeds the size limit");
    }
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

async function readJsonOrThrow(res) {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
    throw new XrpcError(502, "ResponseTooLarge", "response exceeds the size limit");
  }
  const text = await readCapped(res, MAX_JSON_BYTES);
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    // non-JSON body
  }
  if (!res.ok) throw new XrpcError(res.status, json.error, json.message);
  return json;
}

// ---- service auth: verify the caller really is who the token claims ---------

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Decode(str) {
  let num = 0n;
  for (const ch of str) {
    const idx = B58.indexOf(ch);
    if (idx < 0) throw new Error("bad base58");
    num = num * 58n + BigInt(idx);
  }
  const bytes = [];
  while (num > 0n) {
    bytes.unshift(Number(num & 0xffn));
    num >>= 8n;
  }
  for (const ch of str) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

// SPKI wrappers for a 33-byte compressed point, by curve.
const SPKI_PREFIX = {
  p256: Buffer.from("3039301306072a8648ce3d020106082a8648ce3d0301070322 00".replace(/ /g, ""), "hex"),
  k256: Buffer.from("3036301006072a8648ce3d020106052b8104000a032200", "hex"),
};

/** did:key multibase -> a Node public key, or null when unsupported. */
function publicKeyFromMultibase(multibase) {
  // Check the length before decoding. Base58 decoding is quadratic and the
  // string comes from an issuer-controlled document.
  if (!isCompressedKeyMultibase(multibase)) return null;
  const raw = base58Decode(multibase.slice(1));
  let curve = null;
  let point = null;
  if (raw[0] === 0xe7 && raw[1] === 0x01) {
    curve = "k256";
    point = raw.subarray(2);
  } else if (raw[0] === 0x80 && raw[1] === 0x24) {
    curve = "p256";
    point = raw.subarray(2);
  }
  if (!curve || point.length !== 33) return null;
  try {
    return createPublicKey({
      key: Buffer.concat([SPKI_PREFIX[curve], point]),
      format: "der",
      type: "spki",
    });
  } catch {
    return null;
  }
}

/** The issuer's #atproto signing key, by DID with or without that fragment. */
async function signingKeyFor(iss, ip = null) {
  const [did, ...fragments] = iss.split("#");
  // Any other fragment names a key that does not sign for the account (a
  // service or space key, for example), so no token verifies against it.
  if (fragments.length > 1 || (fragments.length === 1 && fragments[0] !== "atproto")) return null;
  return atprotoKeyOf(await resolveDidDoc(did, ip), did);
}

/**
 * The parsed `#atproto` key from a DID document, or null if it is missing
 * or does not parse. The document is owner-controlled, so a malformed shape
 * returns null. There is no fallback to another method, since that would let
 * a token signed by one key verify against another.
 */
function atprotoKeyOf(doc, did) {
  if (!doc) return null;
  const methods = Array.isArray(doc.verificationMethod) ? doc.verificationMethod : [];
  const vm = methods.find((m) => m?.id === "#atproto" || m?.id === `${did}#atproto`);
  if (typeof vm?.publicKeyMultibase !== "string" || !vm.publicKeyMultibase) return null;
  try {
    return cachedKey(vm.publicKeyMultibase) ?? null;
  } catch {
    return null;
  }
}

/** Parsed keys by multibase, so a cached issuer's key is not rebuilt for every token. */
const parsedKeys = new Map();
const MAX_PARSED_KEYS = 5000;

function cachedKey(multibase) {
  if (parsedKeys.has(multibase)) return parsedKeys.get(multibase);
  const key = publicKeyFromMultibase(multibase);
  if (parsedKeys.size >= MAX_PARSED_KEYS) parsedKeys.delete(parsedKeys.keys().next().value);
  parsedKeys.set(multibase, key);
  return key;
}

// Failed signature checks are budgeted per address and in total. An address
// over its share gets no more checks for a while. An issuer that recently
// signed correctly can still be checked from it.
const MAX_BAD_SIGNATURES_PER_IP = Math.max(1, Number(process.env.MAX_BAD_SIGNATURES_PER_IP) || 20);
const MAX_BAD_SIGNATURES = Math.max(1, Number(process.env.MAX_BAD_SIGNATURES) || 2000);
const BAD_SIGNATURE_WINDOW_MS = 10 * 60_000;
let badSignaturesUnlogged = 0;
let badSignatureLoggedAt = 0;

// Issuers with a recently verified token: did -> time. Bounded, oldest
// evicted first.
const ESTABLISHED_MS = 24 * 3600_000;
const MAX_ESTABLISHED = Math.max(100, Number(process.env.MAX_ESTABLISHED_ISSUERS) || 20_000);
const establishedIssuers = new Map();

function establish(did) {
  establishedIssuers.delete(did);
  establishedIssuers.set(did, Date.now());
  while (establishedIssuers.size > MAX_ESTABLISHED) establishedIssuers.delete(establishedIssuers.keys().next().value);
}

function isEstablished(did) {
  const at = establishedIssuers.get(did);
  return at !== undefined && Date.now() - at < ESTABLISHED_MS;
}

/**
 * Whether a token from `ip` naming `did` gets its signature checked:
 * "open" normally, "lane" via the established-issuer lane, or false.
 */
function signatureCheck(ip, did) {
  if (!ip) return "open";
  const penalised =
    quotaExceeded(`badsig:${ip}`, MAX_BAD_SIGNATURES_PER_IP, BAD_SIGNATURE_WINDOW_MS) ||
    (quotaExceeded(`badsig:${ip}`, 1, BAD_SIGNATURE_WINDOW_MS) &&
      quotaExceeded("badsig", MAX_BAD_SIGNATURES, BAD_SIGNATURE_WINDOW_MS));
  if (!penalised) return "open";
  if (
    isEstablished(did) &&
    !quotaExceeded(`badsig:${ip}:${did}`, 1, BAD_SIGNATURE_WINDOW_MS) &&
    !quotaExceeded(`badsig-lane:${ip}`, MAX_BAD_SIGNATURES_PER_IP, BAD_SIGNATURE_WINDOW_MS)
  ) {
    return "lane";
  }
  return false;
}

function badSignature(ip, reason, did = null, lane = false) {
  if (ip) {
    recordCall(`badsig:${ip}`, BAD_SIGNATURE_WINDOW_MS);
    if (did) recordCall(`badsig:${ip}:${did}`, BAD_SIGNATURE_WINDOW_MS);
    if (lane) recordCall(`badsig-lane:${ip}`, BAD_SIGNATURE_WINDOW_MS);
    // Stop counting at the budget so the list stays small.
    if (!quotaExceeded("badsig", MAX_BAD_SIGNATURES, BAD_SIGNATURE_WINDOW_MS)) recordCall("badsig", BAD_SIGNATURE_WINDOW_MS);
  }
  badSignaturesUnlogged += 1;
  if (Date.now() - badSignatureLoggedAt < 60_000) return;
  console.warn(`auth: ${reason} (${badSignaturesUnlogged} refused since the last line)`);
  badSignaturesUnlogged = 0;
  badSignatureLoggedAt = Date.now();
}

/** Verify a compact JWS with an already-resolved key (ES256 / ES256K). */
function verifyJwtSignature(token, key) {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    return nodeVerify(
      "sha256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(parts[2], "base64url"),
    );
  } catch {
    return false;
  }
}

// Remember token ids (jti) until the token expires so each one is used once.
// Ids are kept per issuer, so one issuer filling its share cannot evict
// another's, and there is also a total cap. A token is recorded only after
// its signature verifies.
const seenIds = new Map(); // issuer DID -> Map(jti -> expiry ms)
const MAX_SEEN_PER_ISSUER = Math.max(10, Number(process.env.MAX_SEEN_PER_ISSUER) || 5000);
const MAX_SEEN_ISSUERS = Math.max(10, Number(process.env.MAX_SEEN_ISSUERS) || 20_000);
const MAX_SEEN_TOTAL = Math.max(100, Number(process.env.MAX_SEEN_TOTAL) || 100_000);
/** Tokens with a longer lifetime than this are refused. */
const MAX_TOKEN_LIFETIME_S = 3600;
/** Clock skew allowed past a token's exp. */
const EXP_SKEW_S = 30;
/** Longest time an id is held: the maximum lifetime plus skew plus one second. */
const MAX_HOLD_MS = (MAX_TOKEN_LIFETIME_S + EXP_SKEW_S + 1) * 1000;
let seenTotal = 0;

function forgetIssuer(iss) {
  const ids = seenIds.get(iss);
  if (!ids) return;
  seenTotal -= ids.size;
  seenIds.delete(iss);
}

function sweepSeenIds() {
  const now = Date.now();
  for (const [iss, ids] of seenIds) {
    for (const [k, exp] of ids) {
      if (exp <= now) {
        ids.delete(k);
        seenTotal -= 1;
      }
    }
    if (ids.size === 0) seenIds.delete(iss);
  }
}
setInterval(sweepSeenIds, 10 * 60_000).unref();

/** Over the total cap, drop the oldest ids of the issuer holding the most. */
function shedSeenIds() {
  sweepSeenIds();
  while (seenTotal >= MAX_SEEN_TOTAL) {
    let heaviest = null;
    for (const ids of seenIds.values()) if (!heaviest || ids.size > heaviest.size) heaviest = ids;
    if (!heaviest) break;
    const drop = Math.max(1, Math.ceil(heaviest.size / 10));
    for (const k of [...heaviest.keys()].slice(0, drop)) heaviest.delete(k);
    seenTotal -= drop;
    for (const [iss, ids] of seenIds) if (ids.size === 0) seenIds.delete(iss);
  }
}

function replayed(iss, jti, expSeconds) {
  if (typeof jti !== "string" || !jti) return true; // nothing to key on
  const did = String(iss).split("#")[0];
  const now = Date.now();
  let ids = seenIds.get(did);
  const seen = ids?.get(jti);
  if (seen && seen > now) return true;
  if (!ids) {
    if (seenIds.size >= MAX_SEEN_ISSUERS) {
      sweepSeenIds();
      // Still full. Forget the oldest issuer (its ids become replayable)
      // rather than refuse every new issuer.
      if (seenIds.size >= MAX_SEEN_ISSUERS) forgetIssuer(seenIds.keys().next().value);
    }
    ids = new Map();
    seenIds.set(did, ids);
  }
  if (ids.size >= MAX_SEEN_PER_ISSUER) {
    for (const [k, exp] of ids) {
      if (exp <= now) {
        ids.delete(k);
        seenTotal -= 1;
      }
    }
    // Still full of live ids, so drop this issuer's oldest.
    while (ids.size >= MAX_SEEN_PER_ISSUER) {
      ids.delete(ids.keys().next().value);
      seenTotal -= 1;
    }
  }
  if (seenTotal >= MAX_SEEN_TOTAL) shedSeenIds();
  // Hold until verifyServiceAuth would reject the token. It compares whole
  // seconds, so hold through the end of the last second.
  const asked =
    typeof expSeconds === "number" && Number.isFinite(expSeconds)
      ? (expSeconds + EXP_SKEW_S + 1) * 1000
      : now + 300_000;
  if (!ids.has(jti)) seenTotal += 1;
  ids.set(jti, Math.min(Math.max(asked, now + 60_000), now + MAX_HOLD_MS));
  if (!seenIds.has(did)) seenIds.set(did, ids);
  return false;
}

/** Returned by verifyServiceAuth when the token was not checked because of rate limits. */
const THROTTLED = Object.freeze({ throttled: true });
/** Returned by verifyServiceAuth when the issuer's DID document couldn't be fetched just now. */
const UNAVAILABLE = Object.freeze({ unavailable: true });

/**
 * Respond to a request whose token verifyServiceAuth did not accept. Send
 * 429 when it was throttled and 503 when the issuer lookup failed for now,
 * so the desktop retries instead of asking the user to sign in again, and
 * 401 otherwise.
 */
function refuseAuth(res, auth, cors) {
  if (auth === UNAVAILABLE) {
    return send(res, 503, { error: "IssuerUnavailable", message: "Couldn't look up your account. Try again." }, { ...cors, "retry-after": "30" });
  }
  if (auth === THROTTLED) {
    return send(res, 429, { error: "RateLimited", message: "Too many requests. Try again in a minute." }, { ...cors, "retry-after": "60" });
  }
  return send(res, 401, AUTH_REQUIRED, cors);
}

/**
 * Verify an inter-service JWT: signed by the issuer's published signing
 * key, unexpired, addressed to this service, for this method. Returns the
 * payload, THROTTLED, UNAVAILABLE or null. Callers test `auth?.iss`. The
 * log includes nothing from the token.
 */
async function verifyServiceAuth(authHeader, lxm, req) {
  const token = String(authHeader ?? "").replace(/^Bearer\s+/i, "");
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  let header;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
  } catch {
    return null;
  }
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.iss !== "string") return null;

  // Audience must be exactly this service, never a prefix match.
  if (payload.aud !== SERVICE_DID && payload.aud !== SERVICE_ID) {
    console.warn("auth: wrong audience");
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp < now - EXP_SKEW_S) {
    console.warn("auth: expired or missing exp");
    return null;
  }
  if (typeof payload.iat === "number" && payload.iat > now + 60) {
    console.warn("auth: issued in the future");
    return null;
  }
  if (payload.exp > now + MAX_TOKEN_LIFETIME_S) {
    console.warn("auth: lifetime too long");
    return null;
  }
  if (typeof payload.jti !== "string" || !payload.jti || payload.jti.length > 128) {
    console.warn("auth: missing jti");
    return null;
  }
  if (payload.lxm !== lxm) {
    console.warn(`auth: lxm mismatch for ${lxm}`);
    return null;
  }
  // Check alg before resolving the issuer, to skip lookups for tokens no
  // key could verify.
  if (header?.alg !== "ES256" && header?.alg !== "ES256K") {
    console.warn("auth: unsupported alg");
    return null;
  }

  // Resolving the issuer costs a lookup and a fetch, and nothing so far
  // proves who the caller is. Resolved names are cached. Names that fail to
  // resolve are what a flood of made-up issuers produces, so those are
  // budgeted per address.
  const ip = req ? clientIp(req) : null;
  const issuer = payload.iss.split("#")[0];
  if (!signatureCheck(ip, issuer)) {
    badSignature(null, "too many bad signatures from one address");
    return THROTTLED;
  }
  if (!lookupAllowed(ip, payload.iss)) {
    console.warn("auth: too many unknown issuers from one address");
    return THROTTLED;
  }
  let key = null;
  try {
    key = await signingKeyFor(payload.iss, ip);
  } catch (e) {
    console.warn(`auth: issuer document unusable: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  if (!key) {
    if (lookupFailedTransiently(issuer)) {
      console.warn("auth: issuer lookup failed, try again");
      return UNAVAILABLE;
    }
    console.warn("auth: no signing key for issuer");
    return null;
  }
  // Check again, since a burst of requests that waited on the same lookup
  // would otherwise all pass after the first used up the budget.
  const check = signatureCheck(ip, issuer);
  if (!check) {
    badSignature(null, "too many bad signatures from one address");
    return THROTTLED;
  }
  if (!verifyJwtSignature(token, key)) {
    badSignature(ip, "bad signature", issuer, check === "lane");
    return null;
  }
  establish(issuer);
  if (replayed(payload.iss, payload.jti, payload.exp)) {
    console.warn("auth: token replayed");
    return null;
  }
  return payload;
}

// ---- identity resolution (issuer DID -> DID document) ----------------------

const didDocCache = new Map(); // did -> { doc, expires, fetchedAt }
const didDocLoads = new Map(); // did -> an in-flight lookup
// Any token, signed or not, can add an issuer to this cache, so it is
// bounded. Past the cap, expired entries go first, then the oldest. Failed
// lookups are cached too, so an unresolvable name is not looked up on every
// request.
const MAX_DID_DOCS = Math.max(100, Number(process.env.MAX_DID_DOCS) || 5000);
// Larger DID documents are dropped. Only the id and signing keys are kept,
// so entries stay small.
const MAX_DID_DOC_BYTES = 64 * 1024;
const MAX_KEPT_METHODS = 8;

/** Keep only the id and the verification methods with a well-formed key. */
function slimDidDoc(doc) {
  const methods = Array.isArray(doc.verificationMethod) ? doc.verificationMethod : [];
  const kept = [];
  for (const m of methods) {
    if (kept.length >= MAX_KEPT_METHODS) break;
    if (m && typeof m.id === "string" && m.id.length <= 256 && isCompressedKeyMultibase(m.publicKeyMultibase)) {
      kept.push({ id: m.id, publicKeyMultibase: m.publicKeyMultibase });
    }
  }
  return { id: doc.id, verificationMethod: kept };
}

const DID_DOC_TTL_MS = 5 * 60_000;
const TRANSIENT_MISS_MS = 30_000;

function rememberDidDoc(did, doc, ttl = DID_DOC_TTL_MS, transient = false) {
  if (didDocCache.size >= MAX_DID_DOCS) {
    const now = Date.now();
    for (const [k, v] of didDocCache) if (v.expires <= now) didDocCache.delete(k);
    while (didDocCache.size >= MAX_DID_DOCS) {
      const oldest = didDocCache.keys().next().value;
      didDocCache.delete(oldest);
    }
  }
  const fetchedAt = Date.now();
  didDocCache.set(did, { doc, expires: fetchedAt + ttl, fetchedAt, transient });
}

/** Whether the last lookup for this DID failed in a way that may pass on retry (timeout, 5xx, DNS). */
function lookupFailedTransiently(did) {
  const hit = didDocCache.get(did);
  return !!hit && hit.transient && hit.expires > Date.now();
}

// In-flight lookups per address. Each counts against the miss budget until
// it finishes, so a burst of made-up issuers cannot all pass the check
// before the first comes back empty.
const lookupsInFlight = new Map(); // ip -> count

/** Whether a lookup for this issuer may run now from this address. */
function lookupAllowed(ip, iss) {
  const did = String(iss ?? "").split("#")[0];
  // A fresh cached result, found or not, needs no lookup.
  const hit = didDocCache.get(did);
  if (hit && hit.expires > Date.now()) return true;
  if (!ip) return true;
  const reserved = lookupsInFlight.get(ip) ?? 0;
  if (reserved < MAX_ISSUER_MISSES_PER_IP &&
      !quotaExceeded(`iss-miss:${ip}`, MAX_ISSUER_MISSES_PER_IP - reserved, 3600_000)) {
    return true;
  }
  // Past the budget, the address is slowed to one spaced-out lookup at a
  // time instead of blocked. Many people can share an address (a carrier,
  // an office), so one of them flooding made-up names should not lock out
  // the rest. A real desktop retrying within a minute still gets a turn.
  if (reserved > 0) return false;
  const last = slowLane.get(ip) ?? 0;
  if (Date.now() - last < SLOW_LOOKUP_MS) return false;
  slowLane.set(ip, Date.now());
  if (slowLane.size > 10_000) {
    const cutoff = Date.now() - SLOW_LOOKUP_MS;
    for (const [k, t] of slowLane) if (t <= cutoff) slowLane.delete(k);
    if (slowLane.size > 10_000) slowLane.clear();
  }
  return true;
}

/** Last lookup time for each address that is over its budget. */
const slowLane = new Map();
const SLOW_LOOKUP_MS = 10_000;

/**
 * Resolve a DID document from the cache while fresh, else from PLC or the
 * did:web host. A fetch that finds nothing is charged to the requesting
 * address (once per fetch, not for cached misses).
 */
async function resolveDidDoc(did, ip = null, forceRefresh = false) {
  const hit = didDocCache.get(did);
  const now = Date.now();
  // Keep a bad credential from turning the signature verifier's key-rotation
  // retry into unbounded DID lookups. Refresh a cached document at most once
  // per 30 seconds, share concurrent lookups, and budget them per IP.
  if (hit && hit.expires > now && (!forceRefresh || now - hit.fetchedAt < TRANSIENT_MISS_MS)) return hit.doc;
  const held = didDocLoads.get(did);
  if (held) return held;
  if (forceRefresh && ip) {
    if (quotaExceeded(`iss-refresh:${ip}`, MAX_ISSUER_MISSES_PER_IP, 3600_000)) return hit?.doc ?? null;
    recordCall(`iss-refresh:${ip}`, 3600_000);
  }
  const pending = (async () => {
    if (ip) lookupsInFlight.set(ip, (lookupsInFlight.get(ip) ?? 0) + 1);
    try {
      return await resolveDidDocNow(did, ip);
    } finally {
      didDocLoads.delete(did);
      if (ip) {
        const left = (lookupsInFlight.get(ip) ?? 1) - 1;
        if (left > 0) lookupsInFlight.set(ip, left);
        else lookupsInFlight.delete(ip);
      }
    }
  })();
  didDocLoads.set(did, pending);
  return pending;
}

async function resolveDidDocNow(did, ip) {
  let doc = null;
  // A definitive miss (not found, wrong id) is cached for five minutes and
  // charged to the address. A transient failure (timeout, 5xx, DNS) is
  // cached briefly and not charged.
  let definitive = false;
  try {
    if (PLC_DID_RE.test(did)) {
      const res = await fetch(`${PLC_URL}/${did}`, { signal: AbortSignal.timeout(10_000), redirect: "error" });
      if (res.status === 404 || res.status === 410) definitive = true;
      doc = await readJsonOrThrow(res);
    } else if (did.startsWith("did:web:")) {
      const url = webDidUrl(did);
      // A lookup that fails throws into the catch below and stays transient.
      // No addresses, or a private one, is definitive.
      const pinned = url ? await publicAddress(new URL(url).host) : null;
      if (pinned) {
        // No redirects, since a redirect target would skip the
        // PUBLIC_HOST_RE check.
        const res = await fetchPinned(url, {
          addresses: pinned,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 404 || res.status === 410) definitive = true;
        doc = await readJsonOrThrow(res);
      } else {
        definitive = true;
      }
    }
  } catch (e) {
    doc = null;
    // Cache an oversized document as a definitive miss, so a hostile issuer
    // cannot make us fetch it every 30 s.
    if (e instanceof XrpcError && e.error === "ResponseTooLarge") definitive = true;
  }
  if (doc && doc.id !== did) {
    doc = null;
    definitive = true;
  }
  if (doc && Buffer.byteLength(JSON.stringify(doc), "utf8") > MAX_DID_DOC_BYTES) {
    doc = null;
    definitive = true;
  }
  if (doc) doc = slimDidDoc(doc);
  // Charge every lookup that found no usable key to the requesting address,
  // whatever the reason: a dead host the caller picked, a name that does not
  // exist, or a document with no key or that does not parse. Transient
  // failures are cached briefly so a real issuer is retried soon.
  if (!atprotoKeyOf(doc, did) && ip) recordCall(`iss-miss:${ip}`, 3600_000);
  const transient = !doc && !definitive;
  rememberDidDoc(did, doc, transient ? TRANSIENT_MISS_MS : DID_DOC_TTL_MS, transient);
  return doc;
}

// ---- who may ask for what ---------------------------------------------------

const authorityOf = spaceAuthorityOf;

/**
 * Check that the caller has current read access to this space. The caller
 * presents an authority credential and an HTTP message signature bound to
 * this syncer's audience DID. The syncer only verifies credentials.
 */
async function verifySpaceAccess(space, credential, headers, ip = null) {
  return verifyEventSpaceAccess({
    space,
    credential,
    headers,
    audience: SERVICE_DID,
    getSigningKey: async (authority, forceRefresh) => {
      if (!lookupAllowed(ip, authority)) throw new Error("Issuer lookup budget spent");
      const doc = await resolveDidDoc(authority, ip, forceRefresh);
      return credentialSigningKey(doc, authority);
    },
  });
}

// ---- quotas -----------------------------------------------------------------

const MAX_STREAMS_PER_DID = Math.max(1, Number(process.env.MAX_STREAMS_PER_DID) || 8);
// Opening a stream costs a signature check per space, so connection attempts
// are budgeted too. The concurrent cap above bounds real resource use. This
// budget only has to stop a tight loop, so it is generous: one a second per
// account, and looser per address since accounts often share one. Refusing a
// real desktop is worse than a few wasted signature checks.
const MAX_STREAM_CALLS = Math.max(1, Number(process.env.MAX_STREAM_CALLS) || 3600);
// Maximum spaces per stream. The desktop sends its open windows first, then
// its chats, and the hello lists which ones were accepted.
const MAX_STREAM_SPACES = Math.max(1, Number(process.env.MAX_STREAM_SPACES) || 100);
// Notices per space and sending address per minute. A host sends one per commit.
const MAX_NOTICES_PER_ISSUER_MIN = Math.max(1, Number(process.env.MAX_NOTICES_PER_ISSUER_MIN) || 600);
// A stream this far behind is treated as not reading.
const MAX_STREAM_BUFFER = 1024 * 1024;
const MAX_STREAM_CALLS_PER_IP = Math.max(1, Number(process.env.MAX_STREAM_CALLS_PER_IP) || 10000);
// Each proof costs a few milliseconds on the main thread, so proofs are
// budgeted as well as calls. A desktop renewing 100 spaces every ten minutes
// presents 600 an hour.
const MAX_STREAM_PROOFS = Math.max(1, Number(process.env.MAX_STREAM_PROOFS) || 6000);
const MAX_STREAM_PROOFS_PER_IP = Math.max(1, Number(process.env.MAX_STREAM_PROOFS_PER_IP) || 60_000);
// Unresolvable issuer DIDs one address may name per hour before its unknown
// issuers are refused without a lookup. Real issuers resolve and are cached,
// so they are not charged and a host serving many accounts is not slowed.
const MAX_ISSUER_MISSES_PER_IP = Math.max(1, Number(process.env.MAX_ISSUER_MISSES_PER_IP) || 60);
// Invites are cheap to send and a nuisance to receive, so senders get a daily
// budget and each recipient's backlog is capped.
const MAX_INVITES_PER_SENDER_DAY = Math.max(1, Number(process.env.MAX_INVITES_PER_SENDER_DAY) || 30);
// Per-sender caps on held invites, for one mailbox and across all
// mailboxes. Without them two throwaway accounts could fill someone's
// mailbox for a week.
const MAX_PENDING_PER_PAIR = Math.max(1, Number(process.env.MAX_PENDING_PER_PAIR) || 5);
const MAX_HELD_PER_SENDER = Math.max(1, Number(process.env.MAX_HELD_PER_SENDER) || 100);
const MAX_PENDING_PER_RECIPIENT = Math.max(1, Number(process.env.MAX_PENDING_PER_RECIPIENT) || 50);
const INVITE_TTL_MS = Math.max(1, Number(process.env.INVITE_TTL_DAYS) || 7) * 24 * 3600_000;
// Inboxes are accounts that receive submissions (feedback, moderation). No
// desktop stays open for them, so invites to an inbox do not expire and the
// backlog cap is much higher. Comma-separated DIDs.
const INBOX_DIDS = new Set(
  (process.env.INBOX_DIDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
const MAX_PENDING_PER_INBOX = Math.max(1, Number(process.env.MAX_PENDING_PER_INBOX) || 5000);
// Each throwaway account gets its own budget, so the sender's address is
// budgeted too. This is looser since accounts often share an address.
const MAX_INVITES_PER_IP_DAY = Math.max(1, Number(process.env.MAX_INVITES_PER_IP_DAY) || 300);
// All held invites, across recipients.
const MAX_PENDING_TOTAL = Math.max(1, Number(process.env.MAX_PENDING_TOTAL) || 100_000);
// Chat rosters per day, per owner and per address. A roster is sent when a
// chat's member list changes, and again a week later.
const MAX_ROSTERS_PER_SENDER_DAY = Math.max(1, Number(process.env.MAX_ROSTERS_PER_SENDER_DAY) || 500);
const MAX_ROSTERS_PER_IP_DAY = Math.max(1, Number(process.env.MAX_ROSTERS_PER_IP_DAY) || 5000);
// A roster is up to 1,000 DIDs of up to 264 characters.
const ROSTER_BODY_LIMIT = 300_000;
// Maximum space URI length in an invite.
const MAX_SPACE_URI_LENGTH = 640;
// Open streams. One per account is normal. The per-address cap leaves room
// for an office or carrier, and the total bounds sockets and memory.
const MAX_STREAMS_PER_IP = Math.max(1, Number(process.env.MAX_STREAMS_PER_IP) || 64);
const MAX_STREAMS_TOTAL = Math.max(1, Number(process.env.MAX_STREAMS_TOTAL) || 5000);
// Connections being checked count toward the caps, and an unauthenticated
// caller can make checks slow. So the caps while checking are lower than for
// open streams, and a check that takes too long is aborted to free its slot.
const MAX_OPENING_PER_IP = Math.max(1, Number(process.env.MAX_OPENING_PER_IP) || 16);
const MAX_OPENING_PER_DID = Math.max(1, Number(process.env.MAX_OPENING_PER_DID) || 8);
// Well under the 70 minutes that push.mjs remembers a removal.
const STREAM_CHECK_TIMEOUT_MS = Math.min(9 * 60_000, Math.max(100, Number(process.env.STREAM_CHECK_TIMEOUT_MS) || 20_000));
// A stream ends when its earliest credential expires or at this age,
// whichever comes first. A stream with no spaces ends at this age. The
// desktop then reconnects.
const MAX_STREAM_AGE_MS = Math.max(100, Number(process.env.MAX_STREAM_AGE_MS) || 3600_000);

/**
 * quota key -> { times, counts, used, windowMs }. times and counts hold each
 * spend, oldest first, and used is their sum. Each key ages out by its own
 * window.
 */
const calls = new Map();
const DAY_MS = 24 * 3600_000;
const MAX_QUOTA_KEYS = Math.max(100, Number(process.env.MAX_QUOTA_KEYS) || 50_000);

/** Drop spends older than the window. */
function ageOut(entry, now) {
  const windowStart = now - entry.windowMs;
  let i = 0;
  while (i < entry.times.length && entry.times[i] <= windowStart) {
    entry.used -= entry.counts[i];
    i += 1;
  }
  if (i > 0) {
    entry.times.splice(0, i);
    entry.counts.splice(0, i);
  }
}

/** Whether spending `cost` more under `key` would pass `limit` within the window. */
function quotaExceeded(key, limit, windowMs = DAY_MS, cost = 1) {
  const entry = calls.get(key);
  if (!entry) return cost > limit;
  entry.windowMs = windowMs;
  ageOut(entry, Date.now());
  if (entry.times.length === 0) {
    calls.delete(key);
    return cost > limit;
  }
  return entry.used + cost > limit;
}

let lastQuotaSweep = 0;

function sweepQuotas() {
  lastQuotaSweep = Date.now();
  for (const [k, entry] of calls) {
    ageOut(entry, lastQuotaSweep);
    if (entry.times.length === 0) calls.delete(k);
  }
  if (calls.size <= MAX_QUOTA_KEYS) return;
  // Still over. Evict the lightest keys first, short windows before daily
  // ones. Heavy keys go last, since a flood of new keys would otherwise
  // reset them.
  const order = [...calls].sort(
    ([, a], [, b]) => a.used - b.used || Number(a.windowMs >= DAY_MS) - Number(b.windowMs >= DAY_MS),
  );
  for (const [k] of order) {
    if (calls.size <= MAX_QUOTA_KEYS) return;
    calls.delete(k);
  }
}
setInterval(sweepQuotas, 60_000).unref();

function recordCall(key, windowMs = DAY_MS, cost = 1) {
  const now = Date.now();
  const entry = calls.get(key);
  if (entry) {
    entry.times.push(now);
    entry.counts.push(cost);
    entry.used += cost;
    entry.windowMs = windowMs;
  } else {
    calls.set(key, { times: [now], counts: [cost], used: cost, windowMs });
  }
  if (calls.size > MAX_QUOTA_KEYS && now - lastQuotaSweep > 10_000) sweepQuotas();
}

// ---- invites: held until the recipient picks them up ------------------------

const INVITES_FILE = join(DATA_DIR, "invites.json");

/**
 * The secret that notify tokens are derived from (see notifyToken). It is
 * created on first start and kept so registrations survive restarts. A new
 * secret breaks every host registration until desktops register again, so
 * one is only created when the file is missing. A file that cannot be read
 * or is malformed stops startup and is left untouched.
 */
const NOTIFY_SECRET_FILE = join(DATA_DIR, "notify-secret");
const NOTIFY_SECRET = (() => {
  let kept = null;
  try {
    kept = readFileSync(NOTIFY_SECRET_FILE, "utf8").trim();
  } catch (e) {
    if (e?.code !== "ENOENT") {
      console.error("notify: could not read notify-secret:", e?.code ?? e?.message ?? "error", "; not starting");
      process.exit(1);
    }
  }
  if (kept !== null) {
    if (!/^[0-9a-f]{64}$/.test(kept)) {
      console.error("notify: notify-secret is not 64 hex characters; not starting, so it is not replaced (remove it to make a new one)");
      process.exit(1);
    }
    // Anyone who can read it can forge notices, so make it owner-only even
    // if it was placed by hand.
    chmodSync(NOTIFY_SECRET_FILE, 0o600);
    return Buffer.from(kept, "hex");
  }
  const fresh = randomBytes(32);
  mkdirSync(DATA_DIR, { recursive: true });
  const temp = `${NOTIFY_SECRET_FILE}.${process.pid}.tmp`;
  writeFileSync(temp, fresh.toString("hex"), { mode: 0o600, flag: "wx" });
  renameSync(temp, NOTIFY_SECRET_FILE);
  return fresh;
})();
/** Array of { id, from, to, space, at }. Small enough for a plain list. */
let invites = [];

function isInvite(v) {
  return (
    v &&
    typeof v === "object" &&
    typeof v.id === "string" &&
    typeof v.from === "string" &&
    typeof v.to === "string" &&
    typeof v.space === "string" &&
    typeof v.at === "number" &&
    Number.isFinite(v.at)
  );
}

/** Past its TTL. Invites to an inbox do not expire. */
function expired(invite, cutoff) {
  return invite.at <= cutoff && !INBOX_DIDS.has(invite.to);
}

try {
  // Keep who-invited-whom from other users on the machine. Make it
  // owner-only even if an earlier version wrote it world-readable.
  chmodSync(INVITES_FILE, 0o600);
} catch (e) {
  // A missing file is fine. Any other error (a file owned by another user,
  // for example) leaves it readable, so do not start.
  if (e?.code !== "ENOENT") throw e;
}
{
  // A missing file means an empty list. A file that cannot be read or parsed
  // stops startup, because treating it as empty would overwrite every held
  // invite and report on the next save.
  let text = null;
  try {
    text = readFileSync(INVITES_FILE, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") {
      console.error("invites: could not read invites.json:", e?.code ?? e?.message ?? "error", "; not starting");
      process.exit(1);
    }
  }
  if (text !== null) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      console.error("invites: invites.json is not valid JSON; not starting, so it is not written over");
      process.exit(1);
    }
    if (!Array.isArray(parsed)) {
      console.error("invites: invites.json must be a list; not starting, so it is not written over");
      process.exit(1);
    }
    // Drop malformed entries and ones that expired while we were down.
    const cutoff = Date.now() - INVITE_TTL_MS;
    // Convert spaces stored in the pre-at:space/ form. The next save writes
    // the new form.
    invites = parsed
      .map((v) => (v && typeof v === "object" ? { ...v, space: fromLegacySpaceUri(v.space) } : v))
      .filter((v) => isInvite(v) && !expired(v, cutoff));
  }
}

/**
 * Every change to `invites` bumps `changeGen`. `savedGen` is the newest
 * generation known to be on disk. A write covers the generation it started
 * with, so a caller waits for a write that began after its change, not one
 * already running with an older snapshot.
 */
let changeGen = 0;
let savedGen = 0;
/** The running write loop, or null. Only one runs at a time. */
let writeLoop = null;
/** Callers waiting on a write: { gen, resolve, reject }. */
let waiters = [];
/** Time of the last failed write in ms, or null after a success. */
let lastPersistErrorAt = null;

/** Retry delay after a failed write, doubling up to RETRY_MAX_MS. */
const RETRY_BASE_MS = Math.max(1, Number(process.env.INVITE_RETRY_MS) || 1000);
const RETRY_MAX_MS = 30_000;
/** After this many consecutive failures, stop retrying and leave it to the sweep. */
const RETRY_LIMIT = 8;
let retryTimer = null;
let retryAttempts = 0;

function invitesChanged() {
  changeGen += 1;
}

/**
 * Generation of each invite created since start. An invite is on disk once
 * savedGen reaches its generation. Invites loaded from disk have no entry.
 */
const inviteGens = new WeakMap();
const savedToDisk = (invite) => savedGen >= (inviteGens.get(invite) ?? 0);
/** New invites not yet delivered or pushed. Delivery waits until they are on disk. */
const unannounced = new Set();

/**
 * Deliver and push each new invite once it is on disk, whether the
 * sender's request or a background retry wrote it. Invites dropped in the
 * meantime are skipped.
 */
function announceSaved() {
  const held = new Set(invites);
  for (const invite of unannounced) {
    if (!savedToDisk(invite)) continue;
    unannounced.delete(invite);
    if (!held.has(invite)) continue;
    deliverInvite(invite);
    push.notifyInvite(invite.to, invite.from);
  }
}

async function writeInvites() {
  await mkdir(DATA_DIR, { recursive: true });
  const tmp = `${INVITES_FILE}.tmp`;
  // Remove any temp file left by a crash, since it would keep its old mode,
  // and create a new owner-only one.
  await rm(tmp, { force: true });
  await writeFile(tmp, JSON.stringify(invites, null, 2), { mode: 0o600, flag: "wx" });
  await rename(tmp, INVITES_FILE);
}

function settleWaiters(upTo, error) {
  const done = waiters.filter((w) => w.gen <= upTo);
  waiters = waiters.filter((w) => w.gen > upTo);
  for (const w of done) error ? w.reject(error) : w.resolve();
}

function scheduleRetry() {
  if (retryTimer || retryAttempts >= RETRY_LIMIT) return;
  const delay = Math.min(RETRY_BASE_MS * 2 ** retryAttempts, RETRY_MAX_MS);
  retryAttempts += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    runWriteLoop();
  }, delay);
  retryTimer.unref?.();
}

/**
 * Write until the disk has every change so far. A failure rejects the
 * callers its snapshot covered and ends the loop, unless newer callers are
 * waiting, in which case it tries again for them. Anything left unsaved is
 * retried by the retry timer.
 */
function runWriteLoop() {
  if (writeLoop || savedGen >= changeGen) return;
  writeLoop = (async () => {
    try {
      while (savedGen < changeGen) {
        // Read before the write. The snapshot is built after this, so it
        // includes everything up to `gen`.
        const gen = changeGen;
        try {
          await writeInvites();
        } catch (e) {
          lastPersistErrorAt = Date.now();
          console.error("invites: persist failed:", e.message);
          settleWaiters(gen, e);
          if (waiters.length === 0) break;
          continue;
        }
        savedGen = Math.max(savedGen, gen);
        lastPersistErrorAt = null;
        retryAttempts = 0;
        clearTimeout(retryTimer);
        retryTimer = null;
        announceSaved();
        settleWaiters(gen);
      }
    } finally {
      writeLoop = null;
      if (savedGen < changeGen) scheduleRetry();
    }
  })();
}

/**
 * Resolves once a write that includes every change so far is on disk, and
 * rejects if that write fails. Resolves immediately if nothing is unsaved.
 */
function persistInvites() {
  const gen = changeGen;
  if (savedGen >= gen) return Promise.resolve();
  return new Promise((resolve, reject) => {
    waiters.push({ gen, resolve, reject });
    runWriteLoop();
  });
}

/** A pending coalesced write, or null. */
let saveTimer = null;
/** Delay before a sweep's write, so a burst of expiries is written once. */
const SAVE_DELAY_MS = 500;

function saveInvites() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const gen = changeGen;
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    // Write then rename, so a crash mid-write can't leave a truncated file.
    // Uses its own temp file because an async write may be using the other.
    const tmp = `${INVITES_FILE}.flush.tmp`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(invites, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(tmp, INVITES_FILE);
    savedGen = Math.max(savedGen, gen);
  } catch (e) {
    console.error("invites: persist failed:", e.message);
  }
}

/**
 * Schedule one write for all changes in the next SAVE_DELAY_MS. Used for
 * expiry, which nothing waits on. Accepting or withdrawing an invite waits
 * on persistInvites instead.
 */
function saveInvitesSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    // A failure is logged and retried by the write loop.
    persistInvites().catch(() => {});
  }, SAVE_DELAY_MS);
  saveTimer.unref?.();
}

/** Write any pending changes before the process exits. */
function flushInvites() {
  if (saveTimer || savedGen < changeGen) saveInvites();
}
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    flushInvites();
    push.flush();
    process.exit(0);
  });
}
process.on("beforeExit", () => {
  flushInvites();
  push.flush();
});

function sweepInvites() {
  const cutoff = Date.now() - INVITE_TTL_MS;
  const kept = invites.filter((v) => !expired(v, cutoff));
  if (kept.length !== invites.length) {
    const keptSet = new Set(kept);
    for (const v of invites) if (!keptSet.has(v)) unannounced.delete(v);
    invites = kept;
    invitesChanged();
    saveInvitesSoon();
  } else if (savedGen < changeGen) {
    // Restart retries for a write that ran out of them.
    retryAttempts = 0;
    scheduleRetry();
  }
}
setInterval(sweepInvites, 10 * 60_000);

/**
 * Record an invite, or return the existing one for the same (from, to,
 * space). Returns null when the service holds MAX_PENDING_TOTAL invites.
 * The caller waits for persistInvites before reporting success.
 */
function addInvite(from, to, space) {
  const now = Date.now();
  const existing = invites.find((v) => v.from === from && v.to === to && v.space === space);
  if (existing) return existing;
  if (invites.length >= MAX_PENDING_TOTAL) return null;
  const dropOldest = (pool) => {
    const oldest = pool.reduce((a, b) => (b.at < a.at ? b : a));
    invites = invites.filter((v) => v !== oldest);
    unannounced.delete(oldest);
  };
  const inbox = INBOX_DIDS.has(to);
  const pair = invites.filter((v) => holderOf(v.from) === holderOf(from) && v.to === to);
  if (!inbox && pair.length >= MAX_PENDING_PER_PAIR) dropOldest(pair);
  // Count senders by holder, so fifty did:web names under one domain count
  // as one sender.
  const holder = holderOf(from);
  const held = invites.filter((v) => holderOf(v.from) === holder);
  if (held.length >= MAX_HELD_PER_SENDER) dropOldest(held);
  const mine = invites.filter((v) => v.to === to);
  if (mine.length >= (inbox ? MAX_PENDING_PER_INBOX : MAX_PENDING_PER_RECIPIENT)) {
    const counts = new Map();
    for (const v of mine) counts.set(holderOf(v.from), (counts.get(holderOf(v.from)) ?? 0) + 1);
    // Count the new sender last, so on a tie an existing sender's invite
    // is dropped.
    counts.set(holder, (counts.get(holder) ?? 0) + 1);
    const heaviest = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
    dropOldest(mine.filter((v) => holderOf(v.from) === heaviest));
  }
  const invite = { id: randomUUID(), from, to, space, at: now };
  invites.push(invite);
  invitesChanged();
  inviteGens.set(invite, changeGen);
  unannounced.add(invite);
  return invite;
}

/** Remove an invite, only if it is addressed to `to`. */
function removeInvite(id, to) {
  const kept = invites.filter((v) => !(v.id === id && v.to === to));
  if (kept.length !== invites.length) {
    for (const v of invites) if (v.id === id && v.to === to) unannounced.delete(v);
    invites = kept;
    invitesChanged();
  }
}

const STORAGE_UNAVAILABLE = { error: "StorageUnavailable", message: "Could not save. Try again." };

/** Whether every push change so far is on disk. */
async function pushSaved() {
  try {
    await push.saved();
    return true;
  } catch {
    return false;
  }
}

/** Whether every invite change so far is on disk, waiting for the write. */
async function invitesSaved() {
  try {
    await persistInvites();
    return true;
  } catch {
    return false;
  }
}

/** The SSE frame for an invite. `to` is omitted since it is the recipient. */
function inviteFrame(invite) {
  return `data: ${JSON.stringify({
    kind: "invite",
    id: invite.id,
    from: invite.from,
    space: invite.space,
    at: invite.at,
  })}\n\n`;
}

// ---- deny list: accounts cut off from this service -------------------------

const DENY_FILE = join(DATA_DIR, "deny.json");
const DENY_RELOAD_MS = 5 * 60_000;
/** DIDs on the list. Checked on every invite, stream and write notice. */
let denied = new Set();

/**
 * Load the list from disk. A missing file means an empty list. If the file
 * does not parse, the previous list is kept so a typo while editing does
 * not let everyone back in. At startup there is no previous list, so the
 * caller exits instead. Logs do not include DIDs. Returns true if the list
 * now matches the file.
 */
function loadDenyList() {
  let text;
  try {
    text = readFileSync(DENY_FILE, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") {
      if (denied.size > 0) console.log("deny: file gone, list emptied");
      denied = new Set();
      return true;
    }
    console.error("deny: could not read deny.json:", e?.code ?? e?.message ?? "error");
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    console.error("deny: deny.json is not valid JSON; keeping the current list");
    return false;
  }
  // The shape must be { "dids": [...] }. Any other shape is treated as a
  // mistake and keeps the current list. An explicit empty array clears it.
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.dids)) {
    console.error('deny: deny.json must be { "dids": [...] }; keeping the current list');
    return false;
  }
  // Every entry must be a DID. Skipping a bad entry would re-enable that
  // account, so keep the previous list until the file is fixed.
  const dids = [];
  for (const d of parsed.dids) {
    if (typeof d !== "string" || !DID_RE.test(d.trim())) {
      console.error(`deny: entry ${dids.length + 1} is not a DID; keeping the current list`);
      return false;
    }
    dids.push(d.trim());
  }
  const next = new Set(dids);
  if (next.size !== denied.size || [...next].some((d) => !denied.has(d))) {
    console.log(`deny: list loaded, ${next.size} account(s)`);
  }
  denied = next;
  return true;
}

// At startup there is no previous list, and an unreadable file would mean
// nobody is denied, so refuse to start until the file is fixed. Removing
// the file would start with an empty list and let every denied account back.
if (!loadDenyList()) {
  console.error("deny: fix deny.json; not starting");
  process.exit(1);
}
setInterval(loadDenyList, DENY_RELOAD_MS);
process.on("SIGHUP", loadDenyList);

const isDenied = (did) => denied.has(did);

// ---- SSE fan-out ------------------------------------------------------------

/** Set of { res, did, spaces: Set<string> }. */
const subscribers = new Set();

/**
 * Send held invites to a newly connected desktop in pages, each after the
 * socket drains the previous one. Writing a large backlog at once would
 * fill the response buffer and trip MAX_STREAM_BUFFER, which is meant for
 * readers that stopped reading. A reader that does not drain a page within
 * REPLAY_DRAIN_MS is dropped.
 */
const REPLAY_PAGE = 100;
const REPLAY_DRAIN_MS = 30_000;

async function replayInvites(sub, did) {
  // Skip unsaved invites. They are announced once they reach the disk.
  const owed = invites.filter((v) => v.to === did && !isDenied(v.from) && savedToDisk(v));
  for (let i = 0; i < owed.length; i += REPLAY_PAGE) {
    if (sub.res.destroyed || sub.res.writableEnded) return;
    // Check each invite again, since while an earlier page drained the
    // deny list may have reloaded or another desktop may have handled it.
    for (const invite of owed.slice(i, i + REPLAY_PAGE)) {
      if (isDenied(invite.from) || !invites.includes(invite) || !savedToDisk(invite)) continue;
      writeTo(sub, inviteFrame(invite));
    }
    if (sub.res.writableNeedDrain) {
      // Whichever fires first removes the other two, so many pages do not
      // pile up listeners on one response.
      const drained = await new Promise((resolve) => {
        const done = (ok) => {
          clearTimeout(timer);
          sub.res.off("drain", onDrain);
          sub.res.off("close", onClose);
          resolve(ok);
        };
        const onDrain = () => done(true);
        const onClose = () => done(false);
        const timer = setTimeout(() => done(false), REPLAY_DRAIN_MS);
        sub.res.once("drain", onDrain);
        sub.res.once("close", onClose);
      });
      if (!drained) {
        subscribers.delete(sub);
        try {
          sub.res.destroy();
        } catch {
          // already gone
        }
        return;
      }
    }
  }
}

function writeTo(sub, line) {
  if (sub.res.destroyed || sub.res.writableEnded) {
    subscribers.delete(sub);
    return;
  }
  // A reader that stopped reading would make the buffer grow without
  // bound. Disconnect it; it can reconnect.
  if (sub.res.writableLength > MAX_STREAM_BUFFER) {
    subscribers.delete(sub);
    try {
      sub.res.destroy();
    } catch {
      // already gone
    }
    return;
  }
  try {
    sub.res.write(line);
  } catch {
    subscribers.delete(sub);
  }
}

/** Drop streams whose socket is closed, so counts stay accurate. */
function pruneSubscribers() {
  for (const sub of subscribers) {
    if (sub.res.destroyed || sub.res.writableEnded) subscribers.delete(sub);
  }
}

// Counters since start: notices received from hosts, frames sent, and
// notices with no listener. Counts only, no identities.
const tally = { noticesIn: 0, noticesRejected: 0, noticesDenied: 0, framesOut: 0, noticesUnheard: 0 };

/**
 * Send a change notice to every desktop that proved access to the space.
 * Returns the number of streams it was sent to.
 */
function broadcast(event) {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  let heard = 0;
  const now = Date.now();
  for (const sub of subscribers) {
    // Denied after connecting. End the stream now rather than at the next
    // reconnect.
    if (isDenied(sub.did)) {
      subscribers.delete(sub);
      try {
        sub.res.end();
      } catch {
        // already gone
      }
      continue;
    }
    if (event.space) {
      const until = sub.spaces.get(event.space);
      if (!until || until <= now) continue;
    }
    writeTo(sub, line);
    heard += 1;
    tally.framesOut += 1;
  }
  return heard;
}

/**
 * Web Push for people with no stream open: subscriptions, who can read which
 * chat space, and delivery. See push.mjs.
 */
let push;
try {
  push = createPush({
    dir: DATA_DIR,
    subject: process.env.VAPID_SUBJECT?.trim() || `https://${PUBLIC_HOST}`,
    // A stream only gets notices for spaces it watches. For a chat, a stream
    // not watching it (expired credential, or over the stream's cap) does
    // not count as open.
    online: (did, space) => {
      for (const sub of subscribers) {
        if (sub.did !== did || sub.res.destroyed || sub.res.writableEnded) continue;
        if (!space || (sub.spaces.get(space) ?? 0) > Date.now()) return true;
      }
      return false;
    },
    denied: (did) => isDenied(did),
  });
} catch (e) {
  // An unreadable or malformed push.json is left untouched.
  console.error("push:", e instanceof Error ? e.message : String(e), "; not starting");
  process.exit(1);
}

/** Send an invite to the recipient's open desktops only. */
function deliverInvite(invite) {
  if (isDenied(invite.from)) return;
  const line = inviteFrame(invite);
  for (const sub of subscribers) {
    if (sub.did === invite.to) writeTo(sub, line);
  }
}

setInterval(() => {
  for (const sub of subscribers) writeTo(sub, ": ping\n\n");
}, 25_000);

// ---- http -------------------------------------------------------------------

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    "access-control-max-age": "86400",
  };
}

function send(res, status, body, extra = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
    ...extra,
  });
  res.end(data);
}

function readBody(req, limit, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const settle = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(
      () => settle(reject, Object.assign(new Error("body timeout"), { timeout: true })),
      timeoutMs,
    );
    let data = "";
    // Let the stream decode UTF-8, since a multi-byte character can be
    // split across chunks.
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (done) return;
      data += chunk;
      if (data.length > limit) {
        req.pause();
        settle(resolve, null);
      }
    });
    req.on("end", () => settle(resolve, data));
    req.on("error", (e) => settle(reject, e));
    req.on("close", () => {
      if (!req.complete) {
        settle(reject, Object.assign(new Error("client aborted"), { aborted: true }));
      }
    });
  });
}

/**
 * Shared checks for a space owner reporting its members
 * (/space/member-removed, /space/members): a service-auth token from the
 * space's authority, a valid body, and a daily budget per owner and per
 * address, given as `budget` = [key, per owner, per address]. If any check
 * fails, sends the error response and returns undefined.
 */
async function ownerNotice(req, res, cors, { lxm, limit, budget, check, invalid, refused, chatOnly = false }) {
  const auth = await verifyServiceAuth(req.headers.authorization, lxm, req);
  if (!auth?.iss) return void refuseAuth(res, auth, cors);
  const callerDid = String(auth.iss).split("#")[0];
  const body = await parseJsonBody(req, res, cors, limit);
  if (body === undefined) return undefined;
  const space = body?.space;
  if (typeof space !== "string" || space.length > MAX_SPACE_URI_LENGTH || !SPACE_URI_RE.test(space)) {
    return void send(res, 400, { error: "InvalidSpaceUri" }, cors);
  }
  if (chatOnly && !isChatSpace(space)) {
    return void send(res, 400, { error: "InvalidRequest", message: "This only applies to chats." }, cors);
  }
  if (!check(body)) return void send(res, 400, { error: "InvalidRequest", message: invalid }, cors);
  // Only the space's authority changes its members, so only it can report them.
  if (authorityOf(space) !== callerDid) {
    return void send(res, 403, { error: "NotSpaceAuthority", message: refused }, cors);
  }
  const [key, perOwner, perIp] = budget;
  const ip = clientIp(req);
  if (ip && quotaExceeded(`${key}-ip:${ip}`, perIp)) {
    return void send(res, 429, { error: "RateLimited", message: "Too many notices from this network today." }, cors);
  }
  if (quotaExceeded(`${key}:${holderOf(callerDid)}`, perOwner)) {
    return void send(res, 429, { error: "RateLimited", message: "Too many notices today." }, cors);
  }
  recordCall(`${key}:${holderOf(callerDid)}`);
  if (ip) recordCall(`${key}-ip:${ip}`);
  return { space, body };
}

/** Body cap for every route but /events. */
const BODY_LIMIT = 8192;
/**
 * The /events body carries a space credential and signed headers per
 * space, about 2 KB each, for up to 100 spaces.
 */
const EVENTS_BODY_LIMIT = 262144;

async function parseJsonBody(req, res, cors, limit = BODY_LIMIT) {
  let body;
  try {
    body = await readBody(req, limit);
  } catch (e) {
    if (e?.aborted) {
      req.destroy();
      return undefined;
    }
    send(res, e?.timeout ? 408 : 400, { error: e?.timeout ? "Timeout" : "BadRequest" }, cors);
    return undefined;
  }
  if (body === null) {
    send(res, 413, { error: "TooLarge" }, cors);
    res.once("finish", () => req.destroy());
    return undefined;
  }
  try {
    return JSON.parse(body || "{}");
  } catch {
    send(res, 400, { error: "InvalidRequest", message: "Body must be JSON." }, cors);
    return undefined;
  }
}

const HOUR = 3600_000;

/** Operator token for detailed /health. If unset, details are never shown. */
const HEALTH_TOKEN = process.env.HEALTH_TOKEN?.trim() || "";

function healthAuthorized(req) {
  if (!HEALTH_TOKEN) return false;
  const given = String(req.headers.authorization ?? "").match(/^Bearer (.+)$/i)?.[1] ?? "";
  const want = createHash("sha256").update(HEALTH_TOKEN).digest();
  return timingSafeEqual(createHash("sha256").update(given).digest(), want);
}
/** Streams being opened (credentials still verifying), by address and by account. */
const opening = new Map();
const openingByDid = new Map();
let openingTotal = 0;

function countDown(map, key) {
  const left = (map.get(key) ?? 1) - 1;
  if (left > 0) map.set(key, left);
  else map.delete(key);
}

/** Reserve a slot for one more stream, or return null if the address, account or service is full. */
function reserveStream(ip, did) {
  pruneSubscribers();
  const pendingOnIp = opening.get(ip) ?? 0;
  let onIp = pendingOnIp;
  if (ip) for (const sub of subscribers) if (sub.ip === ip) onIp += 1;
  if (subscribers.size + openingTotal >= MAX_STREAMS_TOTAL) return null;
  if (ip && (onIp >= MAX_STREAMS_PER_IP || pendingOnIp >= MAX_OPENING_PER_IP)) return null;
  if ((openingByDid.get(did) ?? 0) >= MAX_OPENING_PER_DID) return null;
  opening.set(ip, pendingOnIp + 1);
  openingByDid.set(did, (openingByDid.get(did) ?? 0) + 1);
  openingTotal += 1;
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      openingTotal -= 1;
      countDown(opening, ip);
      countDown(openingByDid, did);
    },
  };
}

const DID_DOC = {
  "@context": ["https://www.w3.org/ns/did/v1"],
  id: SERVICE_DID,
  service: [
    {
      id: "#atproto_space_syncer",
      type: "AtprotoSpaceSyncer",
      serviceEndpoint: `https://${PUBLIC_HOST}`,
    },
  ],
};

const AUTH_REQUIRED = {
  error: "AuthRequired",
  message: "Sign in again.",
};

const server = createServer((req, res) => {
  // Catch here so one bad request cannot crash the process. An async throw
  // in a handler is an unhandled rejection, which is fatal in Node.
  handleRequest(req, res).catch((e) => {
    console.error("request failed:", e?.name ?? "Error");
    try {
      if (!res.headersSent) send(res, 500, { error: "InternalError" });
      else res.end();
    } catch {
      // the socket is already gone
    }
  });
});

async function handleRequest(req, res) {
  const cors = corsHeaders(req);
  const url = new URL(req.url, "http://localhost");

  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    return res.end();
  }

  // The service's identity. There is no /.well-known/atproto-did because
  // no account uses this name.
  if (url.pathname === "/.well-known/did.json") {
    return send(res, 200, DID_DOC);
  }

  if (url.pathname === "/health") {
    // Counts (load, denied accounts) are only shown with HEALTH_TOKEN.
    if (!healthAuthorized(req)) return send(res, 200, { ok: true }, cors);
    return send(
      res,
      200,
      {
        ok: true,
        service: SERVICE_ID,
        subscribers: subscribers.size,
        pendingInvites: invites.length,
        invitesDirty: savedGen < changeGen,
        invitesLastPersistErrorAt: lastPersistErrorAt,
        inboxes: INBOX_DIDS.size,
        denied: denied.size,
        ...tally,
        ...push.counts(),
      },
      cors,
    );
  }

  // A space host confirms that a registration naming this endpoint is real.
  // The token must match the one issued for that space.
  if (url.pathname === "/xrpc/com.atproto.space.confirmRegistration" && req.method === "POST") {
    const body = await parseJsonBody(req, res, {});
    if (body === undefined) return;
    const { space, token, challenge } = body;
    if (typeof space !== "string" || !SPACE_URI_RE.test(space) ||
        typeof challenge !== "string" || challenge.length > 512) {
      return send(res, 400, { error: "InvalidRequest" });
    }
    if (!isNotifyToken(NOTIFY_SECRET, space, token)) {
      return send(res, 400, { error: "InvalidToken", message: "Unknown registration." });
    }
    return send(res, 200, { challenge });
  }

  // Space hosts deliver updates here for every registration a desktop made
  // for this service. The token in the body is the only authentication.
  if (url.pathname === "/xrpc/com.atproto.space.notifySpaceUpdate" && req.method === "POST") {
    const body = await parseJsonBody(req, res, {});
    if (body === undefined) return;
    const notice = parseSpaceUpdate(body);
    if (!notice) {
      tally.noticesRejected += 1;
      return send(res, 400, { error: "InvalidRequest" });
    }
    const { space } = notice;
    if (!isNotifyToken(NOTIFY_SECRET, space, body.token)) {
      tally.noticesRejected += 1;
      return send(res, 400, { error: "InvalidToken" });
    }
    const authority = authorityOf(space);
    // Notices for a denied account's spaces or writes are not fanned out.
    // The host gets the normal response.
    if (isDenied(authority) || (notice.repo && isDenied(notice.repo))) {
      tally.noticesDenied += 1;
      return send(res, 200, {});
    }
    // Every desktop that watched a space got its token and keeps it after
    // leaving. The budget is per space and per sending address, so a
    // flooder uses up their own budget, not the space host's.
    const budget = `notify:${space}:${clientIp(req)}`;
    if (quotaExceeded(budget, MAX_NOTICES_PER_ISSUER_MIN, 60_000)) {
      tally.noticesRejected += 1;
      return send(res, 429, { error: "RateLimited", message: "Too many notices for one space." });
    }
    recordCall(budget, 60_000);
    tally.noticesIn += 1;
    if (notice.kind === "ignored") return send(res, 200, {});
    // People with no open stream get chat writes by push. Once all tabs are
    // closed the registration lapses, and the first write after that
    // arrives as "expired".
    if (notice.kind === "write" || notice.kind === "expired") push.notifyChat(space, notice.repo);
    // The registration lapsed because nobody renewed it. Always end it by
    // refusing the notice, with the same response whether or not anyone is
    // watching, so a token holder learns nothing. A desktop still watching
    // gets a resync, which requests a new credential and so registers again.
    if (notice.kind === "expired") {
      if (![...subscribers].some((sub) => (sub.spaces.get(space) ?? 0) > Date.now())) {
        tally.noticesUnheard += 1;
      } else if (!quotaExceeded(`resync:${space}`, 1, 60_000)) {
        // At most once a minute per space, so a token holder repeating it
        // cannot keep desktops busy re-registering.
        recordCall(`resync:${space}`, 60_000);
        broadcast({ kind: "resync", space });
      }
      return send(res, 400, { error: "RegistrationEnded", message: "Register again for further updates." });
    }
    // A deletion notice proves nothing on its own (anyone with the token can
    // send one), so held invites are kept. Each is checked against the
    // space host when picked up, and desktops check for themselves.
    const heard = broadcast(notice);
    if (heard === 0) tally.noticesUnheard += 1;
    return send(res, 200, {});
  }

  // A desktop sends someone an invite to a space it owns.
  if (url.pathname === "/invite" && req.method === "POST") {
    const auth = await verifyServiceAuth(req.headers.authorization, LXM_INVITE, req);
    if (!auth?.iss) return refuseAuth(res, auth, cors);
    const callerDid = String(auth.iss).split("#")[0];
    const body = await parseJsonBody(req, res, cors);
    if (body === undefined) return;
    const { to, space } = body;
    if (typeof space !== "string" || space.length > MAX_SPACE_URI_LENGTH || !SPACE_URI_RE.test(space)) {
      return send(res, 400, { error: "InvalidSpaceUri" }, cors);
    }
    if (typeof to !== "string" || !DID_RE.test(to)) {
      return send(res, 400, { error: "InvalidRequest", message: "The recipient must be a DID." }, cors);
    }
    if (to === callerDid) {
      return send(res, 400, { error: "InvalidRequest", message: "You can't invite yourself." }, cors);
    }
    // Only the space's authority can invite, since only it can add the
    // recipient as a member.
    if (authorityOf(space) !== callerDid) {
      return send(
        res,
        403,
        { error: "NotSpaceAuthority", message: "Only the owner can invite people." },
        cors,
      );
    }
    // A denied sender gets the normal response, but nothing is kept or
    // delivered. This runs after validation so bad requests also get the
    // normal error.
    if (isDenied(callerDid)) return send(res, 200, {}, cors);
    const inviteIp = clientIp(req);
    if (inviteIp && quotaExceeded(`inv-ip:${inviteIp}`, MAX_INVITES_PER_IP_DAY)) {
      return send(
        res,
        429,
        { error: "RateLimited", message: "Too many invites from this network today." },
        cors,
      );
    }
    if (quotaExceeded(`inv:${holderOf(callerDid)}`, MAX_INVITES_PER_SENDER_DAY)) {
      return send(
        res,
        429,
        { error: "RateLimited", message: "Daily invite limit reached." },
        cors,
      );
    }
    recordCall(`inv:${holderOf(callerDid)}`);
    if (inviteIp) recordCall(`inv-ip:${inviteIp}`);
    // A repeat of a held invite is delivered again, not stored twice. It
    // keeps its original time, so repeating it does not extend its week in
    // the mailbox, and it counts against the budget like any other send.
    const held = invites.find((v) => v.from === callerDid && v.to === to && v.space === space);
    if (held) {
      // It may be only in memory after a failed write, so acknowledge it
      // once it is on disk. If it was never announced, the write that saves
      // it delivers and pushes it, so do not deliver it here too.
      const first = unannounced.has(held);
      if (!(await invitesSaved())) return send(res, 503, STORAGE_UNAVAILABLE, { ...cors, "retry-after": "5" });
      if (!first) deliverInvite(held);
      return send(res, 200, {}, cors);
    }
    const invite = addInvite(callerDid, to, space);
    if (!invite) {
      return send(res, 429, { error: "RateLimited", message: "Too many pending invites. Try again later." }, cors);
    }
    // Acknowledge only once it is on disk. On failure the invite stays in
    // memory for the write retry, and the sender's retry finds it held.
    if (!(await invitesSaved())) return send(res, 503, STORAGE_UNAVAILABLE, { ...cors, "retry-after": "5" });
    // announceSaved delivers and pushes it. The response is the same
    // whether or not the recipient has ever connected, so it does not
    // reveal who uses this service.
    return send(res, 200, {}, cors);
  }

  // The owner removed a member from a chat, so stop pushing it to that
  // account. Only chats use push, so other spaces are refused. The response
  // is the same whether or not any push state existed, and is sent once the
  // removal is on disk so a restart cannot bring the member back. `rev` is
  // the owner's revision for the removal (see /space/members).
  if (url.pathname === "/space/member-removed" && req.method === "POST") {
    const notice = await ownerNotice(req, res, cors, {
      lxm: LXM_MEMBER_REMOVED,
      limit: BODY_LIMIT,
      budget: ["rm", MAX_INVITES_PER_SENDER_DAY, MAX_INVITES_PER_IP_DAY],
      check: ({ member, rev }) => typeof member === "string" && DID_RE.test(member) && isRev(rev),
      invalid: "Member must be a DID, with a revision.",
      refused: "Only the owner can remove people.",
      chatOnly: true,
    });
    if (!notice) return;
    push.forgetMember(notice.body.member, notice.space, notice.body.rev);
    if (!(await pushSaved())) return send(res, 503, STORAGE_UNAVAILABLE, { ...cors, "retry-after": "5" });
    return send(res, 200, {}, cors);
  }

  // The owner sends a chat's member list. Only those members and the owner
  // get pushes for it, and anyone left off stops immediately. `rev` is the
  // owner's revision (a time in ms, strictly increasing per space on its
  // desktop). A roster no newer than the stored one gets { applied: false }
  // and changes nothing.
  if (url.pathname === "/space/members" && req.method === "POST") {
    const notice = await ownerNotice(req, res, cors, {
      lxm: LXM_MEMBERS,
      limit: ROSTER_BODY_LIMIT,
      budget: ["ros", MAX_ROSTERS_PER_SENDER_DAY, MAX_ROSTERS_PER_IP_DAY],
      check: ({ members, rev }) =>
        Array.isArray(members) &&
        members.length <= MAX_ROSTER_MEMBERS &&
        members.every((d) => typeof d === "string" && DID_RE.test(d)) &&
        isRev(rev),
      invalid: `Members must be at most ${MAX_ROSTER_MEMBERS} DIDs, with a revision.`,
      refused: "Only the owner can set the members.",
      chatOnly: true,
    });
    if (!notice) return;
    const applied = push.setRoster(notice.space, [...new Set(notice.body.members)], notice.body.rev);
    // A roster can remove people, so respond only once it is on disk. This
    // also covers a repeat of a roster accepted but not yet saved.
    if (!(await pushSaved())) return send(res, 503, STORAGE_UNAVAILABLE, { ...cors, "retry-after": "5" });
    return send(res, 200, { applied }, cors);
  }

  // The recipient has handled an invite; stop holding it.
  if (url.pathname.startsWith("/invite/") && req.method === "DELETE") {
    const auth = await verifyServiceAuth(req.headers.authorization, LXM_INVITE_HANDLED, req);
    if (!auth?.iss) return refuseAuth(res, auth, cors);
    const callerDid = String(auth.iss).split("#")[0];
    let id;
    try {
      id = decodeURIComponent(url.pathname.slice("/invite/".length));
    } catch {
      return send(res, 400, { error: "InvalidRequest" }, cors);
    }
    if (!id || id.length > 128) return send(res, 400, { error: "InvalidRequest" }, cors);
    removeInvite(id, callerDid);
    // Wait even if it was already gone from memory, since that removal may
    // not have reached disk yet.
    if (!(await invitesSaved())) return send(res, 503, STORAGE_UNAVAILABLE, { ...cors, "retry-after": "5" });
    // Same response whether or not it existed.
    return send(res, 200, {}, cors);
  }

  // Desktops stream here. It is a POST because each space comes with proof
  // of access (a credential plus signed headers), which does not belong in a
  // URL. A stream with no spaces is fine and still receives invites.
  if (url.pathname === "/events" && req.method === "POST") {
    const auth = await verifyServiceAuth(req.headers.authorization, LXM_EVENTS, req);
    if (!auth?.iss) return refuseAuth(res, auth, cors);
    const callerDid = String(auth.iss).split("#")[0];
    if (isDenied(callerDid)) return send(res, 403, { error: "Denied" }, cors);

    const streamIp = clientIp(req);
    const holder = holderOf(callerDid);
    const tooMany = () =>
      send(res, 429, { error: "RateLimited", message: "Too many connections. Try again later." }, cors);
    if (
      quotaExceeded(`ev:${holder}`, MAX_STREAM_CALLS, HOUR) ||
      (streamIp && quotaExceeded(`ev-ip:${streamIp}`, MAX_STREAM_CALLS_PER_IP, HOUR))
    ) {
      return tooMany();
    }
    recordCall(`ev:${holder}`, HOUR);
    if (streamIp) recordCall(`ev-ip:${streamIp}`, HOUR);

    // Hold a slot until the stream is registered, so a burst cannot all
    // pass the check while the first is still verifying.
    const slot = reserveStream(streamIp, holder);
    if (!slot) {
      return send(res, 429, { error: "RateLimited", message: "Too many connections." }, cors);
    }
    let sub;
    // Reading the body and verifying credentials has a time limit. A slow
    // or stalled request is dropped and its slot freed.
    const checkTimer = setTimeout(() => {
      slot.release();
      res.destroy();
    }, STREAM_CHECK_TIMEOUT_MS);
    try {
      const body = await parseJsonBody(req, res, cors, EVENTS_BODY_LIMIT);
      if (body === undefined) return;
      // This device's push subscription, or its removal (by endpoint). An
      // invalid one is ignored, since live updates do not depend on it.
      if (body?.push === null) push.removeDevice(callerDid, body.pushEndpoint);
      else {
        if (body?.push !== undefined) push.addDevice(callerDid, body.push);
        // Accept the filter from any desktop of an account with push
        // devices, even one without push on, so a change on one device
        // reaches the others.
        if (body?.pushFilter !== undefined) push.setFilter(callerDid, body.pushFilter);
      }
      // Each space is kept until its credential expires. A member removed
      // after connecting gets notices only for the rest of the credential's
      // life (at most one hour), the same window it grants on the hosts.
      const allowed = new Map(); // space -> expiry, ms
      const issued = new Map(); // space -> when its credential was issued, ms
      const presented = Array.isArray(body?.spaces) ? body.spaces.slice(0, MAX_STREAM_SPACES) : [];
      if (
        quotaExceeded(`evp:${holder}`, MAX_STREAM_PROOFS, HOUR, presented.length) ||
        (streamIp && quotaExceeded(`evp-ip:${streamIp}`, MAX_STREAM_PROOFS_PER_IP, HOUR, presented.length))
      ) {
        return void tooMany();
      }
      if (presented.length > 0) {
        recordCall(`evp:${holder}`, HOUR, presented.length);
        if (streamIp) recordCall(`evp-ip:${streamIp}`, HOUR, presented.length);
      }
      for (const entry of presented) {
        const space = entry?.space;
        if (typeof space !== "string" || !SPACE_URI_RE.test(space)) continue;
        // Skip a space that cannot be verified (a malformed authority
        // document, for example). The stream still opens with the rest.
        let access = null;
        try {
          access = await verifySpaceAccess(space, entry.credential, entry.headers, streamIp);
        } catch (e) {
          console.warn("events: could not verify a space");
        }
        if (res.destroyed) return;
        if (access) {
          allowed.set(space, access.exp * 1000);
          issued.set(space, access.iat * 1000);
        }
      }
      if (res.destroyed) return;

      // Check again, since another connection from this account may have
      // arrived during verification. The cap is per holder (all identities
      // under one did:web domain share it). A new stream replaces the
      // account's own oldest. An account with none open has to wait if
      // other identities of its holder fill the cap.
      pruneSubscribers();
      const closing = streamRoom([...subscribers], callerDid, holder, MAX_STREAMS_PER_DID);
      if (!closing) return void tooMany();
      for (const oldest of closing) {
        subscribers.delete(oldest);
        try {
          oldest.res.end();
        } catch {
          // already gone
        }
      }
      push.recordProofs(callerDid, allowed.keys(), issued);

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
        ...cors,
      });
      sub = { res, did: callerDid, holder, ip: streamIp, spaces: allowed };
      subscribers.add(sub);
    } finally {
      clearTimeout(checkTimer);
      slot.release();
    }
    if (res.destroyed) {
      subscribers.delete(sub);
      return;
    }
    const allowed = sub.spaces;
    // End the stream when the first credential expires, or at the maximum
    // age if that is sooner. The desktop reconnects with fresh credentials
    // (normally it renews before this).
    const soonest = Math.min(...allowed.values(), Date.now() + MAX_STREAM_AGE_MS);
    const cutoff = setTimeout(() => {
      subscribers.delete(sub);
      if (!res.writableEnded) res.end();
    }, Math.max(1_000, soonest - Date.now()));
    // Listen on the response, not the request. The request's close can
    // fire as soon as its body has been read.
    res.once("close", () => {
      subscribers.delete(sub);
      clearTimeout(cutoff);
    });
    // The hello lists the spaces this stream watches, so a desktop can see
    // which requested spaces were not accepted (for example, the authority's
    // document did not resolve) and retry soon. Each comes with the token
    // the desktop uses to register this service, issued only for spaces it
    // proved it can read.
    const tokens = Object.fromEntries([...allowed.keys()].map((space) => [space, notifyToken(NOTIFY_SECRET, space)]));
    const pushFilterRev = push.filterRev(callerDid);
    writeTo(
      sub,
      `data: ${JSON.stringify({
        kind: "hello",
        service: SERVICE_ID,
        spaces: [...allowed.keys()],
        tokens,
        vapidKey: push.vapidPublicKey,
        // Only for accounts with push devices. A desktop with newer
        // preferences then sends them.
        ...(pushFilterRev !== null ? { pushFilterRev } : {}),
      })}\n\n`,
    );
    // Send invites that arrived while this desktop was away, at the
    // reader's pace, since an inbox may have thousands.
    void replayInvites(sub, callerDid);
    return;
  }

  send(res, 404, { error: "NotFound" }, cors);
}

server.listen(PORT, HOST, () => {
  console.log(`syncer listening on ${HOST}:${PORT}`);
});
