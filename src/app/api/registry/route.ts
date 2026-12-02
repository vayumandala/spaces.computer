import { loadSlimRegistry } from "@/app/registry-loader";

/**
 * Slim registry for the Desktop. The browser fetches it after load so
 * rendering doesn't wait on lexicon.store. Edge-cached only when the
 * registry loaded.
 */
export async function GET() {
  const registry = await loadSlimRegistry();
  return Response.json(registry, {
    headers: {
      "cache-control": registry.ok
        ? "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
        : "no-store",
    },
  });
}
