/**
 * Stores the path to return to after login. To prevent open redirects it
 * only accepts same-origin paths with no leading //, backslashes or control
 * characters, and a length limit.
 */

import { OAUTH_RETURN_TO_KEY } from "./constants";

export { OAUTH_RETURN_TO_KEY };

// Long enough for a compose link with an inline record (#record=...).
const MAX_RETURN_PATH_LENGTH = 8192;

export function sanitizeReturnPath(path: string | undefined | null): string | null {
  if (!path) return null;
  if (path.length > MAX_RETURN_PATH_LENGTH) return null;
  if (!path.startsWith("/")) return null;
  if (path.startsWith("//")) return null;
  if (path.includes("\\")) return null;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null; // control characters
  }
  return path;
}

export function storeReturnPath(path: string | undefined): void {
  const sanitized = sanitizeReturnPath(path);
  if (sanitized) {
    sessionStorage.setItem(OAUTH_RETURN_TO_KEY, sanitized);
  } else {
    sessionStorage.removeItem(OAUTH_RETURN_TO_KEY);
  }
}

export function consumeReturnPath(): string | null {
  const stored = sessionStorage.getItem(OAUTH_RETURN_TO_KEY);
  sessionStorage.removeItem(OAUTH_RETURN_TO_KEY);
  return sanitizeReturnPath(stored);
}

/**
 * Path to return to after sign-in: the current address with what follows
 * its #, so a link to a space or a compose link opened while signed out
 * still works after sign-in. Returns "/" on the callback page.
 */
export function currentReturnPath(): string {
  const { pathname, search, hash } = window.location;
  if (pathname.startsWith("/auth/")) return "/";
  return sanitizeReturnPath(pathname + search + hash) ?? "/";
}
