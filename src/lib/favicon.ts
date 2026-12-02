/**
 * Bookmark icons, fetched through the app's Worker (`/api/favicon`) so the
 * browser does not contact every bookmarked site. The Worker only requests
 * `https://<host>/favicon.ico` and only returns small images of a known
 * type.
 */

import { isPublicHostname, resolvesToPublicAddresses } from "@/lib/identity/resolve";

/** Maximum size of one icon. */
export const MAX_FAVICON_BYTES = 100 * 1024;
const TIMEOUT_MS = 5_000;
/** Maximum redirects. Each must stay on https and the same host. */
const MAX_REDIRECTS = 2;

/**
 * Lower-cased hostname to fetch an icon for, or null if it is not a public
 * dotted DNS name (see isPublicHostname). Rejects IP literals, ports,
 * localhost and LAN names.
 */
export function faviconHost(input: string | null | undefined): string | null {
  if (typeof input !== "string") return null;
  const host = input.trim().toLowerCase().replace(/\.$/, "");
  return host && isPublicHostname(host) ? host : null;
}

/** Icon URL for a bookmark, or null if there is no host to fetch from. */
export function faviconSrc(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = faviconHost(u.hostname);
  return host ? `/api/favicon?host=${encodeURIComponent(host)}` : null;
}

/**
 * Detects the image type from the leading bytes, for the allowed icon
 * types. SVG is excluded because, served from this origin, it could run
 * script when opened directly.
 */
export function imageTypeOf(bytes: Uint8Array): string | null {
  const at = (i: number, ...b: number[]) => b.every((v, k) => bytes[i + k] === v);
  if (bytes.length >= 4 && at(0, 0x00, 0x00, 0x01, 0x00)) return "image/x-icon";
  if (bytes.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (bytes.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) {
    return "image/gif";
  }
  if (bytes.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (bytes.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/** Reads the body, or returns null if it exceeds `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Fetches a site's icon. Returns null if there is no icon, it is not an
 * allowed image, it is too large or slow, it redirects off the host, or the
 * name does not resolve to public addresses. Redirects stay on the same
 * host, so one address check covers them.
 */
export async function fetchFavicon(
  host: string,
  fetchImpl: typeof fetch = fetch,
  isPublic: (host: string) => Promise<boolean> = (h) => resolvesToPublicAddresses(h, fetchImpl),
): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | null> {
  if (faviconHost(host) !== host) return null;
  if (!(await isPublic(host).catch(() => false))) return null;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let url = new URL(`https://${host}/favicon.ico`);
  try {
    for (let hop = 0; ; hop++) {
      const res = await fetchImpl(url, {
        redirect: "manual",
        signal,
        headers: { accept: "image/*" },
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get("location");
        if (!location || hop >= MAX_REDIRECTS) return null;
        const next = new URL(location, url);
        if (next.protocol !== "https:" || next.hostname !== host || next.port !== "" || next.username || next.password) {
          return null;
        }
        url = next;
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const declared = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (!declared.startsWith("image/") || declared.includes("svg")) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const bytes = await readCapped(res, MAX_FAVICON_BYTES);
      if (!bytes || bytes.byteLength === 0) return null;
      const type = imageTypeOf(bytes);
      return type ? { bytes, type } : null;
    }
  } catch {
    return null;
  }
}
