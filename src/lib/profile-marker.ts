"use client";

/**
 * Public login marker at computer.spaces.profile/self. It is the only
 * public record this app writes. It sits in the user's public repo and marks
 * the account as having used spaces.computer. Relays crawl it, so anyone
 * (including us) can count users. Written once, on the first full-access
 * sign-in. Sessions without the repo scope skip it.
 */

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { SCOPE_PROFILE } from "@/lib/spaces/scopes";
import type { AuthSession } from "@/lib/auth/types";

const COLLECTION = "computer.spaces.profile";
const FLAG = "os-profile-marker";

/** Writes the marker if this account has none yet. Best effort. */
export async function ensureProfileMarker(session: AuthSession): Promise<void> {
  // Runs during sign-in, so any failure is swallowed rather than failing
  // the login.
  try {
    await writeProfileMarker(session);
  } catch {
    // Network, host or clock error. Retry on next sign-in.
  }
}

async function writeProfileMarker(session: AuthSession): Promise<void> {
  if (!session.grantedScopes.includes(SCOPE_PROFILE)) return;
  try {
    if (localStorage.getItem(FLAG) === session.did) return;
  } catch {
    // Storage unavailable. The existence check below still prevents duplicates.
  }

  const identity = await resolveIdentity(session.did);
  const pds = identity?.pds;
  if (!pds) return;

  // Check first, since the marker may exist from another device.
  const q = `repo=${encodeURIComponent(session.did)}&collection=${COLLECTION}&rkey=self`;
  const existing = await fetch(`${pds}/xrpc/com.atproto.repo.getRecord?${q}`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!existing.ok) {
    // Write only on RecordNotFound. A rate limit or server error should
    // leave things untouched.
    let errName = "";
    try {
      errName = ((await existing.json()) as { error?: string }).error ?? "";
    } catch {
      // non-JSON body
    }
    if (errName !== "RecordNotFound") return;
    const f = await getSessionFetch(session.did);
    if (!f) return;
    const put = await f("/xrpc/com.atproto.repo.putRecord", {
      method: "POST",
      signal: AbortSignal.timeout(8_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repo: session.did,
        collection: COLLECTION,
        rkey: "self",
        record: { $type: COLLECTION, createdAt: new Date().toISOString() },
      }),
    });
    if (!put.ok) return;
  }
  try {
    localStorage.setItem(FLAG, session.did);
  } catch {
    // storage unavailable
  }
}
