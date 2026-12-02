"use client";

import { useCallback, useRef } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { homeSpaceUri } from "@/lib/spaces/home";
import { discoverNoteSpaces, noteFromRecord, valueOfNote, type NoteRecord, type NoteTarget } from "@/lib/spaces/notes";
import {
  spaceAccessQueryOptions,
  spaceContentsQueryOptions,
  useMySpaces,
  type SpaceAccessState,
} from "./use-spaces";

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Notes share the desktop's access/content caches and live invalidation keys. */
export function useNotes(target?: NoteTarget) {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const mySpaces = useMySpaces();
  const did = session?.did;
  const sources = did && session.spacesCapable !== false
    ? discoverNoteSpaces(did, mySpaces.data ?? [], target)
    : [];
  const sourceKey = JSON.stringify(sources);
  const accessQueries = useQueries({
    queries: sources.map((space) => spaceAccessQueryOptions(did, space)),
  });
  const ownAccess = accessQueries.map(({ data }): SpaceAccessState | undefined =>
    data?.state === "ready" ? { ...data, repos: data.repos.filter((repo) => repo.did === did) } : data,
  );
  const contentQueries = useQueries({
    queries: sources.map((space, index) => spaceContentsQueryOptions(space, ownAccess[index])),
  });

  // A new revision starts a new content query. Keep the last complete result
  // while it loads, and report failed sources separately.
  const previous = useRef<{ did: string | undefined; sources: Map<string, NoteRecord[]> }>({
    did, sources: new Map(),
  });
  if (previous.current.did !== did) previous.current = { did, sources: new Map() };
  for (const space of previous.current.sources.keys()) {
    if (!sources.includes(space)) previous.current.sources.delete(space);
  }
  const sourceErrors: { spaceUri: string; message: string }[] = [];
  const loadedSources: string[] = [];
  sources.forEach((space, index) => {
    const access = accessQueries[index];
    const contents = contentQueries[index];
    const state = access.data;
    if (state?.state === "absent" && space === homeSpaceUri(did!)) {
      previous.current.sources.set(space, []);
      if (!access.isFetching) loadedSources.push(space);
      return;
    }
    if (access.error || (state && "error" in state)) {
      sourceErrors.push({ spaceUri: space, message: messageOf(access.error ?? (state && "error" in state ? state.error : null)) });
      return;
    }
    const failure = contents.data?.failures.find((entry) => entry.did === did);
    if (contents.error || failure) {
      sourceErrors.push({ spaceUri: space, message: failure?.message ?? messageOf(contents.error) });
      return;
    }
    if (state?.state !== "ready" || !contents.data || contents.isPlaceholderData) return;
    const records = contents.data.records
      .map((record) => noteFromRecord(did!, space, record))
      .filter((record): record is NoteRecord => record !== null);
    previous.current.sources.set(space, records);
    if (!access.isFetching && !contents.isFetching) loadedSources.push(space);
  });

  const notes = sources.flatMap((space) => previous.current.sources.get(space) ?? []);
  notes.sort((a, b) => {
    const aValue = valueOfNote(a);
    const bValue = valueOfNote(b);
    const aDate = Date.parse(aValue.updatedAt ?? aValue.createdAt ?? "");
    const bDate = Date.parse(bValue.updatedAt ?? bValue.createdAt ?? "");
    return (Number.isFinite(bDate) ? bDate : 0) - (Number.isFinite(aDate) ? aDate : 0) ||
      b.rkey.localeCompare(a.rkey) || a.id.localeCompare(b.id);
  });
  const isFetching = mySpaces.isFetching || accessQueries.some((query) => query.isFetching) ||
    contentQueries.some((query) => query.isFetching);
  const isLoading = !!did && (mySpaces.isLoading || sources.some((space, index) =>
    !previous.current.sources.has(space) &&
      (accessQueries[index].isPending ||
        (ownAccess[index]?.state === "ready" && contentQueries[index].isPending)),
  ));
  const refresh = useCallback(async () => {
    const watched = new Set<string>(JSON.parse(sourceKey));
    await queryClient.invalidateQueries({
      predicate: (query) =>
        (query.queryKey[0] === "my-spaces" && query.queryKey[1] === did) ||
        (query.queryKey[0] === "space-access" && query.queryKey[1] === did && watched.has(String(query.queryKey[2]))) ||
        (query.queryKey[0] === "space-contents" && watched.has(String(query.queryKey[1]))),
    });
  }, [queryClient, did, sourceKey]);

  return {
    session, notes, sources, sourceErrors, loadedSources, isLoading, isFetching, refresh,
    error: mySpaces.error ? messageOf(mySpaces.error) : null,
  };
}
