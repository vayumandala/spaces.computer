import { parseAtIdentifier, type ParsedSpaceRecord } from "./uri";
import { asDid } from "@/lib/identity/resolve";

/**
 * Resolve a record link's author to a DID. Record windows match authors by
 * DID, but an at:// URI may use a handle, so it is resolved before opening.
 * An unresolvable handle is returned as an error for the caller to show,
 * rather than treated as a deleted record.
 */
export async function resolveRecordAuthor(
  raw: string,
  resolve: (actor: string) => Promise<string | null> = asDid,
): Promise<{ ok: true; did: string } | { ok: false; message: string }> {
  const did = await resolve(raw).catch(() => null);
  if (did) return { ok: true, did };
  return { ok: false, message: `Couldn't find ${raw.startsWith("did:") ? raw : `@${raw}`}.` };
}

/** Queue navigation until the desktop has approved the containing space. */
export function browseSpaceLink(
  identifier: string,
  open: (checkedSpace: string, record?: ParsedSpaceRecord) => void,
) {
  const link = parseAtIdentifier(identifier);
  if (link.kind !== "space" && link.kind !== "space-record") return null;
  if (link.kind === "space") return { kind: "open" as const, uri: link.uri, onOpen: open };
  return { kind: "open" as const, uri: link.space, onOpen: (checkedSpace: string) => open(checkedSpace, link) };
}
