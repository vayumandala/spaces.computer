/**
 * The OAuth scopes the app requests. `authority` defaults to `self`, which
 * covers only spaces the user owns, so the scopes set `authority=*`. A
 * manage scope without `action` widens to full read/write, so it sets
 * `action=read_self`.
 */

import { SYNCER_HOST } from "@/lib/site";

export const SCOPE_ATPROTO = "atproto";

/** Read the user's own repo in every space of every type. */
export const SCOPE_SPACE_READ_SELF = "space:*?authority=*&action=read_self";

/** Read every repo in every space the user can reach (implies read_self). */
export const SCOPE_SPACE_READ = "space:*?authority=*&action=read";

/** Write any collection in any space (collection=* is required under type=*). */
export const SCOPE_SPACE_WRITE =
  "space:*?authority=*&collection=*&action=create&action=update&action=delete";

/** Create, reconfigure and delete spaces. */
export const SCOPE_SPACE_MANAGE =
  "space:*?authority=*&action=read_self&manage=create&manage=update&manage=delete";

/**
 * Upload blobs of any type with com.atproto.repo.uploadBlob. Spaces have no
 * upload endpoint of their own, so a space record with a blob needs this
 * scope as well as its space scopes.
 */
export const SCOPE_BLOB = "blob:*/*";

/**
 * Write computer.spaces.profile/self, the sign-in marker in the user's
 * public repo. It is the only public record the app writes. Full-access
 * mode only.
 */
export const SCOPE_PROFILE = "repo:computer.spaces.profile";

/**
 * Get short-lived service auth tokens for the syncer. Full-access mode
 * only. `aud` must be a DID with a service fragment, and the getServiceAuth
 * call must use the exact same aud. An invalid rpc scope is dropped at
 * authorization without an error.
 */
export const SYNCER_SERVICE_AUD = `did:web:${SYNCER_HOST}#atproto_space_syncer`;
/**
 * One label per syncer route, so adding or splitting a route later does not
 * require users to sign in again for the others. These are labels, not XRPC
 * methods, since the routes are plain paths.
 */
export const SYNCER_LXM_EVENTS = "computer.spaces.syncer.events";
export const SYNCER_LXM_INVITE = "computer.spaces.syncer.invite";
export const SYNCER_LXM_INVITE_HANDLED = "computer.spaces.syncer.inviteHandled";
export const SYNCER_LXM_MEMBERS = "computer.spaces.syncer.members";
export const SYNCER_LXM_MEMBER_REMOVED = "computer.spaces.syncer.memberRemoved";
/** Sorted, matching the parser's canonical order, so the granted scope compares equal. */
const SYNCER_LXMS = [
  SYNCER_LXM_EVENTS,
  SYNCER_LXM_INVITE,
  SYNCER_LXM_INVITE_HANDLED,
  SYNCER_LXM_MEMBER_REMOVED,
  SYNCER_LXM_MEMBERS,
];
export const SCOPE_SERVICE_AUTH = `rpc?${SYNCER_LXMS.map((l) => `lxm=${l}`).join("&")}&aud=${SYNCER_SERVICE_AUD.replace("#", "%23")}`;

/** All scopes for full access. Each can be consented to separately. */
export const EXPLORER_SCOPES = [
  SCOPE_ATPROTO,
  SCOPE_SPACE_READ_SELF,
  SCOPE_SPACE_READ,
  SCOPE_SPACE_WRITE,
  SCOPE_SPACE_MANAGE,
  SCOPE_BLOB,
  SCOPE_PROFILE,
  SCOPE_SERVICE_AUTH,
];

/** Read-only mode. */
export const READONLY_SCOPES = [
  SCOPE_ATPROTO,
  SCOPE_SPACE_READ_SELF,
  SCOPE_SPACE_READ,
];

/** Fallback for PDSes that reject space: scopes with invalid_scope. */
export const STOCK_PDS_SCOPES = [SCOPE_ATPROTO];

export function scopeString(scopes: string[]): string {
  return scopes.join(" ");
}

/** The space scopes the PDS granted. */
export function grantedSpaceScopes(granted: string[]): string[] {
  return granted.filter((s) => s.startsWith("space:"));
}

export function canManageSpaces(granted: string[]): boolean {
  return granted.some((s) => s.startsWith("space:") && s.includes("manage="));
}

export function canWriteSpaces(granted: string[]): boolean {
  return granted.some(
    (s) => s.startsWith("space:") && /action=(create|update|delete)/.test(s),
  );
}

export function canUploadBlobs(granted: string[]): boolean {
  return granted.some((s) => s.startsWith("blob:"));
}

/** The parts of a session that decide what it may change. */
type Grants = { mode?: string; grantedScopes: string[]; spacesCapable?: boolean | null } | null | undefined;

/**
 * Whether an `rpc` scope grants the method `lxm` on the service `aud`. A
 * host may write the scope as `rpc:<lxm>?aud=` or `rpc?lxm=&lxm=&aud=`, in
 * any parameter order, with `*` for either part but not both. Parsed here
 * so the scope library stays out of the page bundle. The tests compare the
 * two.
 */
export function rpcScopeAllows(scope: string, aud: string, lxm: string): boolean {
  if (!scope.startsWith("rpc:") && !scope.startsWith("rpc?")) return false;
  try {
    const query = scope.indexOf("?");
    const params = new URLSearchParams(query === -1 ? "" : scope.slice(query + 1));
    for (const key of params.keys()) if (key !== "lxm" && key !== "aud") return false;
    const named = params.getAll("lxm");
    const positional = scope[3] === ":" ? decodeURIComponent(scope.slice(4, query === -1 ? undefined : query)) : undefined;
    // The method is written in one place or the other, never both.
    if (positional !== undefined && named.length > 0) return false;
    const methods = positional !== undefined ? [positional] : named;
    const audiences = params.getAll("aud");
    if (methods.length === 0 || audiences.length !== 1) return false;
    const anyMethod = methods.includes("*");
    if (anyMethod && audiences[0] === "*") return false;
    return (audiences[0] === "*" || audiences[0] === aud) && (anyMethod || methods.includes(lxm));
  } catch {
    // Bad percent-encoding from a host.
    return false;
  }
}

/** Whether this session may call a specific method on the configured syncer. */
export function sessionCanCallSyncer(session: Grants, lxm: string): boolean {
  return (
    !!session &&
    session.mode !== "read-only" &&
    session.grantedScopes.some((scope) => rpcScopeAllows(scope, SYNCER_SERVICE_AUD, lxm))
  );
}

/**
 * Whether this kind of sign-in asks for the syncer grant at all. A read-only
 * sign-in never does, and a host without spaces has none to give. Such a
 * session does not try for live updates, and it is not told to sign in
 * again, since that would end the same way.
 */
export function sessionAsksForSyncer(session: Grants): boolean {
  return !!session && session.mode !== "read-only" && session.spacesCapable !== false;
}

/** Whether a session may write records in spaces. A read-only sign-in never may. */
export function sessionCanWrite(session: Grants): boolean {
  return !!session && session.mode !== "read-only" && canWriteSpaces(session.grantedScopes);
}

/** Whether a session may create spaces. A read-only sign-in never may. */
export function sessionCanManage(session: Grants): boolean {
  return !!session && session.mode !== "read-only" && canManageSpaces(session.grantedScopes);
}
