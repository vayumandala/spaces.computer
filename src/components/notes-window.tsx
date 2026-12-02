"use client";

/** Notes from supported spaces, edited where their original records live. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { canWriteSpaces } from "@/lib/spaces/scopes";
import { createSpaceRecord, deleteSpaceRecord, recordJson } from "@/lib/spaces/client";
import { savedOver, shownCopy, stillAhead, versionLabel, type LocalCopy } from "@/lib/spaces/local-copy";
import { homeSpaceUri, NOTE_COLLECTION, withHomeSpace } from "@/lib/spaces/home";
import { dropSavedDrafts, noteId, saveNoteDraft, valueOfNote, type NoteDraft, type NoteRecord, type NoteTarget } from "@/lib/spaces/notes";
import { useNotes } from "@/lib/hooks/use-notes";
import { NoteAutomationBar, NoteProcessingStatus } from "./note-automation";
import { useHomePrivacy } from "@/lib/hooks/use-home-privacy";
import { recordDate, relativeTime } from "@/lib/spaces/tid";
import { changedElsewhere, Refusal, XrpcError } from "@/lib/spaces/errors";
import { discardCount, stashDraft, stashedEntry, unstashDraft } from "@/lib/held-drafts";
import { registerCloseGuard, useWindows, type OsWin } from "@/stores/windows";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { atprotoAtUrl } from "./registry";
import { ErrorLine, failure, type Failure } from "./error-line";
import { LineField } from "./line-field";
import { BackIcon, CloseIcon, NoteIcon, PlusIcon, SearchIcon } from "./icons";
import { NoteActions } from "./note-actions";

const AUTOSAVE_MS = 1_500;
/** Timeout after which a note write counts as failed. */
const WRITE_TIMEOUT_MS = 10_000;
type SourceFilter = "all" | "spaces" | "pebble";
const sourceName = (source: NoteRecord["source"]) => source === "pebble" ? "Pebble" : "Spaces";
const draftOf = (note: NoteRecord): NoteDraft => {
  const value = valueOfNote(note);
  return { title: value.title ?? "", text: value.text ?? "" };
};
const uriOf = (note: NoteTarget) => `${note.spaceUri}/${note.author}/${note.collection}/${note.rkey}`;
/** A label for the version of a note, for comparing a saved copy with the list (local-copy.ts). */
const labelOf = (note: NoteRecord) => versionLabel(note.cid, () => recordJson(note.value));

export function NotesWindow({ win, front }: { win: OsWin; front: boolean }) {
  const close = useWindows((s) => s.close);
  const ui = useUi();
  const target = useMemo<NoteTarget | undefined>(() =>
    win.spaceUri && win.author && win.collection && win.rkey
      ? { spaceUri: win.spaceUri, author: win.author, collection: win.collection, rkey: win.rkey }
      : undefined,
  [win.spaceUri, win.author, win.collection, win.rkey]);
  const { session, notes: fetched, sources, isLoading, isFetching, error: loadError, sourceErrors, loadedSources, refresh } = useNotes(target);
  const home = session ? homeSpaceUri(session.did) : null;
  const homePrivacy = useHomePrivacy();
  const canWrite = !!session && session.mode !== "read-only" && canWriteSpaces(session.grantedScopes);

  const [selectedSource, setSource] = useState<SourceFilter>("all");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState<NoteDraft | null>(null);
  const [mobileView, setMobileView] = useState<"list" | "note">("list");
  const [added, setAdded] = useState<Record<string, NoteRecord>>({});
  const [overlay, setOverlay] = useState<Record<string, LocalCopy<NoteRecord>>>({});
  const [removed, setRemoved] = useState(new Set<string>());
  const [saving, setSaving] = useState<{ id: string; state: "saving" | "saved" } | null>(null);
  /** The last failure, with the host's message if there is one. */
  const [error, setError] = useState<(Failure & { id?: string }) | null>(null);
  const [adding, setAdding] = useState(false);
  const [closing, setClosing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const selectedRef = useRef(selected);
  useLayoutEffect(() => { selectedRef.current = selected; }, [selected]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSaved = useRef(new Map<string, string>());
  const drafts = useRef(new Map<string, NoteDraft>());
  const draftRecords = useRef(new Map<string, NoteRecord>());
  const openedRecord = useRef<NoteRecord | null>(null);
  /** Per held draft, the note JSON it was typed over. Used as the stash's base. */
  const typedOver = useRef(new Map<string, string>());
  const pendingSaves = useRef(new Map<string, { claim: string; promise: Promise<boolean>; token: symbol }>());
  const writing = useRef(new Map<string, number>());
  const deletingIds = useRef(new Set<string>());
  const removedIds = useRef(new Set<string>());
  const chain = useRef(new Map<string, Promise<unknown>>());
  const queue = useCallback(<T,>(id: string, run: () => Promise<T>): Promise<T> => {
    const next = (chain.current.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
    chain.current.set(id, next);
    return next;
  }, []);
  // Held drafts are also stashed per account (held-drafts.ts), so a window
  // closed without its guard leaves them for the next open.
  const did = session?.did ?? null;
  // With a value, only removes the stash if it still matches, since another tab may have stashed newer typing.
  const unstash = useCallback((id: string, value?: NoteDraft) => { if (did) unstashDraft(did, "notes", id, value); }, [did]);
  // After a discard at close or sign-out, this window writes nothing more,
  // from queued saves or the final flush. The count is read once the
  // account is known.
  const discardsAtOpen = useRef<number | null>(null);
  const discardedRef = useRef<() => boolean>(() => false);
  useLayoutEffect(() => {
    if (did && discardsAtOpen.current === null) discardsAtOpen.current = discardCount(did);
    discardedRef.current = () =>
      !!did && discardsAtOpen.current !== null && discardCount(did) !== discardsAtOpen.current;
  }, [did]);
  const forgetSaved = useCallback(() => {
    for (const id of dropSavedDrafts(drafts.current, lastSaved.current, draftRecords.current)) {
      typedOver.current.delete(id);
      unstash(id, JSON.parse(lastSaved.current.get(id)!) as NoteDraft);
    }
  }, [unstash]);

  // New notes stay usable before the list read catches up. Saved copies
  // are dropped once the read has this window's save or a later one.
  useEffect(() => {
    const have = new Map(fetched.map((note) => [note.id, note] as const));
    setAdded((current) => {
      const stale = Object.keys(current).filter((id) => have.has(id));
      if (!stale.length) return current;
      const next = { ...current };
      for (const id of stale) delete next[id];
      return next;
    });
    setOverlay((current) => stillAhead(current, have, labelOf));
  }, [fetched]);

  const notes = useMemo(() => {
    const seen = new Set(fetched.map((note) => note.id));
    return [...fetched, ...Object.values(added).filter((note) => !seen.has(note.id))]
      .filter((note) => !removed.has(note.id))
      .map((note) => shownCopy(note, overlay[note.id], labelOf))
      .sort((a, b) => (recordDate(b)?.getTime() ?? 0) - (recordDate(a)?.getTime() ?? 0) || a.id.localeCompare(b.id));
  }, [fetched, added, overlay, removed]);
  const hasPebbleNotes = notes.some((note) => note.source === "pebble");
  const source = selectedSource === "pebble" && !hasPebbleNotes ? "all" : selectedSource;
  useEffect(() => {
    if (!hasPebbleNotes && selectedSource === "pebble") setSource("all");
  }, [hasPebbleNotes, selectedSource]);
  const byId = useMemo(() => new Map(notes.map((note) => [note.id, note])), [notes]);
  const byIdRef = useRef(byId);
  const errorsRef = useRef(sourceErrors);
  useLayoutEffect(() => { byIdRef.current = byId; errorsRef.current = sourceErrors; }, [byId, sourceErrors]);
  const live = selected ? byId.get(selected) ?? null : null;
  const lastSeen = useRef<NoteRecord | null>(null);
  useLayoutEffect(() => { if (live) lastSeen.current = live; }, [live]);
  const current = live ?? (selected ? draftRecords.current.get(selected) : null) ?? (lastSeen.current?.id === selected ? lastSeen.current : null);
  const sourceFailed = !!current && sourceErrors.some((err) => err.spaceUri === current.spaceUri);
  const missing = !!current && !live && !isFetching && !sourceFailed &&
    (loadedSources.includes(current.spaceUri) || !sources.includes(current.spaceUri));
  const editable = !!live && canWrite && live.author === session?.did && !sourceFailed && !missing;
  /** The user's own note, regardless of the last read, so a failed or late read doesn't change the title row. */
  const ownNote = !!current && canWrite && current.author === session?.did;

  const save = useCallback(async (note: NoteRecord, value: NoteDraft): Promise<boolean> => {
    if (!session || !canWrite || note.author !== session.did || discardedRef.current()) return false;
    if (removedIds.current.has(note.id) || deletingIds.current.has(note.id)) return false;
    if (errorsRef.current.some((err) => err.spaceUri === note.spaceUri)) return false;
    const claim = JSON.stringify(value);
    const pending = pendingSaves.current.get(note.id);
    if (pending?.claim === claim) return pending.promise;
    if (!pending && lastSaved.current.get(note.id) === claim) return true;
    const token = Symbol();
    writing.current.set(note.id, (writing.current.get(note.id) ?? 0) + 1);
    setSaving({ id: note.id, state: "saving" });
    const operation: Promise<boolean> = (async () => {
      try {
        const written = await queue(note.id, async () => {
          if (removedIds.current.has(note.id) || deletingIds.current.has(note.id) || discardedRef.current() ||
              errorsRef.current.some((err) => err.spaceUri === note.spaceUri)) return false;
          const base = draftRecords.current.get(note.id) ?? note;
          // A restored draft may have been typed before the note changed.
          const over = typedOver.current.get(note.id);
          if (over !== undefined && over !== JSON.stringify(draftOf(base))) {
            throw changedElsewhere("note");
          }
          const f = await getSessionFetch(session.did);
          if (discardedRef.current()) return false;
          if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
          const signal = AbortSignal.timeout(WRITE_TIMEOUT_MS);
          const bounded: typeof f = async (path, init) => {
            // A sign-out can discard drafts while the version check is in flight.
            if (discardedRef.current()) throw new Refusal("Changes discarded.");
            return f(path, { ...init, signal });
          };
          const { saved: updated, over: replaced } = await saveNoteDraft(bounded, base, value);
          if (openedRecord.current?.id === note.id) openedRecord.current = updated;
          byIdRef.current.set(note.id, updated);
          setOverlay((existing) => ({ ...existing, [note.id]: savedOver(updated, base, existing[note.id], labelOf, replaced) }));
          lastSaved.current.set(note.id, claim);
          const typedSince = drafts.current.get(note.id);
          if (JSON.stringify(typedSince) === claim) {
            drafts.current.delete(note.id);
            draftRecords.current.delete(note.id);
            typedOver.current.delete(note.id);
            unstashDraft(session.did, "notes", note.id, value);
          } else if (typedSince) {
            draftRecords.current.set(note.id, updated);
            // Rebase the typing onto the saved record. The next keystroke
            // updates the stash, not this code, since another tab may have
            // stashed newer typing or a discard may have run.
            const over = JSON.stringify(draftOf(updated));
            typedOver.current.set(note.id, over);
            // Update the stash too, if it still holds this window's typing and
            // nothing was discarded.
            const stash = stashedEntry(session.did, "notes", note.id, typedSince, false);
            if (!discardedRef.current() && stash && JSON.stringify(stash.value) === JSON.stringify(typedSince)) {
              stashDraft(session.did, "notes", note.id, typedSince, over);
            }
          }
          return true;
        });
        if (!written) {
          setSaving((state) => state?.id === note.id ? null : state);
          return false;
        }
        setSaving({ id: note.id, state: (writing.current.get(note.id) ?? 0) > 1 ? "saving" : "saved" });
        setError((old) => old?.id === note.id ? null : old);
        void refresh();
        return true;
      } catch (caught) {
        setSaving((state) => state?.id === note.id ? null : state);
        setError({ id: note.id, ...failure("Couldn't save this note.", caught) });
        if (caught instanceof Refusal && (caught.error === "RecordChanged" || caught.error === "RecordDeleted")) {
          // Show the host's version, not this window's copy of an older one,
          // so discarding lands on what is saved.
          setOverlay((existing) => {
            if (!(note.id in existing)) return existing;
            const rest = { ...existing };
            delete rest[note.id];
            return rest;
          });
          void refresh();
        }
        return false;
      } finally {
        const count = (writing.current.get(note.id) ?? 1) - 1;
        if (count > 0) writing.current.set(note.id, count); else writing.current.delete(note.id);
        if (pendingSaves.current.get(note.id)?.token === token) pendingSaves.current.delete(note.id);
      }
    })();
    pendingSaves.current.set(note.id, { claim, promise: operation, token });
    return operation;
  }, [session, canWrite, queue, refresh]);

  const flush = useCallback(async (): Promise<boolean> => {
    if (timer.current) clearTimeout(timer.current);
    if (!current || !draft || discardedRef.current()) return true;
    const claim = JSON.stringify(draft);
    const pending = pendingSaves.current.get(current.id);
    if (pending?.claim === claim) return pending.promise;
    if (!pending && lastSaved.current.get(current.id) === claim) return true;
    if (!editable) return false;
    return save(current, draft);
  }, [current, draft, editable, save]);
  const flushRef = useRef(flush);
  useLayoutEffect(() => { flushRef.current = flush; }, [flush]);
  useEffect(() => {
    const onBlur = () => { void flushRef.current(); };
    window.addEventListener("blur", onBlur);
    return () => { window.removeEventListener("blur", onBlur); void flushRef.current(); };
  }, []);
  useEffect(() => {
    const wake = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => { window.removeEventListener("focus", wake); document.removeEventListener("visibilitychange", wake); };
  }, [refresh]);

  useEffect(() => {
    if (!current || !draft || !editable || error?.id === current.id || lastSaved.current.get(current.id) === JSON.stringify(draft)) return;
    timer.current = setTimeout(() => { void save(current, draft); }, AUTOSAVE_MS);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [current, draft, editable, save, error]);
  useEffect(() => {
    if (saving?.state !== "saved") return;
    const t = setTimeout(() => setSaving((value) => value?.id === saving.id && value.state === "saved" ? null : value), 1_600);
    return () => clearTimeout(t);
  }, [saving]);
  useEffect(() => {
    if (!live || !draft || writing.current.has(live.id) || drafts.current.has(live.id)) return;
    if (JSON.stringify(draft) !== lastSaved.current.get(live.id)) return;
    const fresh = draftOf(live);
    openedRecord.current = live;
    if (fresh.title === draft.title.trim() && fresh.text === draft.text) return;
    lastSaved.current.set(live.id, JSON.stringify(fresh));
    setDraft(fresh);
  }, [live, draft]);

  const openNote = (note: NoteRecord) => {
    if (note.id === selected) { setMobileView("note"); return; }
    void flush();
    let entry = drafts.current.has(note.id) || !did ? undefined : stashedEntry(did, "notes", note.id, draftOf(note), false);
    // A stash equal to the note was saved already, and the page went away
    // before it was cleared. Holding it would refuse the next edit.
    if (did && entry && JSON.stringify(entry.value) === JSON.stringify(draftOf(note))) {
      unstashDraft(did, "notes", note.id, entry.value);
      entry = undefined;
    }
    const stashed = entry?.value;
    if (stashed) {
      if (entry?.base !== undefined) typedOver.current.set(note.id, entry.base);
      lastSaved.current.set(note.id, JSON.stringify(draftOf(note)));
      drafts.current.set(note.id, stashed);
      draftRecords.current.set(note.id, note);
    }
    const opened = drafts.current.get(note.id) ?? draftOf(note);
    openedRecord.current = draftRecords.current.get(note.id) ?? note;
    if (!drafts.current.has(note.id)) lastSaved.current.set(note.id, JSON.stringify(opened));
    setSelected(note.id);
    setDraft(opened);
    setConfirmDelete(false);
    setMobileView("note");
  };
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (!win.rkey) { followed.current = null; return; }
    const id = target ? noteId(target) : home && session ? noteId({ spaceUri: home, author: session.did, collection: NOTE_COLLECTION, rkey: win.rkey }) : null;
    // The pick number distinguishes repeated open-with requests for the same note.
    const key = id ? `${win.pick ?? 0}:${id}` : null;
    if (!id || !key || followed.current === key) return;
    const found = byId.get(id);
    if (!found) return;
    followed.current = key;
    setSource("all");
    setFilter("");
    openNote(found);
    // Select an open-with target once per pick, after its source loads.
  }, [win.rkey, win.pick, target, home, session, byId]);

  const changeDraft = (next: NoteDraft) => {
    if (!current || !editable || closing) return;
    // Typed back to the saved text with no save in flight, so drop the held
    // draft. Otherwise the stash could later overwrite a newer edit.
    if (JSON.stringify(next) === lastSaved.current.get(current.id) && !writing.current.has(current.id)) {
      const was = drafts.current.get(current.id);
      drafts.current.delete(current.id);
      draftRecords.current.delete(current.id);
      typedOver.current.delete(current.id);
      // Only remove this window's copy, since another tab may have stashed newer typing.
      if (did && was) unstashDraft(did, "notes", current.id, was);
    } else {
      drafts.current.set(current.id, next);
      const base = draftRecords.current.get(current.id) ?? (openedRecord.current?.id === current.id ? openedRecord.current : current);
      draftRecords.current.set(current.id, base);
      // The base is the note when typing began, or after its last save. A
      // newer copy read since is not used.
      const over = typedOver.current.get(current.id) ?? JSON.stringify(draftOf(base));
      typedOver.current.set(current.id, over);
      if (did) stashDraft(did, "notes", current.id, next, over);
    }
    setError((old) => old?.id === current.id ? null : old);
    setDraft(next);
  };
  const newNote = async () => {
    if (!session || !canWrite || adding || closing) return;
    void flush();
    const previousSelection = selectedRef.current;
    setAdding(true);
    setError(null);
    try {
      const value = { $type: NOTE_COLLECTION, text: "", format: "text/plain", createdAt: new Date().toISOString() };
      const result = await withHomeSpace(session.did, async ({ fetch: f, space: spaceUri }) => ({
        spaceUri, out: await createSpaceRecord(f, { space: spaceUri, repo: session.did, collection: NOTE_COLLECTION, record: value }),
      }));
      const rkey = result.out.uri?.split("/").pop();
      if (!rkey) throw new Error("Couldn't create a note.");
      const target = { spaceUri: result.spaceUri, author: session.did, collection: NOTE_COLLECTION, rkey };
      const note: NoteRecord = { ...target, id: noteId(target), source: "spaces", value, cid: result.out.cid ?? null, rev: "" };
      byIdRef.current.set(note.id, note);
      setAdded((existing) => ({ ...existing, [note.id]: note }));
      if (selectedRef.current === previousSelection) {
        openedRecord.current = note;
        lastSaved.current.set(note.id, JSON.stringify({ title: "", text: "" }));
        setSelected(note.id);
        setDraft({ title: "", text: "" });
        setSource("all");
        setFilter("");
        setMobileView("note");
      }
      void refresh();
    } catch (caught) { setError(failure("Couldn't create a note.", caught)); }
    finally { setAdding(false); }
  };

  const removeNote = async () => {
    if (!session || !current || !editable || deleting || closing) return;
    const note = current;
    deletingIds.current.add(note.id);
    if (timer.current) clearTimeout(timer.current);
    setDeleting(true);
    try {
      await queue(note.id, async () => {
        const f = await getSessionFetch(session.did);
        if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
        await deleteSpaceRecord(f, { space: note.spaceUri, repo: note.author, collection: note.collection, rkey: note.rkey });
      });
      removedIds.current.add(note.id);
      setRemoved((existing) => new Set(existing).add(note.id));
      drafts.current.delete(note.id);
      draftRecords.current.delete(note.id);
      typedOver.current.delete(note.id);
      unstashDraft(session.did, "notes", note.id);
      if (selectedRef.current === note.id) { setSelected(null); setDraft(null); setMobileView("list"); }
      setConfirmDelete(false);
      void refresh();
    } catch (caught) {
      setError({ id: note.id, ...failure("Couldn't delete this note.", caught) });
      void refresh();
    } finally { deletingIds.current.delete(note.id); setDeleting(false); }
  };

  /** Saves the open note and all held drafts. Returns false and shows the error if any fail. */
  const saveAll = async (signal?: AbortSignal): Promise<boolean> => {
    let failed: string | null = null;
    if (!(await flush())) failed = selected;
    // Include drafts from other notes so a failed save isn't lost on close.
    for (const [id, value] of [...drafts.current]) {
      if (signal?.aborted) return false;
      const note = byIdRef.current.get(id) ?? draftRecords.current.get(id);
      if (!note || !(await save(note, value))) failed ??= id;
    }
    if (!failed) forgetSaved();
    if (failed) {
      const note = byIdRef.current.get(failed) ?? draftRecords.current.get(failed);
      if (note) openNote(note);
      setError({ id: failed, text: "Couldn't save your changes." });
      return false;
    }
    return true;
  };
  const saveAllRef = useRef(saveAll);
  const forgetSavedRef = useRef(forgetSaved);
  useLayoutEffect(() => { saveAllRef.current = saveAll; forgetSavedRef.current = forgetSaved; });
  // Dock close, Close all and sign-out save drafts through this guard.
  // Editing is locked while saving, and any draft still unsaved at the end
  // fails the guard.
  useEffect(() => registerCloseGuard(win.id, async (signal) => {
    setClosing(true);
    // On abort, keep the drafts but release the lock.
    const release = () => setClosing(false);
    signal.addEventListener("abort", release, { once: true });
    let held = false;
    try {
      if (!(await saveAllRef.current(signal))) return false;
      forgetSavedRef.current();
      if (drafts.current.size !== 0) return false;
      // Saved. Stay locked until the whole batch finishes so nothing typed
      // meanwhile is lost when the window closes.
      held = true;
      return release;
    } finally {
      signal.removeEventListener("abort", release);
      if (!held) release();
    }
  }), [win.id]);
  const closeWindow = async () => {
    if (closing || adding || deleting) return;
    setClosing(true);
    try {
      if (await saveAll()) close(win.id);
    } finally { setClosing(false); }
  };
  const discardDraft = () => {
    if (!current || writing.current.has(current.id)) return;
    const original = draftOf(current);
    openedRecord.current = current;
    drafts.current.delete(current.id);
    draftRecords.current.delete(current.id);
    typedOver.current.delete(current.id);
    unstash(current.id);
    lastSaved.current.set(current.id, JSON.stringify(original));
    setDraft(original);
    setError(null);
    void refresh();
  };

  const shown = notes.filter((note) => {
    if (source !== "all" && note.source !== source) return false;
    const value = valueOfNote(note);
    const text = `${value.title ?? ""} ${value.text ?? ""} ${(value.tags ?? []).join(" ")}`.toLowerCase();
    return text.includes(filter.trim().toLowerCase());
  });
  const privacy = current?.source === "spaces" && current.spaceUri === home ? homePrivacy : null;
  const currentValue = current ? valueOfNote(current) : null;
  const visibleError = error && (!error.id || error.id === selected) ? error : null;
  /** Note errors show under the note. Other errors (like create) show at the top. */
  const noteError = visibleError?.id && current ? visibleError : null;
  const topError = visibleError && !noteError ? visibleError : null;
  const title = <>
    <span className="text-[12.5px] font-semibold text-ink">Notes</span>
    <span className="font-mono text-[10px] text-faint">{notes.length} {notes.length === 1 ? "note" : "notes"}</span>
    <div className="flex-1" />
    {saving?.id === selected && <span className="font-mono text-[9.5px] text-faint">{saving.state === "saving" ? "saving…" : "saved"}</span>}
    <button type="button" className="os-btn !py-1" disabled={!canWrite || adding || closing} onClick={() => void newNote()}>
      <PlusIcon size={11} />{adding ? "creating…" : "new note"}
    </button>
  </>;

  return <OsWindowFrame
    id={win.id} x={win.x} y={win.y} z={win.z} front={front} width={win.w} height={win.h} max={win.max}
    label="Notes" level="app" icon={<NoteIcon size={13} />} title={title}
    uri={current ? { value: uriOf(current), href: atprotoAtUrl(uriOf(current)) } : undefined}
    onClose={() => { void closeWindow(); }}
  >
    {!session ? <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-[13.5px] text-mut">Sign in to see your notes.</p>
      <button type="button" className="os-btn" onClick={ui.openLogin}>sign in</button>
    </div> : <div className="@container flex min-h-0 flex-1 flex-col">
      {(topError || loadError || sourceErrors.length > 0) && <div className="flex shrink-0 flex-col gap-1 border-b border-line bg-panel px-3 py-2">
        {topError && <ErrorLine text={topError.text} detail={topError.detail} />}
        {loadError
          ? <ErrorLine text="Couldn't load your notes." detail={loadError} onRetry={() => void refresh()} />
          : sourceErrors.length > 0 && <ErrorLine
              text={`${sourceErrors.length} ${sourceErrors.length === 1 ? "source is" : "sources are"} unavailable.`}
              detail={[...new Set(sourceErrors.map((err) => err.message))].join("\n")}
              onRetry={() => void refresh()}
            />}
      </div>}
      {hasPebbleNotes && <NoteAutomationBar key={session.did} />}
      <div className="flex min-h-0 flex-1">
        <div className={`${mobileView === "note" ? "hidden @[560px]:flex" : "flex"} w-full min-w-0 shrink-0 flex-col border-r border-line @[560px]:w-[240px]`}>
          <div className="flex h-[42px] shrink-0 items-center gap-2 border-b border-line px-3">
            <SearchIcon size={11} className="shrink-0 text-faint" />
            <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="search notes" spellCheck={false} aria-label="Search notes" className="os-line-bare w-full text-[11px]" />
          </div>
          {hasPebbleNotes && <div className="flex shrink-0 gap-1 border-b border-line px-2 py-2" role="group" aria-label="Note sources">
            {(["all", "spaces", "pebble"] as const).map((value) => <button
              key={value} type="button" aria-pressed={source === value} onClick={() => setSource(value)}
              className={`flex-1 rounded-md px-2 py-1 text-[11px] ${source === value ? "bg-accent-soft text-ink" : "text-mut hover:bg-hover"}`}
            >{value === "all" ? "All" : sourceName(value)}</button>)}
          </div>}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {isLoading && !notes.length && [0, 1, 2].map((i) => <div key={i} className="mx-3 my-3 h-3 animate-pulse rounded bg-panel" />)}
            {!isLoading && !shown.length && <p className="px-3 py-4 text-[12px] leading-relaxed text-mut">
              {filter ? "No notes match your search." : source === "pebble" ? "No Pebble notes yet." : "No notes here yet."}
            </p>}
            {shown.map((note) => {
              const value = valueOfNote(note);
              const when = recordDate(note);
              const noteTitle = value.title?.trim();
              // Show the title, or else the first line of text. Under a title, show the first line.
              const first = value.text?.split("\n").find((line) => line.trim())?.trim();
              return <button key={note.id} type="button" onClick={() => openNote(note)} className={`flex w-full flex-col gap-1 border-b border-line/60 px-3 py-2.5 text-left ${selected === note.id ? "bg-accent-soft" : "hover:bg-hover"}`}>
                <span className="flex w-full items-start gap-2">
                  <span className="min-w-0 flex-1 text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere]">{noteTitle || first || "Untitled"}</span>
                  {note.source === "pebble" && <span className="shrink-0 rounded border border-line px-1 py-0.5 font-mono text-[9px] text-faint">Pebble</span>}
                </span>
                <span className={`font-mono text-[9px] text-faint ${when ? "" : "identifier"}`}>{when ? relativeTime(when) : note.rkey}</span>
                {noteTitle && first && <span className="text-[11px] text-mut [overflow-wrap:anywhere]">{first}</span>}
              </button>;
            })}
          </div>
        </div>
        <div className={`${mobileView === "list" ? "hidden @[560px]:flex" : "flex"} min-h-0 min-w-0 flex-1 flex-col`}>
          {current && draft ? <>
            <div className="flex min-h-[38px] shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-1.5">
              <button type="button" aria-label="Back to notes" className="os-icon-btn @[560px]:hidden" onClick={() => { void flush(); setMobileView("list"); }}><BackIcon size={13} /></button>
              {current.source === "pebble" && <span className="os-chip text-mut @[560px]:hidden">Pebble</span>}
              {privacy && <span className={`text-[10px] ${privacy.kind === "private" ? "text-green" : "text-amber"}`}>{privacy.label}</span>}
              {!editable && <span className="text-[10px] text-faint">read only</span>}
            </div>
            {(sourceFailed || missing) && <p className="shrink-0 border-b border-line px-4 py-2 text-[11px] text-amber">{missing ? "This note is no longer in its source." : "This source could not be read."}</p>}
            {/* Own notes always show the title field (read only if the source fails). Others' notes show it only if they have a title. */}
            {(current.source === "spaces" || currentValue?.title !== undefined) && (ownNote || draft.title.trim()) ? <div className="shrink-0 border-b border-line px-4 py-2.5">
              <LineField value={draft.title} onValue={(title) => changeDraft({ ...draft, title })} readOnly={!editable || closing} placeholder="Title" aria-label="Note title" className="os-plain-input w-full bg-transparent text-[14px] font-semibold leading-snug text-ink placeholder:text-faint" />
            </div> : null}
            <textarea value={draft.text} onChange={(e) => changeDraft({ ...draft, text: e.target.value })} readOnly={!editable || closing} placeholder="Write…" aria-label="Note text" spellCheck className="os-plain-input min-h-[100px] flex-1 resize-none bg-transparent px-4 py-3 text-[13.5px] leading-relaxed text-ink-2 placeholder:text-faint" />
            {!!currentValue?.tags?.length && <div className="flex shrink-0 flex-wrap gap-1 px-4 pb-2">{[...new Set(currentValue.tags)].map((tag) => <span key={tag} className="os-chip min-w-0 whitespace-normal text-faint [overflow-wrap:anywhere]">{tag}</span>)}</div>}
            <NoteProcessingStatus note={current} />
            {current.source === "pebble" && <NoteActions key={current.id} note={current} text={draft.text} title={draft.title || undefined} onBeforeCreate={async () => {
              if (!(await flush())) throw new Error("Could not save the note.");
            }} />}
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-3 py-1.5">
              {noteError && <ErrorLine className="basis-full" text={noteError.text} detail={noteError.detail} />}
              <div className="flex-1" />
              {noteError && editable && drafts.current.has(current.id) && <button type="button" className="os-btn-quiet" onClick={() => { void flush(); }}>retry save</button>}
              {(noteError || !editable) && drafts.current.has(current.id) && <button type="button" className="os-btn-quiet" disabled={closing || writing.current.has(current.id)} onClick={discardDraft}>discard changes</button>}
              {confirmDelete ? <>
                <span className="text-[10px] text-red">Delete this {current.source === "pebble" ? "Pebble " : ""}note?</span>
                <button type="button" className="os-btn-danger" disabled={deleting || !editable} onClick={() => void removeNote()}>delete</button>
                <button type="button" className="os-btn-quiet" disabled={deleting} onClick={() => setConfirmDelete(false)}>cancel</button>
              </> : <button type="button" className="os-btn-danger" disabled={!editable || deleting} onClick={() => setConfirmDelete(true)}><CloseIcon size={9} strokeWidth={3} />delete</button>}
            </div>
          </> : null}
        </div>
      </div>
    </div>}
  </OsWindowFrame>;
}
