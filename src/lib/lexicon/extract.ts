/**
 * Extracts space types (`"type": "space"`) and permission sets
 * (`"type": "permission-set"`) from the public lexicon registry. Both are
 * regular `com.atproto.lexicon.schema` records in public repos, and
 * lexicon.store aggregates them.
 */

export interface LexiconDoc {
  id: string;
  defs?: Record<string, Record<string, unknown>>;
  [k: string]: unknown;
}

export interface SpaceTypeDecl {
  nsid: string;
  name: string | null;
  description: string | null;
  /** Key constraint: "literal:<value>", "tid", or "any". */
  key: string | null;
  collections: string[];
  raw: Record<string, unknown>;
}

export interface PermissionEntry {
  resource: string;
  /** space-resource fields */
  spaceType?: string;
  authority?: string;
  skey?: string;
  action?: string[];
  manage?: string[];
  collection?: string[];
  /** rpc-resource fields */
  lxm?: string[];
  aud?: string;
  inheritAud?: boolean;
  /** blob-resource fields */
  accept?: string[];
  raw: Record<string, unknown>;
}

export interface PermissionSetDecl {
  nsid: string;
  title: string | null;
  detail: string | null;
  titleLang?: Record<string, string>;
  detailLang?: Record<string, string>;
  permissions: PermissionEntry[];
  /** True when at least one entry requests resource "space". */
  touchesSpaces: boolean;
  raw: Record<string, unknown>;
}

export interface CollectionInfo {
  nsid: string;
  description: string | null;
  /** Top-level record property names, when the schema declares them. */
  properties: string[];
  recordKey: string | null;
}

export interface SpacesRegistry {
  spaceTypes: SpaceTypeDecl[];
  permissionSets: PermissionSetDecl[];
  /** Record-type info for every collection referenced by a space type. */
  collections: Record<string, CollectionInfo>;
  totalLexicons: number;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function langMap(v: unknown): Record<string, string> | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === "string") out[k] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

function extractPermission(raw: Record<string, unknown>): PermissionEntry {
  return {
    resource: str(raw.resource) ?? "unknown",
    spaceType: str(raw.spaceType) ?? undefined,
    authority: str(raw.authority) ?? undefined,
    skey: str(raw.skey) ?? undefined,
    action: Array.isArray(raw.action) ? strArray(raw.action) : undefined,
    manage: Array.isArray(raw.manage) ? strArray(raw.manage) : undefined,
    collection: Array.isArray(raw.collection)
      ? strArray(raw.collection)
      : undefined,
    lxm: Array.isArray(raw.lxm) ? strArray(raw.lxm) : undefined,
    aud: str(raw.aud) ?? undefined,
    inheritAud: typeof raw.inheritAud === "boolean" ? raw.inheritAud : undefined,
    accept: Array.isArray(raw.accept) ? strArray(raw.accept) : undefined,
    raw,
  };
}

function collectionInfo(nsid: string, doc: LexiconDoc | undefined): CollectionInfo {
  const main = doc?.defs?.main;
  if (!main || main.type !== "record") {
    return { nsid, description: null, properties: [], recordKey: null };
  }
  const record = main.record as Record<string, unknown> | undefined;
  const props =
    record && typeof record.properties === "object" && record.properties !== null
      ? Object.keys(record.properties)
      : [];
  return {
    nsid,
    description: str(main.description),
    properties: props,
    recordKey: str(main.key),
  };
}

/**
 * Checks every def of every doc, since a space or permission-set def can
 * use any def name (usually `main`).
 */
export function extractSpacesRegistry(docs: LexiconDoc[]): SpacesRegistry {
  const byId = new Map<string, LexiconDoc>();
  for (const d of docs) byId.set(d.id, d);

  const spaceTypes: SpaceTypeDecl[] = [];
  const permissionSets: PermissionSetDecl[] = [];

  for (const doc of docs) {
    for (const def of Object.values(doc.defs ?? {})) {
      // Registry data is untrusted. A def can be null or a primitive.
      if (typeof def !== "object" || def === null) continue;
      if (def.type === "space") {
        spaceTypes.push({
          nsid: doc.id,
          name: str(def.name),
          description: str(def.description),
          key: str(def.key),
          collections: strArray(def.collections),
          raw: def,
        });
      } else if (def.type === "permission-set") {
        const permissions = Array.isArray(def.permissions)
          ? def.permissions
              .filter(
                (p): p is Record<string, unknown> =>
                  typeof p === "object" && p !== null,
              )
              .map(extractPermission)
          : [];
        permissionSets.push({
          nsid: doc.id,
          title: str(def.title),
          detail: str(def.detail),
          titleLang: langMap(def["title:lang"]),
          detailLang: langMap(def["detail:lang"]),
          permissions,
          touchesSpaces: permissions.some((p) => p.resource === "space"),
          raw: def,
        });
      }
    }
  }

  const collections: Record<string, CollectionInfo> = {};
  for (const st of spaceTypes) {
    for (const nsid of st.collections) {
      if (!collections[nsid]) {
        collections[nsid] = collectionInfo(nsid, byId.get(nsid));
      }
    }
  }

  spaceTypes.sort((a, b) => a.nsid.localeCompare(b.nsid));
  permissionSets.sort((a, b) => a.nsid.localeCompare(b.nsid));

  return {
    spaceTypes,
    permissionSets,
    collections,
    totalLexicons: docs.length,
  };
}

/** Permission sets that request a given space type. */
export function permissionSetsForSpaceType(
  registry: SpacesRegistry,
  nsid: string,
): PermissionSetDecl[] {
  return registry.permissionSets.filter((ps) =>
    ps.permissions.some((p) => p.resource === "space" && p.spaceType === nsid),
  );
}

/**
 * Space types referenced by a permission set that have no published
 * declaration.
 */
export function danglingSpaceTypeRefs(registry: SpacesRegistry): {
  permissionSet: string;
  spaceType: string;
}[] {
  const declared = new Set(registry.spaceTypes.map((s) => s.nsid));
  const out: { permissionSet: string; spaceType: string }[] = [];
  for (const ps of registry.permissionSets) {
    for (const p of ps.permissions) {
      if (p.resource === "space" && p.spaceType && !declared.has(p.spaceType)) {
        out.push({ permissionSet: ps.nsid, spaceType: p.spaceType });
      }
    }
  }
  return out;
}
