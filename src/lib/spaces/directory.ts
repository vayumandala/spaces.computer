/**
 * Client for the spaces directory, a typeahead index of accounts on
 * spaces-capable PDSes. Space owners use it to find members by handle.
 */

import { SPACES_DIRECTORY_URL } from "@/lib/site";
import { plainLabel } from "@/lib/plain-text";

const DEFAULT_TIMEOUT = 5000;
const DEFAULT_LIMIT = 8;

export interface SpaceAccount {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
}

/** Typeahead accounts across spaces-capable PDSes. */
export async function searchSpaceAccounts(
  query: string,
  opts?: { limit?: number; timeout?: number; signal?: AbortSignal },
): Promise<SpaceAccount[]> {
  const trimmed = query.trim();
  if (!trimmed || !SPACES_DIRECTORY_URL) return [];

  const url = `${SPACES_DIRECTORY_URL}/typeahead?${new URLSearchParams({ q: trimmed })}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), opts?.timeout ?? DEFAULT_TIMEOUT);
  let onAbort: (() => void) | undefined;
  if (opts?.signal) {
    if (opts.signal.aborted) controller.abort();
    else {
      onAbort = () => controller.abort();
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Spaces directory error: ${res.status} ${res.statusText}`);
    }
    const data: unknown = await res.json();
    const results =
      data && typeof data === "object" && "results" in data
        ? (data as { results?: unknown }).results
        : null;
    if (!Array.isArray(results)) return [];

    // Drop malformed rows and duplicate accounts before applying the limit,
    // so they don't take suggestion slots. Duplicates would also cause
    // repeated React keys.
    const seen = new Set<string>();
    return results
      .filter(
        (row): row is SpaceAccount =>
          !!row &&
          typeof row === "object" &&
          typeof (row as { did?: unknown }).did === "string" &&
          typeof (row as { handle?: unknown }).handle === "string",
      )
      .filter((row) => !seen.has(row.did) && !!seen.add(row.did))
      .slice(0, opts?.limit ?? DEFAULT_LIMIT)
      .map((row) =>
        typeof row.displayName === "string" ? { ...row, displayName: plainLabel(row.displayName) || undefined } : row,
      );
  } finally {
    clearTimeout(timeoutId);
    if (opts?.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
  }
}
