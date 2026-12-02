/**
 * Identity resolution for any PDS, usable in the browser and on the server.
 * Handles resolve through Slingshot (fast, CORS-enabled) with DNS-over-HTTPS
 * as fallback. DID documents come from plc.directory or the did:web
 * well-known path.
 */
import { MAX_ERROR_BYTES, readJsonBounded } from "@/lib/spaces/errors";

const SLINGSHOT = "https://slingshot.microcosm.blue";
const PLC_DIRECTORY = "https://plc.directory";
const DOH = "https://cloudflare-dns.com/dns-query";

const TTL_OK_MS = 5 * 60_000;
const TTL_FAIL_MS = 30_000;

interface CacheEntry<T> {
  value: T | null;
  expires: number;
}
const handleCache = new Map<string, CacheEntry<string>>();
const didDocCache = new Map<string, CacheEntry<DidDocument>>();

export interface DidService {
  id: string;
  type: string;
  serviceEndpoint: string;
}

export interface DidDocument {
  id: string;
  alsoKnownAs?: string[];
  service?: DidService[];
  verificationMethod?: {
    id: string;
    type: string;
    publicKeyMultibase?: string;
  }[];
  [k: string]: unknown;
}

export interface ResolvedIdentity {
  did: string;
  handle: string | null;
  doc: DidDocument;
  pds: string | null;
  /** The account's space authority host. Same as its PDS. */
  spaceHost: string | null;
}

/**
 * Per-request timeout, combined with the caller's signal if given, so an
 * abandoned login cancels its lookups.
 */
function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(8_000);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeout, signal]);
  }
  const ctl = new AbortController();
  for (const s of [timeout, signal]) {
    if (s.aborted) {
      ctl.abort(s.reason);
      break;
    }
    s.addEventListener("abort", () => ctl.abort(s.reason), { once: true });
  }
  return ctl.signal;
}

async function fetchJson(
  url: string,
  init?: RequestInit,
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await fetch(url, {
    ...init,
    signal: requestSignal(signal),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`);
  // Size-limited because a did:web document can come from any host.
  return readJsonBounded(res, MAX_ERROR_BYTES);
}

/**
 * com.atproto.identity.resolveHandle on any XRPC host. Returns null if the
 * lookup fails. A caller abort is rethrown so it isn't treated as "does not
 * resolve".
 */
export async function resolveHandleViaXrpc(
  host: string,
  handle: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const body = (await fetchJson(
      `${host}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
      undefined,
      signal,
    )) as { did?: string };
    return typeof body.did === "string" ? body.did : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

function resolveHandleViaSlingshot(
  handle: string,
  signal?: AbortSignal,
): Promise<string | null> {
  return resolveHandleViaXrpc(SLINGSHOT, handle, signal);
}

async function resolveHandleViaDns(
  handle: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const body = (await fetchJson(
      `${DOH}?name=_atproto.${encodeURIComponent(handle)}&type=TXT`,
      { headers: { accept: "application/dns-json" } },
      signal,
    )) as { Answer?: { data?: string }[] };
    for (const ans of body.Answer ?? []) {
      const txt = (ans.data ?? "").replace(/^"|"$/g, "");
      if (txt.startsWith("did=")) return txt.slice(4);
    }
    return null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** Returns a DID as is, or resolves a handle to one. Null if it doesn't resolve. */
export async function asDid(actor: string, signal?: AbortSignal): Promise<string | null> {
  return actor.startsWith("did:") ? actor : resolveHandle(actor, signal);
}

/** Resolve a handle to a DID. Null if it doesn't resolve. */
export async function resolveHandle(
  handle: string,
  signal?: AbortSignal,
  /** Skip the cache. Use for checks that grant access. */
  fresh = false,
): Promise<string | null> {
  signal?.throwIfAborted();
  const key = handle.toLowerCase();
  const hit = handleCache.get(key);
  if (!fresh && hit && hit.expires > Date.now()) return hit.value;
  const did =
    (await resolveHandleViaSlingshot(key, signal)) ??
    (await resolveHandleViaDns(key, signal));
  handleCache.set(key, {
    value: did,
    expires: Date.now() + (did ? TTL_OK_MS : TTL_FAIL_MS),
  });
  return did;
}

/** TLDs that aren't public. */
const LOCAL_TLDS = new Set(["local", "localhost", "internal", "lan", "home", "corp", "intranet", "private", "test", "invalid", "example", "onion", "alt"]);

/** Fetch the DID document for a did:plc or did:web identifier. `fresh` skips the cache. */
export async function resolveDidDocument(did: string, fresh = false): Promise<DidDocument | null> {
  const hit = didDocCache.get(did);
  if (!fresh && hit && hit.expires > Date.now()) return hit.value;

  let doc: DidDocument | null = null;
  try {
    if (did.startsWith("did:plc:")) {
      doc = (await fetchJson(`${PLC_DIRECTORY}/${did}`)) as DidDocument;
    } else if (did.startsWith("did:web:")) {
      const id = did.slice("did:web:".length);
      const parts = id.split(":").map(decodeURIComponent);
      const host = parts[0];
      // Require a dotted name with an alphabetic TLD and no port, since
      // atproto only supports hostname-level did:web. This also rejects IP
      // literals, single-label names like localhost, and LAN-only names
      // (.local, .internal and similar).
      if (
        !/^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/.test(host) ||
        LOCAL_TLDS.has(host.slice(host.lastIndexOf(".") + 1).toLowerCase()) ||
        /(^|\.)home\.arpa$/i.test(host)
      ) {
        throw new Error(`invalid did:web host`);
      }
      // Segments must be plain names. "..", a slash or a query would change
      // the request path on the host.
      const segments = parts.slice(1);
      if (segments.some((p) => !/^[A-Za-z0-9._-]+$/.test(p) || p === "." || p === "..")) {
        throw new Error("invalid did:web path");
      }
      const path = segments.length > 0 ? segments.join("/") : ".well-known";
      doc = (await fetchJson(`https://${host}/${path}/did.json`)) as DidDocument;
    }
  } catch {
    doc = null;
  }
  if (doc && doc.id !== did) doc = null; // reject a mismatched document
  // If a forced lookup fails, keep the cached document for other callers
  // but don't return it as if it were fresh.
  if (!doc && fresh && hit?.value && hit.expires > Date.now()) return null;
  didDocCache.set(did, {
    value: doc,
    expires: Date.now() + (doc ? TTL_OK_MS : TTL_FAIL_MS),
  });
  return doc;
}

/** Names reserved for local networks (RFC 6761, 6762, 8375 and ICANN's .internal). */
const LOCAL_SUFFIX = /\.(local|localhost|home\.arpa|internal)$/i;

const PUBLIC_HOSTNAME =
  /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+([a-zA-Z]{2,63}|xn--[a-zA-Z0-9-]{1,59})$/;

/**
 * True for a public dotted DNS name. Rejects IP literals, ports,
 * single-label hosts and local-network suffixes.
 */
export function isPublicHostname(host: string): boolean {
  if (host.length > 253 || !PUBLIC_HOSTNAME.test(host) || LOCAL_SUFFIX.test(host)) return false;
  return !LOCAL_TLDS.has(host.slice(host.lastIndexOf(".") + 1).toLowerCase()) && !/(^|\.)home\.arpa$/i.test(host);
}

/** Parses a dotted-decimal IPv4 address to a 32-bit number, or null. */
function ipv4Number(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return null;
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
}

/** Non-public IPv4 blocks (RFC 6890, multicast and reserved). */
const IPV4_NOT_PUBLIC: [string, number][] = [
  ["0.0.0.0", 8], // this network, unspecified
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

function isPublicIpv4(n: number): boolean {
  return IPV4_NOT_PUBLIC.every(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(n / size) !== Math.floor(ipv4Number(base)! / size);
  });
}

/** Parses an IPv6 address to eight 16-bit groups, or null. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const tail: number[] = [];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = ipv4Number(dotted[2]);
    if (n === null) return null;
    tail.push(Math.floor(n / 65536), n % 65536);
    text = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string) => (s === "" ? [] : s.split(":"));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if (![...head, ...rest].every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const given = head.length + rest.length + tail.length;
  if (halves.length === 1 ? given !== 8 : given > 7) return null;
  const groups = [
    ...head.map((g) => parseInt(g, 16)),
    ...Array<number>(8 - given).fill(0),
    ...rest.map((g) => parseInt(g, 16)),
    ...tail,
  ];
  return groups;
}

/**
 * True if an IPv4 or IPv6 address is public. Rejects loopback, private,
 * link-local, carrier-grade NAT, unique local, multicast, unspecified,
 * documentation and other reserved ranges. IPv6 must be global unicast
 * (2000::/3). IPv4-mapped and NAT64 addresses are checked by their IPv4
 * part.
 */
export function isPublicAddress(ip: string): boolean {
  const v4 = ipv4Number(ip);
  if (v4 !== null) return isPublicIpv4(v4);
  const g = ipv6Groups(ip);
  if (!g) return false;
  const embedded = g[6] * 65536 + g[7];
  // ::ffff:a.b.c.d (mapped) and 64:ff9b::a.b.c.d (NAT64).
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPublicIpv4(embedded);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicIpv4(embedded);
  if ((g[0] & 0xe000) !== 0x2000) return false; // not global unicast: ::, ::1, fc00::/7, fe80::/10, ff00::/8 and the rest
  if (g[0] === 0x2001 && g[1] < 0x0200) return false; // 2001::/23 protocol assignments, Teredo among them
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x2002) return false; // 6to4, which can carry any IPv4 address
  if (g[0] === 0x3fff && g[1] < 0x1000) return false; // documentation (RFC 9637)
  return true;
}

/**
 * True if every address `host` resolves to is public. Uses DNS over HTTPS
 * and checks both A and AAAA. Returns false if the lookup fails or finds no
 * addresses. This checks the name, not the later connection.
 */
export async function resolvesToPublicAddresses(host: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!isPublicHostname(host)) return false;
  const signal = AbortSignal.timeout(5_000);
  const lookup = async (type: "A" | "AAAA", code: number): Promise<string[] | null> => {
    const res = await fetchImpl(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      // Workers doesn't support redirect: "error". A 3xx isn't ok, so it's rejected below.
      redirect: "manual",
      signal,
    });
    if (!res.ok) return null;
    const body = (await readJsonBounded(res, 64 * 1024)) as { Status?: unknown; Answer?: unknown };
    if (body.Status !== 0) return null;
    const answers = Array.isArray(body.Answer) ? body.Answer : [];
    return answers.flatMap((a: { type?: unknown; data?: unknown }) =>
      a?.type === code && typeof a.data === "string" ? [a.data] : [],
    );
  };
  try {
    const [v4, v6] = await Promise.all([lookup("A", 1), lookup("AAAA", 28)]);
    if (!v4 || !v6) return false;
    const all = [...v4, ...v6];
    return all.length > 0 && all.every(isPublicAddress);
  } catch {
    return false;
  }
}

/**
 * True if a DID document endpoint is safe to use: https, no userinfo, and a
 * public dotted DNS name. This stops a document from pointing requests at
 * an IP literal, localhost or another host on the user's network.
 */
function isPublicHttpsEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    PUBLIC_HOSTNAME.test(url.hostname) &&
    !LOCAL_SUFFIX.test(url.hostname)
  );
}

function serviceEndpoint(doc: DidDocument, idSuffix: string): string | null {
  const svc = (doc.service ?? []).find(
    (s) => s.id === `#${idSuffix}` || s.id === `${doc.id}#${idSuffix}`,
  );
  return svc && isPublicHttpsEndpoint(svc.serviceEndpoint)
    ? svc.serviceEndpoint
    : null;
}

/** Resolve a handle or DID to its identity and service endpoints. */
export async function resolveIdentity(
  actor: string,
  opts: { fresh?: boolean } = {},
): Promise<ResolvedIdentity | null> {
  // Use `fresh` when the result is stored (a grant). Otherwise a handle that
  // changed owners in the last few minutes would grant access to the old owner.
  const did = actor.startsWith("did:") ? actor : await resolveHandle(actor, undefined, opts.fresh === true);
  if (!did) return null;
  const doc = await resolveDidDocument(did);
  if (!doc) return null;
  const claimed =
    (doc.alsoKnownAs ?? [])
      .find((a) => a.startsWith("at://"))
      ?.slice("at://".length) ?? null;
  // The DID document only claims the handle. It's verified when the handle
  // resolves back to this DID (cached, and already done if the caller
  // passed the handle).
  let handle: string | null = null;
  if (claimed) {
    const verified =
      (!actor.startsWith("did:") &&
        actor.toLowerCase() === claimed.toLowerCase()) ||
      (await resolveHandle(claimed)) === did;
    // Handles are case-insensitive. Lowercase so a document's "aIice.example"
    // can't pass for "alice.example".
    handle = verified ? claimed.toLowerCase() : null;
  }
  const pds = serviceEndpoint(doc, "atproto_pds");
  return { did, handle, doc, pds, spaceHost: pds };
}
