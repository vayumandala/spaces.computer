/**
 * Slim, serializable registry that /api/registry sends to the Desktop. It
 * lives outside the client components because a server import from a "use
 * client" module gets a reference, not the value, so EMPTY_REGISTRY would
 * be undefined.
 */

export interface OsSpaceType {
  nsid: string;
  name: string | null;
  description: string | null;
  /** Key constraint: "literal:<value>", "tid", or "any"/null. */
  key: string | null;
  collections: string[];
}

export interface OsCollectionInfo {
  properties: string[];
  description: string | null;
}

export interface OsRegistry {
  /** False if the registry fetch failed. Pickers fall back to free text. */
  ok: boolean;
  /** True while the first fetch is in progress. */
  loading?: boolean;
  spaceTypes: OsSpaceType[];
  collections: Record<string, OsCollectionInfo>;
}

export const EMPTY_REGISTRY: OsRegistry = {
  ok: false,
  spaceTypes: [],
  collections: {},
};

