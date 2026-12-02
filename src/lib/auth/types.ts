import type { LoginMode } from "./constants";

/**
 * Session metadata persisted in localStorage. Tokens are stored separately
 * in the OAuth library's IndexedDB store, keyed by DID.
 */
export interface AuthSession {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  /** The user's PDS endpoint, resolved at login. */
  pds?: string;
  mode: LoginMode;
  /** Scopes the PDS actually granted (from getTokenInfo().scope). */
  grantedScopes: string[];
  /**
   * Whether this session's PDS supports spaces, from the probe and granted
   * scopes. null if unknown.
   */
  spacesCapable: boolean | null;
  /** Set when login had to retry without space: scopes (stock PDS). */
  stockFallback?: boolean;
  /**
   * The client_id these tokens were issued to. Refresh MUST use it. In dev
   * the loopback client_id includes the scope list, so changing scopes
   * would otherwise break every existing session.
   */
  clientId?: string;
  createdAt: number;
}
