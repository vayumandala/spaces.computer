/**
 * OAuth constants for the AT Protocol flow, including the space: scopes.
 */

import { EXPLORER_SCOPES, READONLY_SCOPES, STOCK_PDS_SCOPES } from "@/lib/spaces/scopes";
import { SITE_ORIGIN } from "@/lib/site";

/** Client metadata URL. Also the OAuth client_id in production. */
export const OAUTH_CLIENT_ID = `${SITE_ORIGIN}/oauth-client-metadata.json`;

export const OAUTH_CALLBACK_URL = `${SITE_ORIGIN}/auth/callback`;

/**
 * Fallback XRPC handle resolver for login, after the app's own resolver
 * (see loginHandleResolver in oauth-client.ts).
 */
export const HANDLE_RESOLVER_URL = "https://bsky.social";

/** localStorage key for the session store. */
export const AUTH_STORAGE_KEY = "atproto-space-auth";

/** sessionStorage keys, cleared after the callback or at sign-out. */
export const OAUTH_RETURN_TO_KEY = "atproto-space-oauth-return-to";
export const OAUTH_MODE_KEY = "atproto-space-oauth-mode";
export const OAUTH_FALLBACK_KEY = "atproto-space-oauth-stock-fallback";
export const DEV_CLIENT_ID_KEY = "atproto-space-oauth-dev-client-id";

export type LoginMode = "explorer" | "read-only";

export function scopesForMode(mode: LoginMode): string[] {
  return mode === "read-only" ? READONLY_SCOPES : EXPLORER_SCOPES;
}

export const LOGIN_MODE_LABELS: Record<
  LoginMode,
  { label: string; description: string }
> = {
  explorer: {
    label: "Full access",
    description:
      "Read your spaces, add and edit files, create and manage your own spaces",
  },
  "read-only": {
    label: "Read only",
    description: "Read your spaces",
  },
};

/**
 * Dev server port for the OAuth loopback redirect, taken from the page so
 * any dev port works. The SSR fallback (3000) is unused.
 */
function getDevPort(): string {
  if (typeof window !== "undefined") {
    if (window.location.port) return window.location.port;
    return window.location.protocol === "https:" ? "443" : "80";
  }
  return "3000";
}

export function getDevOAuthCallbackUrl(): string {
  return `http://127.0.0.1:${getDevPort()}/auth/callback`;
}

/**
 * Loopback client_id for local dev, per the atproto OAuth spec. It is
 * "http://localhost" with redirect_uri and all declared scopes as query
 * params (each scope percent-encoded, joined with +).
 */
export function buildDevOAuthClientId(scopes: string[] = EXPLORER_SCOPES): string {
  const unique = [...new Set([...scopes, ...STOCK_PDS_SCOPES])];
  const scopeParam = unique.map((s) => encodeURIComponent(s)).join("+");
  return (
    "http://localhost?" +
    "redirect_uri=" +
    encodeURIComponent(getDevOAuthCallbackUrl()) +
    "&scope=" +
    scopeParam
  );
}
