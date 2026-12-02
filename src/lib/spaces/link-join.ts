/**
 * Decide whether a link can join you to someone else's space. Links are
 * treated like invites: the same block list and reach setting apply. Joining
 * writes to your home space, so the desktop asks first unless the space is
 * yours or already listed.
 */

import { useAuthStore } from "@/stores/auth";
import { sessionCanWrite } from "./scopes";
import { resolveHandle, resolveIdentity } from "@/lib/identity/resolve";
import { listedSpaces } from "@/lib/hooks/use-invites";
import { listContacts } from "./contacts";
import { mayReach, readPreferences, type Preferences } from "./preferences";
import { formatSpaceUri, parseAtIdentifier } from "./uri";

/** Choose the action using the active account at lookup or confirmation time. */
export function permittedLinkKind(kind: "open" | "chat" | "shared", forDid: string) {
  const auth = useAuthStore.getState();
  if (auth.activeSessionDid !== forDid) return null;
  const session = auth.sessions.find((s) => s.did === forDid);
  if (!session) return null;
  return sessionCanWrite(session) ? kind : "open";
}

/**
 * The verdict is open (the space is yours or already listed), ask (can join
 * after the user confirms) or blocked (not allowed, so write nothing). Join
 * and open `uri`, the checked space in DID form, not the link's URI.
 */
export type LinkJoin =
  | { verdict: "open"; uri: string }
  | { verdict: "blocked"; uri: string; owner?: string }
  | { verdict: "ask"; owner: string; uri: string };

export function linkJoinVerdict(input: {
  did: string;
  owner: string;
  /** The space's DID-form URI. */
  uri: string;
  listed: boolean;
  prefs: Preferences;
  isContact: boolean;
}): LinkJoin {
  if (input.owner === input.did || input.listed) return { verdict: "open", uri: input.uri };
  if (!mayReach(input.prefs, input.owner, input.isContact)) {
    return { verdict: "blocked", uri: input.uri, owner: input.owner };
  }
  return { verdict: "ask", owner: input.owner, uri: input.uri };
}

/** Anything that can't be checked is blocked. */
export async function checkLinkJoin(did: string, space: string): Promise<LinkJoin> {
  // The DID-form space, once resolved, so a later failure can still report it.
  let checked: { uri: string; owner: string } | null = null;
  try {
    const parsed = parseAtIdentifier(space);
    if (parsed.kind !== "space") return { verdict: "blocked", uri: space };
    let owner = parsed.authority.raw;
    let uri = parsed.uri;
    if (!owner.startsWith("did:")) {
      // Only the DID, not its document. A did:web document is on the owner's
      // own server, so fetching it before approval would tell them who is
      // looking.
      const resolved = await resolveHandle(owner, undefined, true);
      if (!resolved?.startsWith("did:")) return { verdict: "blocked", uri: space };
      owner = resolved;
      uri = formatSpaceUri(owner, parsed.spaceType, parsed.skey);
    }
    checked = { uri, owner };
    if (owner === did) return { verdict: "open", uri };
    // Check the list first. A space you're already in needs no preference or contact check.
    if ((await listedSpaces(did)).has(uri)) return { verdict: "open", uri };
    const prefs = await readPreferences(did);
    const isContact =
      prefs.inviteReach === "contacts" ? (await listContacts(did)).some((c) => c.subject === owner) : false;
    return linkJoinVerdict({ did, owner, uri, listed: false, prefs, isContact });
  } catch {
    return checked ? { verdict: "blocked", ...checked } : { verdict: "blocked", uri: space };
  }
}

/**
 * Compose intents can only prefill the composer for someone else's space.
 * A crafted link could otherwise prefill a record into your own spaces
 * (the home space holds contacts, preferences and invitations, so one click
 * on create would do it). When signed out, there's no way to tell which
 * spaces are yours, so prefill is off.
 */
export function composePrefillAllowed(did: string | null, owner: string): boolean {
  return did !== null && owner.startsWith("did:") && owner !== did;
}

/**
 * The DID-form space to prefill into, or null for no prefill. Use this URI,
 * not the link's, because a handle could resolve to another account later.
 */
export async function prefillTarget(did: string | null, space: string): Promise<string | null> {
  try {
    const parsed = parseAtIdentifier(space);
    if (parsed.kind !== "space") return null;
    let owner = parsed.authority.raw;
    if (!owner.startsWith("did:")) owner = (await resolveIdentity(owner))?.did ?? "";
    if (!composePrefillAllowed(did, owner)) return null;
    return formatSpaceUri(owner, parsed.spaceType, parsed.skey);
  } catch {
    return null;
  }
}
