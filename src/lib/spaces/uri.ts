/**
 * Parsing and formatting for atproto spaces identifiers.
 *
 *   Space:        at:space/{spaceDid}/{spaceType}/{skey}
 *   Space record: at:space/{spaceDid}/{spaceType}/{skey}/{authorDid}/{collection}/{rkey}
 */

/** What every space URI starts with. */
export const SPACE_URI_PREFIX = "at:space/";

// atproto's DID syntax, matching @atproto/syntax: a lowercase method, then
// letters, digits, ".", "_", ":", "%" and "-", not ending in ":" or "%".
// Colons allow did:web ports and paths.
const DID_RE = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/;

/** Whether `value` is a syntactically valid DID (at most 2048 characters). */
export const isDid = (value: string): boolean => value.length <= 2048 && DID_RE.test(value);
const HANDLE_RE =
  /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const NSID_RE = /^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+){2,}$/;
// "." and ".." match the character class but are not valid keys.
const KEY_RE = /^(?!\.{1,2}$)[A-Za-z0-9._~:@!$&'()*+,;=%-]{1,512}$/;

/**
 * Full NSID syntax: domain segments of up to 63 letters, digits and inner
 * hyphens (the first cannot start with a digit), then a name of letters and
 * digits starting with a letter.
 */
const STRICT_NSID_RE =
  /^[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+\.[a-zA-Z][a-zA-Z0-9]{0,62}$/;
/** Record key syntax, which is narrower than a URI path segment. */
const RECORD_KEY_RE = /^(?!\.{1,2}$)[a-zA-Z0-9_~.:-]{1,512}$/;

/** Whether `value` is a valid NSID (at most 317 characters, 253 before the name). */
export const isNsid = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 317 &&
  value.lastIndexOf(".") <= 253 &&
  STRICT_NSID_RE.test(value);
/** Whether `value` is a valid record key. */
export const isRecordKey = (value: unknown): value is string => typeof value === "string" && RECORD_KEY_RE.test(value);

export interface AtAuthority {
  /** The identifier exactly as written (a DID or a handle). */
  raw: string;
  isDid: boolean;
}

export interface ParsedSpace {
  kind: "space";
  authority: AtAuthority;
  spaceType: string;
  skey: string;
  /** Canonical form: at:space/{authority}/{spaceType}/{skey} */
  uri: string;
}

export interface ParsedSpaceRecord {
  kind: "space-record";
  authority: AtAuthority;
  spaceType: string;
  skey: string;
  /** The author whose repo holds this record. Always a DID on the wire. */
  author: AtAuthority;
  collection: string;
  rkey: string;
  /** The containing space's canonical URI. */
  space: string;
  uri: string;
}

export interface ParsedAtUri {
  kind: "at-uri";
  authority: AtAuthority;
  collection?: string;
  rkey?: string;
  uri: string;
}

export interface ParseFailure {
  kind: "invalid";
  reason: string;
}

export type ParsedAtIdentifier =
  | ParsedSpace
  | ParsedSpaceRecord
  | ParsedAtUri
  | ParseFailure;

function parseAuthority(seg: string): AtAuthority | null {
  if (DID_RE.test(seg)) return { raw: seg, isDid: true };
  if (HANDLE_RE.test(seg)) return { raw: seg, isDid: false };
  return null;
}

function invalid(reason: string): ParseFailure {
  return { kind: "invalid", reason };
}

/**
 * Parse space segments: owner, spaceType, skey, and optionally author,
 * collection, rkey. On the wire the owner and author are DIDs. A link or
 * console path may use a handle for the owner, which the caller must
 * resolve before use (check authority.isDid).
 */
function parseSpaceSegments(segs: string[]): ParsedAtIdentifier {
  if (segs.length !== 3 && segs.length !== 6) {
    return invalid(`Expected 3 segments after at:space/ for a space or 6 for a record, got ${segs.length}.`);
  }
  const authority = parseAuthority(segs[0]);
  if (!authority) {
    return invalid(`"${segs[0]}" is not a DID or a handle.`);
  }
  const spaceType = segs[1];
  const skey = segs[2];
  if (!NSID_RE.test(spaceType)) {
    return invalid(`"${spaceType}" is not a valid space type NSID.`);
  }
  if (!KEY_RE.test(skey)) {
    return invalid(`"${skey}" is not a valid space key.`);
  }
  const spaceUri = formatSpaceUri(authority.raw, spaceType, skey);
  if (segs.length === 3) {
    return { kind: "space", authority, spaceType, skey, uri: spaceUri };
  }
  const author = parseAuthority(segs[3]);
  if (!author) {
    return invalid(`"${segs[3]}" is not a valid author DID or handle.`);
  }
  const collection = segs[4];
  const rkey = segs[5];
  if (!NSID_RE.test(collection)) {
    return invalid(`"${collection}" is not a valid collection NSID.`);
  }
  if (!KEY_RE.test(rkey)) {
    return invalid(`"${rkey}" is not a valid record key.`);
  }
  return {
    kind: "space-record",
    authority,
    spaceType,
    skey,
    author,
    collection,
    rkey,
    space: spaceUri,
    uri: formatSpaceRecordUri(spaceUri, author.raw, collection, rkey),
  };
}

/**
 * Parse any identifier: a space or space record (at:space/, or the old
 * at://.../space/... form, returned in the new form), or an ordinary at-uri.
 *
 * Accepts `at://` and the browser-collapsed `at:/` for the old and public
 * forms, with or without a trailing slash.
 */
export function parseAtIdentifier(input: string): ParsedAtIdentifier {
  const trimmed = input.trim();
  if (trimmed.startsWith(SPACE_URI_PREFIX)) {
    let rest = trimmed.slice(SPACE_URI_PREFIX.length);
    if (rest.endsWith("/")) rest = rest.slice(0, -1);
    if (rest.length === 0) return invalid("Missing space DID.");
    const segs = rest.split("/");
    if (segs.some((s) => s.length === 0)) return invalid("Empty path segment.");
    return parseSpaceSegments(segs);
  }
  const m = trimmed.match(/^at:\/{1,2}/);
  if (!m) return invalid("Not an at:// or at:space/ identifier.");
  let rest = trimmed.slice(m[0].length);
  if (rest.endsWith("/")) rest = rest.slice(0, -1);
  if (rest.length === 0) return invalid("Missing authority.");

  const segs = rest.split("/");
  if (segs.some((s) => s.length === 0)) {
    return invalid("Empty path segment.");
  }

  const authority = parseAuthority(segs[0]);
  if (!authority) {
    return invalid(`"${segs[0]}" is not a DID or a handle.`);
  }

  if (segs[1] === "space") {
    // The old form: at://{authority}/space/{type}/{key}[/{author}/{collection}/{rkey}].
    return parseSpaceSegments([segs[0], ...segs.slice(2)]);
  }

  // Ordinary at-uri: authority[/collection[/rkey]]
  if (segs.length > 3) {
    return invalid("Too many segments for an at-uri.");
  }
  const collection = segs[1];
  const rkey = segs[2];
  if (collection !== undefined && !NSID_RE.test(collection)) {
    return invalid(`"${collection}" is not a valid collection NSID.`);
  }
  if (rkey !== undefined && !KEY_RE.test(rkey)) {
    return invalid(`"${rkey}" is not a valid record key.`);
  }
  let uri = `at://${authority.raw}`;
  if (collection) uri += `/${collection}`;
  if (rkey) uri += `/${rkey}`;
  return { kind: "at-uri", authority, collection, rkey, uri };
}

/**
 * Convert an old-form space or space record URI to the new form. Anything
 * else is returned unchanged. Use on alpha-era URIs from records and
 * storage before comparing or storing them.
 */
export function normalizeSpaceUri(value: string): string {
  if (value.startsWith(SPACE_URI_PREFIX)) return value;
  if (!/^at:\/\/[^/]+\/space\//.test(value)) return value;
  const parsed = parseAtIdentifier(value);
  return (parsed.kind === "space" || parsed.kind === "space-record") && parsed.authority.isDid ? parsed.uri : value;
}

/** The DID (or handle, in old links) that owns a space URI, or "" if it is not a space URI. */
export function spaceAuthority(space: string): string {
  const parsed = parseAtIdentifier(space);
  return parsed.kind === "space" || parsed.kind === "space-record" ? parsed.authority.raw : "";
}

/** Build a canonical space URI. */
export function formatSpaceUri(
  authority: string,
  spaceType: string,
  skey: string,
): string {
  return `${SPACE_URI_PREFIX}${authority}/${spaceType}/${skey}`;
}

/** Build a canonical space-record URI. */
export function formatSpaceRecordUri(
  space: string,
  author: string,
  collection: string,
  rkey: string,
): string {
  return `${space}/${author}/${collection}/${rkey}`;
}

/**
 * Rebuild an identifier from Next.js catch-all route segments. The router
 * may percent-encode segments.
 */
export function identifierFromRouteSegments(segments: string[]): string | null {
  if (segments.length === 0) return null;
  const decoded = segments.map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  if (decoded[0] !== "at:" && !decoded[0].startsWith("at:")) {
    // No scheme: treat as authority[/...].
    return `at://${decoded.join("/")}`;
  }
  if (decoded[0] === "at:") {
    const rest = decoded.slice(1);
    // A kept double slash leaves an empty segment.
    if (rest[0] === "") rest.shift();
    return `at://${rest.join("/")}`;
  }
  // A single segment holding the whole encoded URI.
  return decoded.join("/");
}

/**
 * The path of a link that opens an identifier on this site. The identifier
 * goes after the #. A browser keeps that part to itself and does not send it
 * with the request, so no server or log on the way learns which space a link
 * is for.
 */
export function linkPath(identifier: string): string {
  return `/#${encodeURI(identifier)}`;
}

/** The identifier after the # of a page address, or null if that part holds something else. */
export function identifierFromHash(hash: string): string | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw) return null;
  let value = raw;
  try {
    value = decodeURIComponent(raw);
  } catch {
    // Not percent-encoded text. Judge it as typed.
  }
  return /^at:/i.test(value) ? value : null;
}

/**
 * The identifier in pasted text. A web link that carries one after its #
 * (what Copy link gives) or in a /uri/ path (what it gave before) becomes
 * that identifier. Anything else is returned trimmed, for parseAtIdentifier
 * to judge.
 */
export function identifierFromPasted(text: string): string {
  const value = text.trim();
  if (!/^https?:\/\//i.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  const afterHash = identifierFromHash(url.hash);
  if (afterHash) return afterHash;
  if (!url.pathname.startsWith("/uri/")) return value;
  const segments = url.pathname.slice("/uri/".length).split("/");
  return identifierFromRouteSegments(segments) ?? value;
}
