"use client";

import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession, useAuthStore } from "@/stores/auth";
import { useWindows } from "@/stores/windows";
import { EMPTY_NOTE_AUTOMATION, useNoteAutomation } from "@/stores/note-automation";
import { formatSpaceRecordUri } from "@/lib/spaces/uri";
import { addTask, type Priority } from "@/lib/spaces/tasks";
import { addEvent } from "@/lib/spaces/calendar";
import { NOTE_COLLECTION, homeSpaceUri } from "@/lib/spaces/home";
import { canWriteSpaces } from "@/lib/spaces/scopes";
import { PEBBLE_NOTE_COLLECTION, type NoteRecord } from "@/lib/spaces/notes";
import {
  eventInputFromNote,
  noteActionProblem,
  noteSourceTarget,
  suggestNoteAction,
  taskInputFromNote,
  type NoteActionDraft,
  type NoteActionKind,
} from "@/lib/spaces/note-actions";
import { ErrorLine, failure, type Failure } from "./error-line";
import { LineField } from "./line-field";

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Source links use the full address, including the original writer and space. */
export function NoteSourceLink({ source }: { source?: string }) {
  const session = useActiveSession();
  const openNotes = useWindows((s) => s.openNotes);
  const openRecord = useWindows((s) => s.openRecord);
  const target = noteSourceTarget(source);
  if (!target) return null;
  return (
    <button
      type="button"
      className="os-link cursor-pointer font-mono text-[10.5px]"
      onClick={() => {
        const inNotes = !!session && target.author === session.did && (
          target.collection === PEBBLE_NOTE_COLLECTION ||
          (target.collection === NOTE_COLLECTION && target.spaceUri === homeSpaceUri(session.did))
        );
        if (inNotes) openNotes(target);
        else openRecord(target.spaceUri, target.author, target.collection, target.rkey);
      }}
    >
      Open original note
    </button>
  );
}

export function NoteActions({
  note, text, title, onBeforeCreate,
}: {
  note: NoteRecord;
  text: string;
  title?: string;
  onBeforeCreate?: () => Promise<void> | void;
}) {
  const session = useActiveSession();
  const canWrite = !!session && session.mode !== "read-only" && canWriteSpaces(session.grantedScopes);
  const automation = useNoteAutomation((s) => s.accounts[note.author] ?? EMPTY_NOTE_AUTOMATION);
  const source = formatSpaceRecordUri(note.spaceUri, note.author, note.collection, note.rkey);
  const receipt = automation.receipts[source];
  const sorting = note.source === "pebble" && automation.running && !receipt;
  const queryClient = useQueryClient();
  const openTasks = useWindows((s) => s.openTasks);
  const openCalendar = useWindows((s) => s.openCalendar);
  const [draft, setDraft] = useState<NoteActionDraft | null>(null);
  const [reviewDid, setReviewDid] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState<Failure | null>(null);
  const [created, setCreated] = useState<{ kind: NoteActionKind; rkey: string } | null>(null);

  const review = (kind: NoteActionKind) => {
    if (busy.current || !canWrite) return;
    setError(null);
    setCreated(null);
    try {
      setDraft(suggestNoteAction(kind, note, text, title));
      setReviewDid(session?.did ?? null);
    } catch (cause) {
      setError({ text: errText(cause) });
    }
  };

  const submit = async () => {
    if (!draft || busy.current) return;
    const problem = noteActionProblem(draft);
    if (problem) { setError({ text: problem }); return; }
    if (!session || !canWrite || session.did !== reviewDid) {
      setError({ text: "The account changed. Start again." });
      return;
    }
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      await onBeforeCreate?.();
      const auth = useAuthStore.getState();
      const active = auth.sessions.find((candidate) => candidate.did === auth.activeSessionDid);
      if (!active || active.did !== session.did || active.mode === "read-only" || !canWriteSpaces(active.grantedScopes)) {
        setError({ text: "The account changed. Start again." });
        return;
      }
      const rkey = draft.kind === "task"
        ? (await addTask(session.did, taskInputFromNote(draft))).rkey
        : (await addEvent(session.did, eventInputFromNote(draft))).rkey;
      const home = homeSpaceUri(session.did);
      // Also refresh access, in case this was the first home-space write.
      void queryClient.invalidateQueries({
        predicate: (query) =>
          (query.queryKey[0] === "space-contents" && query.queryKey[1] === home) ||
          (query.queryKey[0] === "space-access" && query.queryKey[2] === home) ||
          query.queryKey[0] === "my-spaces",
      });
      setCreated({ kind: draft.kind, rkey });
      setDraft(null);
    } catch (cause) {
      setError(failure(`Couldn't save the ${draft.kind}.`, cause));
    } finally {
      busy.current = false;
      setPending(false);
    }
  };

  const update = (patch: Partial<NoteActionDraft>) => {
    if (draft && !pending) { setDraft({ ...draft, ...patch }); setError(null); }
  };
  const problem = draft ? noteActionProblem(draft) : null;
  const field = "os-line-input w-full min-w-0 text-[12px]";
  const label = "flex min-w-0 flex-col gap-1 font-mono text-[10.5px] text-mut";

  return (
    <div className="flex min-h-0 flex-col border-t border-line px-4 py-2.5">
      <div className="flex shrink-0 flex-wrap items-center gap-2 font-mono text-[10.5px]">
        <button type="button" className="os-btn !py-1" disabled={!canWrite || !text.trim() || pending || sorting} onClick={() => review("task")}>{receipt?.kind === "task" ? "Create another task" : "Create task"}</button>
        <button type="button" className="os-btn !py-1" disabled={!canWrite || !text.trim() || pending || sorting} onClick={() => review("event")}>{receipt?.kind === "event" ? "Create another event" : "Create event"}</button>
        {created && (
          <span role="status" className="text-mut">
            {created.kind === "task" ? "Task saved. " : "Event saved. "}
            <button type="button" className="os-link cursor-pointer" onClick={() => created.kind === "task" ? openTasks(created.rkey) : openCalendar(created.rkey)}>
              Open {created.kind}
            </button>
          </span>
        )}
      </div>
      {draft && (
        <form
          aria-label={`Review ${draft.kind}`}
          className="mt-3 min-h-0 max-h-[380px] space-y-3 overflow-y-auto border-t border-line pt-3"
          onSubmit={(event) => { event.preventDefault(); void submit(); }}
        >
          <div>
            <p className="text-[12px] font-medium">Review {draft.kind}</p>
            <p className="mt-1 font-mono text-[10px] leading-relaxed text-mut">
              {draft.capturedAt
                ? `Captured ${draft.capturedAt.toLocaleString()} (${draft.captureZone}).`
                : "No capture date."}
            </p>
          </div>
          <fieldset disabled={pending || !canWrite} className="space-y-3">
            <label className={label}>
              {draft.kind === "task" ? "Task text" : "Event title"}
              <LineField autoFocus className={field} value={draft.text} onValue={(text) => update({ text })} />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className={label}>
                {draft.kind === "task" ? "Due date (optional)" : "Event date"}
                <input type="date" className={field} value={draft.day} onChange={(event) => update({ day: event.target.value })} />
              </label>
              {draft.kind === "task" ? (
                <label className={label}>
                  Priority
                  <select className={field} value={draft.priority} onChange={(event) => update({ priority: Number(event.target.value) as Priority })}>
                    <option value="4">4 (normal)</option><option value="3">3</option><option value="2">2</option><option value="1">1 (urgent)</option>
                  </select>
                </label>
              ) : (
                <label className={label}>
                  Last day (optional)
                  <input type="date" className={field} disabled={!!draft.repeat} value={draft.endDay} onChange={(event) => update({ endDay: event.target.value })} />
                </label>
              )}
            </div>
            {draft.kind === "task" ? (
              <label className={label}>
                Project (optional)
                <LineField className={field} value={draft.project} placeholder="Inbox" onValue={(project) => update({ project })} />
              </label>
            ) : (
              <>
                <div className="flex flex-wrap gap-4 font-mono text-[10.5px]">
                  <label className="flex items-center gap-1.5"><input type="checkbox" checked={draft.allDay} onChange={(event) => update({ allDay: event.target.checked })} />All day</label>
                  <label className="flex items-center gap-1.5"><input type="checkbox" checked={draft.repeat === "yearly"} onChange={(event) => update({ repeat: event.target.checked ? "yearly" : undefined })} />Repeat yearly</label>
                </div>
                {!draft.allDay && (
                  <div className="grid grid-cols-2 gap-3">
                    <label className={label}>Start time<input type="time" className={field} value={draft.start} onChange={(event) => update({ start: event.target.value })} /></label>
                    <label className={label}>End time (optional)<input type="time" className={field} value={draft.end} onChange={(event) => update({ end: event.target.value })} /></label>
                  </div>
                )}
                <label className={label}>Time zone<LineField className={field} value={draft.tz} placeholder="America/New_York" spellCheck={false} onValue={(tz) => update({ tz })} /></label>
              </>
            )}
            <details className="font-mono text-[10.5px] text-mut">
              <summary className="cursor-pointer">Original transcript</summary>
              <p className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{draft.transcript}</p>
            </details>
            {error ? <ErrorLine text={error.text} detail={error.detail} /> : problem && <p className="font-mono text-[10.5px] text-red">{problem}</p>}
            <div className="flex gap-2 font-mono text-[10.5px]">
              <button type="submit" className="os-btn">{pending ? "Saving…" : `Save ${draft.kind}`}</button>
              <button type="button" className="os-btn-quiet" onClick={() => { setDraft(null); setError(null); }}>Cancel</button>
            </div>
          </fieldset>
        </form>
      )}
      {error && !draft && <ErrorLine className="mt-2" text={error.text} detail={error.detail} />}
    </div>
  );
}
