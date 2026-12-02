/** Wire validation shared by the syncer service and its protocol tests. */

import { createHmac, timingSafeEqual } from "node:crypto";
import { parseSpaceToken, verifyCredentialSig, verifySpaceToken } from "@atproto/space";
import { getDomain } from "tldts";

/** Space URI: at:space/{spaceDid}/{spaceType}/{skey}. This is the only form accepted on the wire. */
export const SPACE_URI_PREFIX = "at:space/";
export const SPACE_URI_RE =
  /^at:space\/did:[a-z]+:[A-Za-z0-9.\-_:%]+\/[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+){2,}\/[^/]{1,512}$/;

/** The DID a space URI is anchored to. */
export const spaceAuthorityOf = (space) => space.slice(SPACE_URI_PREFIX.length).split("/")[0];
/** The space type of a space URI. */
export const spaceTypeOf = (space) => space.slice(SPACE_URI_PREFIX.length).split("/")[1];

/**
 * Converts a space (or space record) URI stored on disk in the old at:// form
 * to the at:space/ form. Other values are returned unchanged. Only for state
 * written by an older syncer, not for wire input. Idempotent.
 */
export function fromLegacySpaceUri(value) {
  if (typeof value !== "string") return value;
  const m = /^at:\/\/(did:[^/]+)\/space\/(.+)$/.exec(value);
  return m ? `${SPACE_URI_PREFIX}${m[1]}/${m[2]}` : value;
}
export const DID_RE = /^did:(plc|web):[A-Za-z0-9._%:-]{1,256}$/;
const TID_RE = /^[234567abcdefghijklmnopqrstuvwxyz]{13}$/;

/**
 * Returns the key a DID's rate budgets are counted under. A did:plc has its
 * own. All did:webs under one registrable domain share a budget. The domain
 * comes from the Public Suffix List, including private suffixes.
 */
export function holderOf(did) {
  if (typeof did !== "string" || !did.startsWith("did:web:")) return did;
  let host = did.slice("did:web:".length).split(":")[0];
  try {
    host = decodeURIComponent(host);
  } catch {
    // Keep it as written. It still maps to a single holder.
  }
  host = host.split(":")[0].toLowerCase();
  return `did:web:${getDomain(host, { allowPrivateDomains: true }) ?? host}`;
}

/**
 * Makes room for one more stream from `did` (under `holder`), with at most
 * `max` streams per holder. `streams` is the open list of { did, holder },
 * oldest first. Returns the streams to close (this DID's oldest), or null if
 * the holder's other identities already use the whole share.
 */
export function streamRoom(streams, did, holder, max) {
  const theirs = streams.filter((s) => s.holder === holder);
  const mine = theirs.filter((s) => s.did === did);
  const over = theirs.length - max + 1;
  if (over <= 0) return [];
  if (mine.length < over) return mine.length === 0 ? null : mine;
  return mine.slice(0, over);
}

/**
 * Checks for a did:key multibase of a compressed P-256 or K-256 point: "z"
 * plus base58 of a 2-byte multicodec prefix and 33 key bytes, always 48
 * characters. DID documents come from untrusted servers, so the length is
 * checked before decoding.
 */
export function isCompressedKeyMultibase(value) {
  return typeof value === "string" && /^z[1-9A-HJ-NP-Za-km-z]{48}$/.test(value);
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Commit data (a SHA-256 digest) in Lexicon JSON. Accepts standard base64 with or without padding. */
function isDigest(value) {
  if (!isObject(value) || typeof value.$bytes !== "string") return false;
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(value.$bytes)) return false;
  const bytes = Buffer.from(value.$bytes, "base64");
  return bytes.length === 32 && bytes.toString("base64").replace(/=+$/, "") === value.$bytes.replace(/=+$/, "");
}

const REPO_WRITE = "com.atproto.space.defs#repoWrite";
const REPO_REMOVED = "com.atproto.space.defs#repoRemoved";
const SPACE_DELETED = "com.atproto.space.notifySpaceUpdate#spaceDeleted";
const REGISTRATION_EXPIRED = "com.atproto.space.notifySpaceUpdate#registrationExpired";

const NOTIFY_EPOCH_MS = 24 * 3600_000;

/**
 * Token a space host includes with each notice for `space`. It is derived
 * from the syncer's secret and is the same for every desktop and
 * authorization within one epoch (one day).
 */
export function notifyToken(secret, space, now = Date.now()) {
  const epoch = Math.floor(now / NOTIFY_EPOCH_MS);
  return createHmac("sha256", secret).update(`${space}:${epoch}`).digest("base64url");
}

/**
 * Whether `token` is a valid notify token for `space`. Accepts the current
 * epoch's token and the previous one, since a desktop stays registered with
 * the old token until its next credential carries the new one.
 */
export function isNotifyToken(secret, space, token, now = Date.now()) {
  if (typeof token !== "string" || token.length > 512) return false;
  const got = Buffer.from(token);
  let ok = false;
  for (const at of [now, now - NOTIFY_EPOCH_MS]) {
    const want = Buffer.from(notifyToken(secret, space, at));
    if (got.length === want.length && timingSafeEqual(got, want)) ok = true;
  }
  return ok;
}

const TID_CHARS = "234567abcdefghijklmnopqrstuvwxyz";
/** Maximum allowed clock skew for a revision dated in the future. */
const MAX_TID_AHEAD_MS = 10 * 60_000;

/**
 * Checks for a TID dated no later than shortly after now. Anyone with a
 * space's notify token can send a notice, and a revision far in the future
 * would outrank every real revision after it.
 */
function isTid(value, now = Date.now()) {
  if (typeof value !== "string" || !TID_RE.test(value)) return false;
  let n = 0n;
  for (const c of value) n = (n << 5n) | BigInt(TID_CHARS.indexOf(c));
  return Number((n >> 10n) / 1000n) <= now + MAX_TID_AHEAD_MS;
}

/**
 * Parses a notifySpaceUpdate body into an event frame. The revision chain is
 * passed through without being stored or applied. Returns null if malformed,
 * or `{ kind: "ignored" }` for an unknown update type.
 */
export function parseSpaceUpdate(body) {
  if (!isObject(body) || !isObject(body.update)) return null;
  const { space, update } = body;
  if (typeof space !== "string" || !SPACE_URI_RE.test(space)) return null;
  const { $type, repo, repoRev, data, spaceRev, prevSpaceRev } = update;
  const chain = prevSpaceRev === undefined ? {} : { prevSpaceRev };
  if (prevSpaceRev !== undefined && !isTid(prevSpaceRev)) return null;
  switch ($type) {
    case REPO_WRITE:
      if (typeof repo !== "string" || !DID_RE.test(repo)) return null;
      if (!isTid(repoRev) || !isTid(spaceRev) || !isDigest(data)) return null;
      return { kind: "write", space, repo, repoRev, data: { $bytes: data.$bytes }, spaceRev, ...chain };
    case REPO_REMOVED:
      if (typeof repo !== "string" || !DID_RE.test(repo) || !isTid(spaceRev)) return null;
      return { kind: "removed", space, repo, spaceRev, ...chain };
    case SPACE_DELETED:
      return { kind: "deleted", space };
    case REGISTRATION_EXPIRED:
      return { kind: "expired", space };
    default:
      return { kind: "ignored", space };
  }
}

/**
 * Headers arrive as JSON inside /events, not as Node's normalized headers.
 * Reject arrays and case variants of the same field before normalization;
 * joining them would make the signed authorization or audience ambiguous.
 */
export function normalizeProofHeaders(value) {
  if (!isObject(value)) return null;
  const normalized = Object.create(null);
  for (const [name, content] of Object.entries(value)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return null;
    const lower = name.toLowerCase();
    if (Object.hasOwn(normalized, lower)) return null;
    if (typeof content !== "string" || !content || /[\r\n]/.test(content)) return null;
    normalized[lower] = content;
  }
  return normalized;
}

/**
 * Returns the authority's account key, the only key allowed to issue
 * credentials. The upstream token parser already rejects any header kid other
 * than "#atproto".
 */
export function credentialSigningKey(doc, authority) {
  if (!isObject(doc) || doc.id !== authority) throw new Error("No authority document");
  const methods = Array.isArray(doc.verificationMethod) ? doc.verificationMethod : [];
  const method = methods.find((entry) =>
    isObject(entry) && (entry.id === "#atproto" || entry.id === `${authority}#atproto`),
  );
  if (!isCompressedKeyMultibase(method?.publicKeyMultibase)) throw new Error("No credential signing key");
  return `did:key:${method.publicKeyMultibase}`;
}

/**
 * Verifies access to one space on /events. The embedded HTTP message
 * signature proves possession of the credential's P-256 key. A credential
 * can be reused until it expires.
 *
 * @returns `{ exp, iat }` of the verified credential in seconds, or false.
 */
export async function verifyEventSpaceAccess({ space, credential, headers, audience, getSigningKey }) {
  if (typeof space !== "string" || !SPACE_URI_RE.test(space)) return false;
  if (typeof credential !== "string") return false;
  try {
    const normalized = normalizeProofHeaders(headers);
    if (!normalized) return false;
    const authorization = normalized.authorization?.match(/^Atproto-Space-Credential (\S+)$/i);
    if (authorization?.[1] !== credential || normalized["atproto-space-audience"] !== audience) return false;

    const authority = spaceAuthorityOf(space);
    const parsed = parseSpaceToken("credential", credential);
    if (parsed.payload.iss !== authority || parsed.payload.sub !== space) return false;
    if (Object.hasOwn(parsed.payload, "aud")) return false;
    const { payload } = await verifySpaceToken("credential", credential, {
      sub: space,
      getSigningKey,
    });
    await verifyCredentialSig(normalized, payload.cnf.kid);
    return { exp: payload.exp, iat: payload.iat };
  } catch {
    return false;
  }
}
