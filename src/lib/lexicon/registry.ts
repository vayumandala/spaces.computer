import "server-only";
import { extractSpacesRegistry, type LexiconDoc, type SpacesRegistry } from "./extract";

/**
 * Server-side loader for the public lexicon registry. The response is
 * over Next's 2MB fetch-cache limit, so it is cached at module level, one
 * promise per server instance with a one-hour TTL.
 */

const SCHEMAS_URL = "https://schemas.lexicon.store";
const TTL_MS = 3600_000;

let cached: { docs: Promise<LexiconDoc[]>; fetchedAt: number } | null = null;

async function fetchDocs(): Promise<LexiconDoc[]> {
  const res = await fetch(SCHEMAS_URL, {
    cache: "no-store",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    throw new Error(`lexicon.store responded ${res.status}`);
  }
  const body = await res.json();
  const schemas = Array.isArray(body) ? body : body?.schemas;
  if (!Array.isArray(schemas)) throw new Error("The lexicon registry returned no schema list.");
  // One incomplete entry should not take every other publisher out of the picker.
  return schemas.filter((doc): doc is LexiconDoc => typeof doc?.id === "string" && doc.id.length > 0);
}

async function loadDocs(): Promise<LexiconDoc[]> {
  // Clear an expired snapshot so a fresh one loads.
  if (cached && Date.now() - cached.fetchedAt >= TTL_MS) {
    cached = null;
  }
  if (cached) return cached.docs;
  const entry = { docs: fetchDocs(), fetchedAt: Date.now() };
  cached = entry;
  // On failure, clear the entry so the next call refetches. Current waiters
  // share the failure instead of each retrying. The identity check keeps a
  // late rejection from evicting a newer snapshot.
  entry.docs.catch(() => {
    if (cached === entry) cached = null;
  });
  return entry.docs;
}

export async function loadSpacesRegistry(): Promise<SpacesRegistry> {
  return extractSpacesRegistry(await loadDocs());
}

/** One lexicon document by NSID, from the cached snapshot. */
export async function loadLexiconDoc(nsid: string): Promise<LexiconDoc | null> {
  const docs = await loadDocs();
  return docs.find((d) => d.id === nsid) ?? null;
}
