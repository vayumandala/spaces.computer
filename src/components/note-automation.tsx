"use client";

import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession, useAuthStore } from "@/stores/auth";
import { EMPTY_NOTE_AUTOMATION, useNoteAutomation } from "@/stores/note-automation";
import { useWindows } from "@/stores/windows";
import { homeSpaceUri } from "@/lib/spaces/home";
import { isTimeZone } from "@/lib/spaces/note-actions";
import { saveNoteAutomation, type NoteAutomation } from "@/lib/spaces/note-processing";
import type { NoteRecord } from "@/lib/spaces/notes";
import { canWriteSpaces } from "@/lib/spaces/scopes";
import { formatSpaceRecordUri } from "@/lib/spaces/uri";
import { ErrorLine, failure, type Failure } from "./error-line";
import { LineField } from "./line-field";

/** Receipt text. A reason that only repeats it is not shown. */
const KEPT = "Kept as a note.";

type SettingsChange = Partial<Pick<NoteAutomation, "enabled" | "timeZone">>;

export function NoteAutomationBar() {
  const session = useActiveSession();
  const did = session?.did;
  const state = useNoteAutomation((store) => did ? store.accounts[did] ?? EMPTY_NOTE_AUTOMATION : EMPTY_NOTE_AUTOMATION);
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [zone, setZone] = useState("");
  /** A settings change that failed to save, with its error. Retry resends it. */
  const [failedSave, setFailedSave] = useState<{ change: SettingsChange; line: Failure } | null>(null);
  const busy = useRef(false);
  const zoneId = useId();
  const settingsId = useId();
  const config = state.config;
  const writable = !!session && session.mode !== "read-only" && canWriteSpaces(session.grantedScopes);
  useEffect(() => { setZone(config?.timeZone ?? ""); }, [did, config?.timeZone]);
  // Clear the failed save with its error. Later errors come from sorting.
  useEffect(() => { if (!state.error) setFailedSave(null); }, [state.error]);

  const save = async (change: SettingsChange) => {
    if (!did || !config || !writable || busy.current || state.saving) return;
    const next = { ...config, ...change };
    if (!isTimeZone(next.timeZone)) return;
    const prior = config;
    const store = useNoteAutomation.getState();
    const home = homeSpaceUri(did);
    const homeQuery = (query: { queryKey: readonly unknown[] }) =>
      (query.queryKey[0] === "space-contents" && query.queryKey[1] === home) ||
      (query.queryKey[0] === "space-access" && query.queryKey[1] === did && query.queryKey[2] === home);
    const guard = () => {
      const auth = useAuthStore.getState();
      const active = auth.sessions.find((candidate) => candidate.did === auth.activeSessionDid);
      return active?.did === did && active.mode !== "read-only" && canWriteSpaces(active.grantedScopes);
    };
    busy.current = true;
    setFailedSave(null);
    // Stop the processor before any network calls.
    store.patch(did, { saving: true, config: next, error: null });
    let persisted = false;
    try {
      await queryClient.cancelQueries({ predicate: homeQuery });
      const saved = await saveNoteAutomation(did, next, guard);
      persisted = true;
      store.patch(did, { config: saved, error: null });
      store.retry(did);
      // Keep the processing gate closed until the home cache catches up.
      await queryClient.invalidateQueries({ predicate: (query) =>
        homeQuery(query) || (query.queryKey[0] === "my-spaces" && query.queryKey[1] === did),
      });
    } catch (cause) {
      // Render the error and its source together. Otherwise the store patch
      // renders first and the error briefly looks like a sorting error.
      flushSync(() => {
        if (!persisted) {
          store.patch(did, { config: prior });
          setFailedSave({ change, line: failure("Couldn't save the settings.", cause) });
        }
        store.patch(did, { error: cause instanceof Error ? cause.message : "Could not save settings." });
      });
    } finally {
      busy.current = false;
      store.patch(did, { saving: false });
    }
  };

  if (!session) return null;
  const status = state.saving ? "Saving…" : !writable ? "Read only" : state.error ? "Needs attention" :
    !config ? (state.running ? "Starting…" : "Loading…") : !config.enabled ? "Paused" : state.running ? "Processing…" : "On";
  const zoneChanged = !!config && zone.trim() !== config.timeZone;
  const validZone = isTimeZone(zone.trim());

  return <div className="shrink-0 border-b border-line bg-panel px-3 py-2 text-[11px]">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
      <span className="font-medium text-ink">Automatic sorting</span>
      <span role="status" className={`font-mono text-[10px] ${state.error ? "text-amber" : "text-faint"}`}>{status}</span>
      <div className="flex-1" />
      {config && <button type="button" className="os-btn-quiet !py-0.5" disabled={!writable || state.saving} onClick={() => void save({ enabled: !config.enabled })}>
        {config.enabled ? "Pause" : "Resume"}
      </button>}
      <button type="button" className="os-btn-quiet !py-0.5" aria-expanded={expanded} aria-controls={settingsId} onClick={() => setExpanded((value) => !value)}>
        {expanded ? "Hide settings" : "Settings"}
      </button>
    </div>
    {state.error && <ErrorLine
      className="mt-1.5"
      {...(failedSave?.line ?? { text: "Couldn't sort your notes.", detail: state.error })}
      onRetry={writable && !state.saving ? () => {
        if (failedSave) void save(failedSave.change);
        else useNoteAutomation.getState().retry(session.did);
      } : undefined}
    />}
    {expanded && <div id={settingsId} className="mt-2 space-y-2 border-t border-line pt-2 text-[10.5px] leading-relaxed text-mut">
      {config ? <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); if (zoneChanged && validZone) void save({ timeZone: zone.trim() }); }}>
        <label htmlFor={zoneId} className="flex min-w-0 flex-1 flex-col gap-1">
          Time zone
          <LineField id={zoneId} value={zone} onValue={setZone} disabled={!writable || state.saving} spellCheck={false} autoComplete="off" placeholder="America/New_York" className="os-line-input w-full text-[11px]" />
        </label>
        <button type="submit" className="os-btn !py-1" disabled={!writable || state.saving || !zoneChanged || !validZone}>Save zone</button>
        {zoneChanged && !validZone && <p className="w-full text-amber">Enter a time zone like America/New_York.</p>}
      </form> : !writable && <p className="text-faint">Sign in with write access to change this.</p>}
    </div>}
  </div>;
}

export function NoteProcessingStatus({ note }: { note: NoteRecord }) {
  const source = formatSpaceRecordUri(note.spaceUri, note.author, note.collection, note.rkey);
  const receipt = useNoteAutomation((store) => store.accounts[note.author]?.receipts[source]);
  const openTasks = useWindows((store) => store.openTasks);
  const openCalendar = useWindows((store) => store.openCalendar);
  if (note.source !== "pebble" || !receipt) return null;
  return <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-4 py-2 text-[10.5px] text-mut">
    {receipt.kind === "note" ? <span className="min-w-0 [overflow-wrap:anywhere]">{KEPT}{receipt.reason && receipt.reason.trim() !== KEPT ? ` ${receipt.reason}` : ""}</span> : <>
      <span>Processed as {receipt.kind === "task" ? "a task" : "a calendar event"}.</span>
      {receipt.target && <button type="button" className="os-link" onClick={() => receipt.kind === "task" ? openTasks(receipt.target!.rkey) : openCalendar(receipt.target!.rkey)}>
        Open {receipt.kind === "task" ? "Tasks" : "Calendar"}
      </button>}
    </>}
  </div>;
}
