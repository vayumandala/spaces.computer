import "server-only";

import { loadSpacesRegistry } from "@/lib/lexicon/registry";
import { EMPTY_REGISTRY, type OsRegistry } from "@/lib/lexicon/slim-registry";

/** Slim, serializable registry passed to the Desktop. */
export async function loadSlimRegistry(): Promise<OsRegistry> {
  try {
    const full = await loadSpacesRegistry();
    return {
      ok: true,
      spaceTypes: full.spaceTypes.map((t) => ({
        nsid: t.nsid,
        name: t.name,
        description: t.description,
        key: t.key,
        collections: t.collections,
      })),
      collections: Object.fromEntries(
        Object.entries(full.collections).map(([nsid, c]) => [
          nsid,
          { properties: c.properties, description: c.description },
        ]),
      ),
    };
  } catch {
    // Registry unavailable. Pickers fall back to free text.
    return EMPTY_REGISTRY;
  }
}
