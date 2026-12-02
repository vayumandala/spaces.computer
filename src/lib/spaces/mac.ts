/**
 * Response MACs for reads made with a space credential. The repo host keys
 * each MAC with a per-request shared secret. Commits and records read with a
 * credential are only used after the MAC verifies.
 */
import { jsonToLex, type JsonValue } from "@atproto/lex-json";
import {
  COMMIT_MAC_PROFILE,
  RECORD_MAC_PROFILE,
  encapsulate,
  formatMacRequest,
  verifyCommit,
  verifyRecord,
  type Encapsulation,
  type MacProfile,
  type SpaceCommit,
} from "@atproto/space";
import type { DidString, SpaceAtUriString, SpaceRefString } from "@atproto/syntax";
import { resolveDidDocument, type DidDocument } from "@/lib/identity/resolve";
import { MAX_JSON_BYTES, XrpcError, readJsonBounded } from "./errors";
import { formatSpaceRecordUri } from "./uri";

const MAC_METHODS: Record<string, MacProfile> = {
  "com.atproto.space.getRecord": RECORD_MAC_PROFILE,
  "com.atproto.space.getLatestCommit": COMMIT_MAC_PROFILE,
  "com.atproto.space.listRepoOps": COMMIT_MAC_PROFILE,
};

export function macTypeFor(method: string): MacProfile | null {
  return MAC_METHODS[method] ?? null;
}

function kemKeyIn(doc: DidDocument | null, did: string): string | null {
  const method = doc?.verificationMethod?.find(
    (m) => m.id === "#atproto_kem" || m.id === `${did}#atproto_kem`,
  );
  return method?.publicKeyMultibase ? `did:key:${method.publicKeyMultibase}` : null;
}

/**
 * The writer's published `#atproto_kem` key as a did:key. If the cached
 * document has no key, re-fetch it in case the key was published since.
 */
export async function kemKeyFor(did: string, fresh = false): Promise<string> {
  let doc = await resolveDidDocument(did, fresh);
  let key = kemKeyIn(doc, did);
  if (!key && !fresh) {
    doc = await resolveDidDocument(did, true);
    key = kemKeyIn(doc, did);
  }
  if (!doc) throw new XrpcError(502, "ServiceNotResolvable", `Could not look up ${did}`);
  if (!key) throw new XrpcError(502, "InvalidSpaceMac", `${did} hasn't published a key for verified reads`);
  return key;
}

/** The `Accept-Signature` header value that requests a MAC, and the encapsulation to verify it. */
export async function wantMac(profile: MacProfile, kemKey: string): Promise<{ header: string; encapsulation: Encapsulation }> {
  try {
    const encapsulation = await encapsulate(kemKey as DidString);
    return { header: formatMacRequest(profile, encapsulation.keyShare), encapsulation };
  } catch {
    throw new XrpcError(502, "InvalidSpaceMac", "The writer's key for verified reads is invalid");
  }
}

export const WANT_MAC_HEADER = "accept-signature";

/**
 * Whether the response matches its MAC. Every listRepoOps page and
 * getLatestCommit include the repo's current commit. Error responses return
 * true so the caller can report them.
 */
export async function verifyMacResponse(
  response: Response,
  url: URL,
  profile: MacProfile,
  encapsulation: Encapsulation,
): Promise<boolean> {
  if (!response.ok) return true;
  const space = url.searchParams.get("space") ?? "";
  const repo = url.searchParams.get("repo") ?? "";
  let body: Record<string, unknown> | null;
  try {
    body = await readJsonBounded(response.clone(), MAX_JSON_BYTES) as Record<string, unknown> | null;
  } catch (e) {
    // A too-large response is the host's fault, not a key problem, so don't retry.
    if (e instanceof XrpcError) {
      void response.body?.cancel().catch(() => {});
      throw e;
    }
    return false;
  }
  if (!body || typeof body !== "object") return false;
  const params = { ...encapsulation, headers: response.headers };
  if (profile === RECORD_MAC_PROFILE) {
    const uri = formatSpaceRecordUri(space, repo, url.searchParams.get("collection") ?? "", url.searchParams.get("rkey") ?? "");
    if (typeof body.uri !== "string" || typeof body.cid !== "string") return false;
    try {
      const value = jsonToLex(body.value as JsonValue);
      if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Uint8Array) return false;
      await verifyRecord(
        { uri: body.uri, cid: body.cid, value: value as Parameters<typeof verifyRecord>[0]["value"] },
        { ...params, uri: uri as SpaceAtUriString },
      );
      return true;
    } catch {
      return false;
    }
  }
  if (body.commit === undefined) return false;
  try {
    const commit = jsonToLex(body.commit as JsonValue) as unknown as SpaceCommit;
    verifyCommit(commit, { ...params, space: space as SpaceRefString, repo: repo as DidString });
    return true;
  } catch {
    return false;
  }
}
