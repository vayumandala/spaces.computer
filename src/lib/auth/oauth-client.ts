/**
 * AT Protocol OAuth client wrapper, with a fallback for stock PDSes. When a
 * PDS rejects `space:` scopes, login retries under a basic client_id with
 * only `atproto`. The library is imported dynamically so it never runs on
 * the server.
 */

import {
  buildDevOAuthClientId,
  DEV_CLIENT_ID_KEY,
  HANDLE_RESOLVER_URL,
  OAUTH_CALLBACK_URL,
  OAUTH_CLIENT_ID,
  OAUTH_FALLBACK_KEY,
  OAUTH_MODE_KEY,
  scopesForMode,
  type LoginMode,
} from "./constants";
import { storeReturnPath } from "./return-path";
import { SITE_ORIGIN } from "@/lib/site";
import { resolveHandle, resolveHandleViaXrpc } from "@/lib/identity/resolve";
import { Refusal } from "@/lib/spaces/errors";
import { scopeString, STOCK_PDS_SCOPES, grantedSpaceScopes } from "@/lib/spaces/scopes";
import { useAuthStore } from "@/stores/auth";
import type { AuthSession } from "./types";

type OAuthClientModule = typeof import("@atproto/oauth-client-browser");
type BrowserOAuthClientInstance = InstanceType<
  OAuthClientModule["BrowserOAuthClient"]
>;
export type OAuthSession = Awaited<
  ReturnType<BrowserOAuthClientInstance["restore"]>
>;

const MAX_AUTH_IDENTIFIER_LENGTH = 1024;

// One client per client_id. The stock-PDS fallback uses a different
// client_id, and token refresh MUST use the client_id the tokens were
// issued to. So restores look up the client per session (clientIdForDid)
// instead of using a tab-local override.
const clients = new Map<string, Promise<BrowserOAuthClientInstance>>();

function isDevelopment(): boolean {
  if (typeof window === "undefined") return false;
  // Only 127.0.0.1. getDevOAuthCallbackUrl pins the callback there, and on
  // localhost the redirect would land on a different origin without our
  // sessionStorage or the OAuth library's state.
  return window.location.hostname === "127.0.0.1";
}

/** Production basic client (no space: scopes) for the stock-PDS fallback. */
const OAUTH_CLIENT_ID_BASIC = `${SITE_ORIGIN}/oauth-client-metadata-basic.json`;

function getClientId(): string {
  if (typeof sessionStorage !== "undefined") {
    const override = sessionStorage.getItem(DEV_CLIENT_ID_KEY);
    if (override) return override;
  }
  if (isDevelopment()) return buildDevOAuthClientId();
  return OAUTH_CLIENT_ID;
}

const DID_RE = /^did:[a-z]+:[A-Za-z0-9._%:-]+$/;
const HANDLE_RE =
  /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

function isValidAuthIdentifier(identifier: string): boolean {
  if (!identifier || identifier.length > MAX_AUTH_IDENTIFIER_LENGTH) return false;
  return DID_RE.test(identifier) || HANDLE_RE.test(identifier);
}

/**
 * True if sign-in failed because the handle or DID has no account. Matches
 * the OAuthResolverError message instead of the class, because importing
 * the class would load @atproto/oauth-client-browser onto the server.
 */
export function isUnresolvedIdentity(message: string): boolean {
  return message.startsWith("Failed to resolve identity");
}

/** Show fixed text for OAuth callback errors, which can include provider-supplied descriptions. */
export function callbackFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/expired|unknown authorization session|invalid state/i.test(message)) return "Sign-in expired. Try again.";
  const code = error instanceof Error && "params" in error && error.params instanceof URLSearchParams
    ? error.params.get("error")
    : null;
  if (code === "access_denied" || code === "login_required" || /access_denied|login_required|denied/i.test(message)) {
    return "Sign-in was cancelled.";
  }
  return "Could not complete sign-in.";
}

export function resetOAuthClient(): void {
  clients.clear();
}

/**
 * The client_id this DID's session was issued under. It is read from the
 * persisted session store (localStorage) so it survives new tabs and
 * restarts, which a sessionStorage override would not. Refreshing under the
 * wrong client_id permanently breaks the session.
 */
function clientIdForDid(did: string): string {
  const session = useAuthStore
    .getState()
    .sessions.find((s) => s.did === did);
  // Newer sessions store their client_id.
  if (session?.clientId) return session.clientId;
  if (session?.stockFallback) {
    return isDevelopment()
      ? buildDevOAuthClientId(STOCK_PDS_SCOPES)
      : OAUTH_CLIENT_ID_BASIC;
  }
  return isDevelopment() ? buildDevOAuthClientId() : OAUTH_CLIENT_ID;
}

/**
 * Handle resolution for sign-in. The app's resolver (Slingshot, then DNS)
 * runs first and bsky.social is the fallback.
 */
type LoginDid = `did:plc:${string}` | `did:web:${string}`;
const loginHandleResolver = {
  async resolve(
    handle: string,
    options?: { signal?: AbortSignal },
  ): Promise<LoginDid | null> {
    const signal = options?.signal;
    const did =
      (await resolveHandle(handle, signal)) ??
      (await resolveHandleViaXrpc(HANDLE_RESOLVER_URL, handle, signal));
    return did && /^did:(plc|web):/.test(did) ? (did as LoginDid) : null;
  },
};

export async function getOAuthClient(
  clientId?: string,
): Promise<BrowserOAuthClientInstance> {
  if (typeof window === "undefined") {
    throw new Error("OAuth client can only be used in the browser");
  }
  const id = clientId ?? getClientId();
  // The promise is set synchronously so concurrent callers share one
  // instance per client_id.
  let pending = clients.get(id);
  if (!pending) {
    pending = (async () => {
      const { BrowserOAuthClient } = await import(
        "@atproto/oauth-client-browser"
      );
      return BrowserOAuthClient.load({
        clientId: id,
        handleResolver: loginHandleResolver,
      });
    })();
    clients.set(id, pending);
    pending.catch(() => clients.delete(id));
  }
  return pending;
}

/**
 * True if the error looks like the PDS rejecting space scopes or the
 * spaces client metadata (invalid_scope at PAR, or metadata scope
 * validation).
 */
function isScopeRejection(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const text = `${error.name} ${error.message}`.toLowerCase();
  if (text.includes("access_denied") || text.includes("login_required")) {
    return false;
  }
  return (
    text.includes("invalid_scope") ||
    text.includes("unsupported scope") ||
    (text.includes("scope") &&
      (text.includes("invalid") || text.includes("not supported")))
  );
}

async function redirectToAuthorize(
  client: BrowserOAuthClientInstance,
  identifier: string,
  scope: string,
): Promise<void> {
  if (isDevelopment()) {
    // Loopback client: no redirect_uri. The library uses the one in the
    // loopback client_id (http://127.0.0.1:<port>/auth/callback).
    await client.signInRedirect(identifier, { scope });
  } else {
    await client.signInRedirect(identifier, {
      scope,
      redirect_uri: OAUTH_CALLBACK_URL as `https://${string}`,
    });
  }
}

/**
 * Start the OAuth login flow. Tries the spaces scopes first. On a scope
 * rejection, retries under the basic client with only `atproto` and records
 * the fallback so the callback marks the session as not supporting spaces.
 */
export async function startLogin(
  identifier: string,
  mode: LoginMode,
  returnTo?: string,
): Promise<void> {
  const normalized = identifier.trim();
  if (!isValidAuthIdentifier(normalized)) {
    // Shown as the error line in the sign-in window.
    throw new Refusal("Enter a valid handle or DID");
  }

  storeReturnPath(returnTo);
  sessionStorage.setItem(OAUTH_MODE_KEY, mode);
  sessionStorage.removeItem(OAUTH_FALLBACK_KEY);
  sessionStorage.removeItem(DEV_CLIENT_ID_KEY);
  resetOAuthClient();

  const client = await getOAuthClient();
  try {
    await redirectToAuthorize(client, normalized, scopeString(scopesForMode(mode)));
    return;
  } catch (error) {
    if (!isScopeRejection(error)) throw error;
  }

  // Stock-PDS fallback: basic client, atproto scope only.
  sessionStorage.setItem(OAUTH_FALLBACK_KEY, "1");
  sessionStorage.setItem(
    DEV_CLIENT_ID_KEY,
    isDevelopment()
      ? buildDevOAuthClientId(STOCK_PDS_SCOPES)
      : OAUTH_CLIENT_ID_BASIC,
  );
  resetOAuthClient();
  const basicClient = await getOAuthClient();
  await redirectToAuthorize(basicClient, normalized, scopeString(STOCK_PDS_SCOPES));
}

/**
 * Process the OAuth callback. Returns null when the URL carries no callback
 * params (i.e. a normal page view).
 */
export async function processCallback(): Promise<{
  session: AuthSession;
  oauthSession: OAuthSession;
} | null> {
  const client = await getOAuthClient();
  const params = client.readCallbackParams();
  if (!params) return null;

  try {
    const { session: oauthSession } = await client.initCallback(params);

    const modeRaw = sessionStorage.getItem(OAUTH_MODE_KEY);
    const mode: LoginMode = modeRaw === "read-only" ? "read-only" : "explorer";
    const stockFallback = sessionStorage.getItem(OAUTH_FALLBACK_KEY) === "1";

    const tokenInfo = await oauthSession.getTokenInfo();
    const grantedScopes =
      typeof tokenInfo.scope === "string"
        ? tokenInfo.scope.split(" ").filter((s) => s.length > 0)
        : [];

    const spaceGrants = grantedSpaceScopes(grantedScopes);
    const session: AuthSession = {
      did: oauthSession.did,
      handle: oauthSession.did, // enriched later
      mode,
      grantedScopes,
      // Granted space scopes mean the PDS supports spaces, and the fallback
      // means it doesn't. Otherwise it's unknown until the capability probe.
      spacesCapable: spaceGrants.length > 0 ? true : stockFallback ? false : null,
      stockFallback,
      clientId: getClientId(),
      createdAt: Date.now(),
    };
    return { session, oauthSession };
  } finally {
    sessionStorage.removeItem(OAUTH_MODE_KEY);
    sessionStorage.removeItem(OAUTH_FALLBACK_KEY);
    // DEV_CLIENT_ID_KEY stays: token refresh must use the client_id used at
    // login. It is cleared at sign-out.
  }
}

/** Restore a session by DID. Cleans up sessions revoked by the server. */
export async function restoreSession(did: string): Promise<OAuthSession | null> {
  return (await probeSession(did)).session;
}

/**
 * Classifies a failed restore as "revoked" (by the host), "dropped" (the
 * library deleted the stored session) or "failed" (anything else). Checks
 * use the library's classes because its errors are all named "Error".
 */
export function sessionErrorOutcome(
  error: unknown,
  lib: Pick<OAuthClientModule, "TokenRefreshError" | "AuthMethodUnsatisfiableError"> | null,
): "revoked" | "dropped" | "failed" {
  if (!(error instanceof Error)) return "failed";
  if (lib && error instanceof lib.AuthMethodUnsatisfiableError) return "dropped";
  const c = (error as { cause?: unknown }).cause as { status?: unknown; error?: unknown } | undefined;
  const invalidGrant =
    !!lib &&
    error instanceof lib.TokenRefreshError &&
    !!c &&
    typeof c === "object" &&
    c.status === 400 &&
    c.error === "invalid_grant";
  const revoked =
    invalidGrant || error.message.includes("session was deleted") || error.message.includes("token has been revoked");
  return revoked ? "revoked" : "failed";
}

/**
 * Restore a session and classify any failure. Only "revoked" proves the
 * session expired. "failed" is usually a refresh that didn't get through.
 */
export async function probeSession(
  did: string,
): Promise<{ session: OAuthSession | null; outcome: "ok" | "revoked" | "dropped" | "failed" }> {
  try {
    const client = await getOAuthClient(clientIdForDid(did));
    // Default ("auto") refresh: tokens refresh only after they expire, and
    // that refresh is what tells us whether the grant is still valid. With
    // refresh off the probe would miss expiry. Forcing it would use a
    // refresh on every probe.
    const session = await client.restore(did);
    return { session, outcome: session ? "ok" : "failed" };
  } catch (error) {
    const lib = await import("@atproto/oauth-client-browser").catch(() => null);
    const outcome = sessionErrorOutcome(error, lib);
    if (outcome === "dropped") return { session: null, outcome };
    const revoked = outcome === "revoked";
    if (revoked) {
      try {
        const client = await getOAuthClient(clientIdForDid(did));
        await client.revoke(did).catch(() => {});
      } catch {
        // already gone
      }
    }
    return { session: null, outcome: revoked ? "revoked" : "failed" };
  }
}

export async function signOut(did: string): Promise<void> {
  try {
    const client = await getOAuthClient(clientIdForDid(did));
    await client.revoke(did);
  } finally {
    sessionStorage.removeItem(DEV_CLIENT_ID_KEY);
  }
}

/**
 * DPoP-signed fetch to the user's PDS. This is the `SessionFetch` used by
 * the spaces client.
 */
export async function getSessionFetch(
  did: string,
): Promise<((pathname: string, init?: RequestInit) => Promise<Response>) | null> {
  const session = await restoreSession(did);
  if (!session) return null;
  return (pathname, init) => session.fetchHandler(pathname, init);
}

export const __testing__ = {
  isValidAuthIdentifier,
  isScopeRejection,
  loginHandleResolver,
};
