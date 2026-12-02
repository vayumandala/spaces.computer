"use client";

/**
 * Debounced typeahead against the spaces directory (spaces.didectory.com),
 * which indexes accounts on spaces-capable hosts. Used by every person
 * search field.
 */

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { searchSpaceAccounts, type SpaceAccount } from "@/lib/spaces/directory";

export function useDirectoryTypeahead(input: string, enabled = true) {
  const [q, setQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQ(input.trim().replace(/^@/, "")), 250);
    return () => clearTimeout(t);
  }, [input]);
  const query = useQuery<SpaceAccount[]>({
    queryKey: ["space-directory", q],
    enabled: enabled && q.length >= 2,
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) => searchSpaceAccounts(q, { signal }),
  });
  // Hide results when the field is cleared (after a pick) or too short, so
  // stale results don't flash under it while the debounce catches up.
  const live = typed(input);
  const shown = enabled && live.length >= 2 ? query : { ...query, data: undefined };
  // `current` is false until the debounced query matches the field.
  return { ...shown, current: shown.data !== undefined && q === live };
}

function typed(input: string): string {
  return input.trim().replace(/^@/, "");
}

/**
 * The suggestion that forward Tab completes to. Returns the first
 * suggestion only if the results match the current text and its handle
 * starts with that text, so Tab can't fill in a different person.
 */
export function tabCompletion<T extends { handle: string }>(
  input: string,
  current: boolean,
  list: readonly T[] | undefined,
): T | null {
  const first = list?.[0];
  if (!current || !first) return null;
  const text = typed(input).toLowerCase();
  const handle = first.handle.toLowerCase();
  return text.length > 0 && handle !== text && handle.startsWith(text) ? first : null;
}
