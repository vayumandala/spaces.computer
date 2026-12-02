import { faviconHost, fetchFavicon } from "@/lib/favicon";

/**
 * `/api/favicon?host=<hostname>` returns a bookmarked site's icon, fetched
 * server-side instead of by the browser. Anything other than a small
 * recognised image is a 404, and the bookmark falls back to its letter
 * tile. Results are cached in the Workers cache for a day (icon) or an hour
 * (no icon). Under Node every request is a 404.
 */

const DAY = 86_400;

/**
 * True on Cloudflare Workers, where outbound requests can't reach private
 * or local addresses. Under Node the address check and the connection would
 * be separate DNS lookups, so the route doesn't fetch there.
 */
function onWorkers(): boolean {
  return (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent === "Cloudflare-Workers";
}

/** The Workers cache, or null when there is none (e.g. `next dev`). */
function edgeCache(): Cache | null {
  const c = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  return c ?? null;
}

const fixedHeaders = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
};

function none(): Response {
  return new Response(null, {
    status: 404,
    headers: { ...fixedHeaders, "cache-control": "public, max-age=3600" },
  });
}

export async function GET(request: Request) {
  const host = faviconHost(new URL(request.url).searchParams.get("host"));
  if (!host || !onWorkers()) return none();
  const cache = edgeCache();
  // Cache key is the host only, ignoring other query params.
  const key = new Request(new URL(`/api/favicon?host=${encodeURIComponent(host)}`, request.url));
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) return hit;

  const icon = await fetchFavicon(host);
  const res = icon
    ? new Response(icon.bytes, {
        status: 200,
        headers: {
          ...fixedHeaders,
          "content-type": icon.type,
          "cache-control": `public, max-age=${DAY}, s-maxage=${DAY}`,
        },
      })
    : none();
  if (cache) await cache.put(key, res.clone()).catch(() => {});
  return res;
}
