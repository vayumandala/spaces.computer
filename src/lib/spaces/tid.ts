/**
 * TID (timestamp identifier) encoding and decoding. A TID is 13 characters
 * of sortable base32 for a 64-bit value: a zero top bit, 53 bits of
 * microseconds since the Unix epoch, and 10 bits of clock id. Revs and TID
 * rkeys therefore carry their creation time.
 */

const CHARSET = "234567abcdefghijklmnopqrstuvwxyz";

/** Encode a time as a TID. */
export function dateToTid(date: Date, clockId = 0): string {
  const micros = BigInt(date.getTime()) * 1000n;
  let value = (micros << 10n) | BigInt(clockId & 0x3ff);
  let out = "";
  for (let i = 12; i >= 0; i--) {
    out += CHARSET[Number((value >> BigInt(i * 5)) & 31n)];
  }
  return out;
}

export function tidToDate(tid: string): Date | null {
  if (!/^[2-7a-z]{13}$/.test(tid)) return null;
  let value = 0n;
  for (const c of tid) {
    const idx = CHARSET.indexOf(c);
    if (idx < 0) return null;
    value = (value << 5n) | BigInt(idx);
  }
  const micros = value >> 10n;
  const ms = Number(micros / 1000n);
  if (!Number.isFinite(ms) || ms <= 0 || ms > 4102444800000) return null;
  return new Date(ms);
}

/** How far ahead of the local clock a rev can be and still be accepted, to allow for clock drift. */
export const REV_SKEW_MS = 10 * 60_000;

/**
 * Whether a rev from another host is a valid TID no later than shortly
 * after now. A far-future rev would stay newest forever, so it is rejected.
 */
export function plausibleRev(rev: unknown, now = Date.now()): rev is string {
  if (typeof rev !== "string") return false;
  const at = tidToDate(rev);
  return !!at && at.getTime() <= now + REV_SKEW_MS;
}

/** Compact relative time: "2m", "3h", "5d", else a short date. */
export function relativeTime(date: Date, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - date.getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * The best timestamp for a record: an ISO createdAt in the value, else a TID
 * rkey, else the rev.
 */
export function recordDate(record: {
  rkey: string;
  rev?: string;
  value?: unknown;
}): Date | null {
  const v = record.value;
  if (typeof v === "object" && v !== null) {
    const createdAt = (v as Record<string, unknown>).createdAt;
    if (typeof createdAt === "string") {
      const d = new Date(createdAt);
      if (!Number.isNaN(d.getTime())) return d;
    }
  }
  return tidToDate(record.rkey) ?? (record.rev ? tidToDate(record.rev) : null);
}

/**
 * Compare two timestamps as instants, so "06:30-04:00" sorts after "10:00Z".
 * Falls back to string comparison if either does not parse.
 */
export function compareInstants(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
  return a < b ? -1 : a > b ? 1 : 0;
}
