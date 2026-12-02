"use client";

import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/auth";
import { EMPTY_NOTE_AUTOMATION, useNoteAutomation } from "@/stores/note-automation";
import { homeSpaceUri } from "@/lib/spaces/home";
import { canWriteSpaces } from "@/lib/spaces/scopes";
import { deviceTimeZone } from "@/lib/spaces/note-actions";
import { classifyPebbleNote } from "@/lib/spaces/note-intent";
import { formatSpaceRecordUri } from "@/lib/spaces/uri";
import {
  ensureNoteAutomation, findNoteOutput, processPebbleNote, NoteProcessingCancelled,
  readNoteAutomation, readNoteReceipts,
} from "@/lib/spaces/note-processing";
import { useNotes } from "./use-notes";
import { useSpaceAccess, useSpaceContents } from "./use-spaces";
import { XrpcError } from "@/lib/spaces/errors";

/** Mounted once on the desktop, independent of Notes/Tasks/Calendar windows. */
export function usePassiveNoteProcessing() {
  const notes = useNotes();
  const did = notes.session?.did;
  const home = did ? homeSpaceUri(did) : null;
  const access = useSpaceAccess(home);
  const contents = useSpaceContents(home, access.data);
  const queryClient = useQueryClient();
  const state = useNoteAutomation((s) => did ? s.accounts[did] ?? EMPTY_NOTE_AUTOMATION : EMPTY_NOTE_AUTOMATION);
  const running = useRef(new Set<string>());
  const failed = useRef(new Map<string, { retry: number; snapshot: string }>());
  const observedHome = useRef(new Map<string, number>());
  const latest = useRef({ notes, access, contents });
  latest.current = { notes, access, contents };

  // Refresh on focus, which also picks up a Pebble space created while the
  // desktop was closed. There is no timer or polling in the background.
  useEffect(() => {
    if (!did) return;
    const wake = () => {
      if (document.visibilityState === "visible") {
        void latest.current.notes.refresh();
        useNoteAutomation.getState().retry(did);
      }
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [did]);

  useEffect(() => {
    if (!did) return;
    const ownRecords = contents.data?.records.filter((record) => record.author === did) ?? [];
    if (!contents.isPlaceholderData && !contents.isFetching && !contents.error &&
        !contents.data?.failures.some((entry) => entry.did === did)) {
      const config = readNoteAutomation(ownRecords, did);
      const current = useNoteAutomation.getState().accounts[did];
      const freshHome = observedHome.current.get(did) !== contents.dataUpdatedAt;
      observedHome.current.set(did, contents.dataUpdatedAt);
      // Trust a fresh PDS read, since device clocks can't order settings edits.
      if (config && freshHome && !current?.saving) {
        if (JSON.stringify(current?.config) !== JSON.stringify(config)) {
          useNoteAutomation.getState().patch(did, { config });
        }
      }
      for (const receipt of readNoteReceipts(ownRecords, did).values()) {
        if (!current?.receipts[receipt.source]) useNoteAutomation.getState().received(did, receipt);
      }
    }
    const writable = notes.session?.mode !== "read-only" &&
      canWriteSpaces(notes.session?.grantedScopes ?? []);
    const homeReady = access.data?.state === "absent" ||
      (access.data?.state === "ready" && !!contents.data && !contents.isPlaceholderData &&
        !contents.data.failures.some((entry) => entry.did === did));
    if (!writable || !homeReady || access.isFetching || contents.isFetching || contents.error ||
        notes.isLoading || notes.isFetching || running.current.has(did) || state.saving || state.config?.enabled === false) return;
    const candidates = notes.notes.filter((note) => note.source === "pebble" &&
      notes.loadedSources.includes(note.spaceUri) &&
      !notes.sourceErrors.some((failure) => failure.spaceUri === note.spaceUri));
    if (!candidates.length) return;
    const snapshot = JSON.stringify([
      state.config?.enabled, state.config?.timeZone,
      candidates.map((note) => [note.id, note.cid ?? JSON.stringify(note.value)]),
    ]);
    const lastFailure = failed.current.get(did);
    // After a failure, wait for a retry, focus or new source data, so
    // re-renders don't turn into a retry loop.
    if (lastFailure?.retry === state.retry && lastFailure.snapshot === snapshot) return;
    const guard = () => {
      const auth = useAuthStore.getState();
      const active = auth.sessions.find((s) => s.did === auth.activeSessionDid);
      const current = useNoteAutomation.getState().accounts[did];
      return active?.did === did && active.mode !== "read-only" && canWriteSpaces(active.grantedScopes) &&
        !current?.saving && current?.config?.enabled !== false;
    };
    const sourceOf = (note: typeof candidates[number]) =>
      formatSpaceRecordUri(note.spaceUri, note.author, note.collection, note.rkey);
    const unprocessed = candidates.filter((note) => !useNoteAutomation.getState().accounts[did]?.receipts[sourceOf(note)]);
    if (!unprocessed.length) return;
    running.current.add(did);
    useNoteAutomation.getState().patch(did, { running: true, error: null });
    void (async () => {
      let wrote = false;
      try {
        if (!guard()) return;
        // Read the PDS config before each batch, so another device's pause or
        // time zone wins over a stale local copy.
        const beforeConfig = useNoteAutomation.getState().accounts[did]?.config;
        const config = await ensureNoteAutomation(did, deviceTimeZone(), guard);
        const afterRead = useNoteAutomation.getState().accounts[did];
        if (afterRead?.saving || afterRead?.config !== beforeConfig) return;
        useNoteAutomation.getState().patch(did, { config });
        if (!config.enabled || !guard()) return;
        for (const note of unprocessed) {
          if (!guard()) break;
          const live = latest.current.notes;
          if (live.session?.did !== did || live.isFetching) break;
          const currentNote = live.notes.find((candidate) => candidate.id === note.id);
          if (!currentNote || currentNote.cid !== note.cid ||
              !live.loadedSources.includes(note.spaceUri) ||
              live.sourceErrors.some((failure) => failure.spaceUri === note.spaceUri)) continue;
          const source = sourceOf(note);
          if (useNoteAutomation.getState().accounts[did]?.receipts[source]) continue;
          const records = latest.current.contents.data?.records ?? [];
          const receipt = await processPebbleNote(did, note,
            classifyPebbleNote(note, config.timeZone), config.timeZone, guard,
            findNoteOutput(records, did, source));
          useNoteAutomation.getState().received(did, receipt);
          wrote = true;
        }
        failed.current.delete(did);
      } catch (cause) {
        if (guard()) {
          failed.current.set(did, { retry: state.retry, snapshot });
          useNoteAutomation.getState().patch(did, {
            error: cause instanceof Error ? cause.message : "Couldn't process Pebble notes.",
          });
          if (cause instanceof NoteProcessingCancelled ||
              (cause instanceof XrpcError && ["SourceChanged", "RecordNotFound"].includes(cause.error))) {
            void latest.current.notes.refresh();
          }
        }
      } finally {
        running.current.delete(did);
        useNoteAutomation.getState().patch(did, { running: false });
        if (wrote) {
          void queryClient.invalidateQueries({ predicate: (q) =>
            (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
            (q.queryKey[0] === "space-access" && q.queryKey[1] === did && q.queryKey[2] === home) ||
            (q.queryKey[0] === "my-spaces" && q.queryKey[1] === did),
          });
        }
      }
    })();
  }, [did, notes, access, contents, state, home, queryClient]);

  return notes.sources;
}
