/**
 * Post-login session enrichment. Gets the handle and PDS from the DID
 * document (authoritative), profile data from the public Bluesky AppView
 * (best effort), and runs the spaces capability probe if login didn't
 * settle it.
 */

import { resolveIdentity } from "@/lib/identity/resolve";
import { detectSpacesSupport } from "@/lib/spaces/detect";
import type { AuthSession } from "./types";
import { plainLabel } from "@/lib/plain-text";

const BSKY_PUBLIC_API = "https://public.api.bsky.app";

async function fetchProfile(
  did: string,
): Promise<{ handle?: string; displayName?: string; avatar?: string } | null> {
  try {
    const res = await fetch(
      `${BSKY_PUBLIC_API}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`,
      { signal: AbortSignal.timeout(5_000) },
    );
    if (!res.ok) return null;
    return (await res.json()) as {
      handle?: string;
      displayName?: string;
      avatar?: string;
    };
  } catch {
    return null;
  }
}

/**
 * Fills in handle, display data, PDS and, if unknown, whether the PDS
 * supports spaces. Best effort and doesn't throw.
 */
export async function enrichSession(
  session: AuthSession,
): Promise<Partial<AuthSession>> {
  const patch: Partial<AuthSession> = {};

  const identity = await resolveIdentity(session.did).catch(() => null);
  if (identity) {
    if (identity.handle) patch.handle = identity.handle;
    if (identity.pds) patch.pds = identity.pds;
  }

  const profile = await fetchProfile(session.did);
  if (profile) {
    // The DID document's handle wins. The AppView's is only a fallback.
    if (profile.handle && !patch.handle) patch.handle = profile.handle;
    if (typeof profile.displayName === "string" && plainLabel(profile.displayName)) {
      patch.displayName = plainLabel(profile.displayName);
    }
    if (profile.avatar) patch.avatar = profile.avatar;
  }

  const pds = patch.pds ?? session.pds;
  if (session.spacesCapable === null && pds) {
    const support = await detectSpacesSupport(pds);
    if (support.supported !== null) patch.spacesCapable = support.supported;
  }

  return patch;
}
