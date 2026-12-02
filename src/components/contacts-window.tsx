"use client";

/**
 * The address book. Saved people (computer.spaces.contact records in your
 * home space) are listed on the left, with a detail pane for the selected
 * person. Circles (computer.spaces.circle records, also in home) are named
 * groups listed above people.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useActiveSession } from "@/stores/auth";
import { useResolvedHandles } from "@/lib/hooks/use-spaces";
import { tabCompletion, useDirectoryTypeahead } from "@/lib/hooks/use-directory";
import type { SpaceAccount } from "@/lib/spaces/directory";
import {
  addContactRecord,
  matchesContact,
  removeContact,
  updateContact,
  useContacts,
  type Contact,
} from "@/lib/spaces/contacts";
import {
  addCircle,
  deleteCircle,
  MAX_CIRCLE_MEMBERS,
  saveCircle,
  useCircles,
  type Circle,
} from "@/lib/spaces/circles";
import { recordJson } from "@/lib/spaces/client";
import { sessionCanWrite } from "@/lib/spaces/scopes";
import { cleanName, MAX_NAME_GRAPHEMES } from "@/lib/spaces/shared";
import { startChat } from "@/lib/spaces/chat";
import { CIRCLE_COLLECTION, CONTACT_COLLECTION, homeSpaceUri } from "@/lib/spaces/home";
import { compareInstants, relativeTime } from "@/lib/spaces/tid";
import { resolveHandle } from "@/lib/identity/resolve";
import { changedElsewhere, Refusal } from "@/lib/spaces/errors";
import { closeWindowSaved, useWindows, type OsWin } from "@/stores/windows";
import { useHeldDrafts, useHeldGuard } from "@/lib/hooks/use-held-drafts";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { CopyButton } from "./copy-button";
import { atprotoAtUrl, breakAtDots } from "./registry";
import { ErrorLine, failure, type Failure } from "./error-line";
import { LineField } from "./line-field";
import { BackIcon, ChatIcon, ContactsIcon, PlusIcon, SearchIcon, UsersIcon } from "./icons";
import { useCtxMenu } from "./context-menu";
import { PeoplePicker, usePersonNames } from "./share-sheet";
import { useHomePrivacy } from "@/lib/hooks/use-home-privacy";

const AUTOSAVE_MS = 600;

interface Draft {
  nickname: string;
  note: string;
}

/** Autosave error messages. */
const SAVE_FAILED = "Couldn't save the contact.";
const RENAME_FAILED = "Couldn't rename the circle.";

/**
 * An error in the pane. Autosave errors are tagged so the next successful
 * save can clear them.
 */
type PaneFailure = Failure & { autosave?: "contact" | "circle" };

const dateOf = (iso: string): Date | null => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};


/** "1 person", "4 people". */
const peopleCount = (n: number): string => `${n} ${n === 1 ? "person" : "people"}`;

const contactDraft = (c: Contact): Draft => ({ nickname: c.nickname ?? "", note: c.note ?? "" });

type Written<T> = T & { behind: string[] };
type Versioned = Contact | Circle;

function version(record: Versioned): string {
  return record.cid ? `cid:${record.cid}` : `value:${recordJson(record.storedValue)}`;
}

function writtenAfter<T extends Versioned>(saved: T, base: T, previous?: Written<T>): Written<T> {
  const prior = previous && version(previous) === version(base) ? previous.behind : [];
  return { ...saved, behind: [...prior, version(base)] };
}

/** Older stashes used just the displayed contact fields or circle name as their base. */
function checkDraftBase(base: string | undefined, record: Versioned, previousFormat: unknown, noun: string): void {
  if (base !== undefined && base !== version(record) && base !== JSON.stringify(previousFormat)) {
    throw changedElsewhere(noun);
  }
}

export function ContactsWindow({ win, front }: { win: OsWin; front: boolean }) {
  // All local state here (circle changes, selection, in-flight writes)
  // belongs to one account. Another account starts fresh.
  const did = useActiveSession()?.did ?? "";
  return <ContactsView key={did} win={win} front={front} />;
}

function ContactsView({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  const canWrite = sessionCanWrite(session);
  const privacy = useHomePrivacy();
  const openChat = useWindows((s) => s.openChat);
  const revealRecord = useWindows((s) => s.revealRecord);
  /** The home space, where contact records live. */
  const space = session ? homeSpaceUri(session.did) : null;
  const ui = useUi();

  const { contacts: fetched, isLoading, error: loadError, refresh } = useContacts();

  // ---- local changes, shown until the refetch catches up ------------------
  /** Contacts added in this window, until the space lists them. */
  const [added, setAdded] = useState<Record<string, Contact>>({});
  /** Saved contacts, until the list catches up with the write. */
  const [overlay, setOverlay] = useState<Record<string, Written<Contact>>>({});
  const contactBase = useRef<Record<string, Contact>>({});
  const circleBase = useRef<Record<string, Circle>>({});
  const held = useHeldDrafts<Draft>("contacts", session?.did);
  const heldNames = useHeldDrafts<string>("circles", session?.did);
  /** Contacts removed here, so a queued save can't recreate them. */
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const have = new Set(fetched.map((c) => c.rkey));
    setAdded((a) => {
      const keys = Object.keys(a).filter((k) => have.has(k));
      if (keys.length === 0) return a;
      const next = { ...a };
      for (const k of keys) delete next[k];
      return next;
    });
    setOverlay((o) => {
      const keys = Object.keys(o).filter((k) => {
        const c = fetched.find((x) => x.rkey === k);
        return c && !o[k].behind.includes(version(c));
      });
      if (keys.length === 0) return o;
      const next = { ...o };
      for (const k of keys) delete next[k];
      return next;
    });
    setRemoved((r) => {
      const gone = [...r].filter((k) => !have.has(k));
      if (gone.length === 0) return r;
      const next = new Set(r);
      for (const k of gone) next.delete(k);
      return next;
    });
  }, [fetched]);

  const contacts = useMemo(() => {
    const seen = new Set(fetched.map((c) => c.rkey));
    const all = [...Object.values(added).filter((c) => !seen.has(c.rkey)), ...fetched];
    return all
      .filter((c) => !removed.has(c.rkey))
      .map((c) => overlay[c.rkey]?.behind.includes(version(c)) ? overlay[c.rkey] : c)
      .sort((a, b) => compareInstants(b.createdAt, a.createdAt) || a.rkey.localeCompare(b.rkey));
  }, [fetched, added, overlay, removed]);

  const bySubject = useMemo(
    () => new Map(contacts.map((c) => [c.subject, c] as const)),
    [contacts],
  );
  const handles = useResolvedHandles(contacts.map((c) => c.subject));
  const handleOf = (did: string): string | null => {
    const h = handles.data?.[did];
    return h && h !== did ? h : null;
  };
  /** Display name: nickname, else @handle, else the DID. */
  const nameOf = (did: string): React.ReactNode => {
    const nick = bySubject.get(did)?.nickname?.trim();
    if (nick) return nick;
    const h = handleOf(did);
    return breakAtDots(h ? `@${h}` : did);
  };

  // ---- circles ------------------------------------------------------------
  const { circles: fetchedCircles, refresh: refreshCircles } = useCircles();
  /** Circles as last written here (created, renamed, members changed), until the space catches up. */
  const [circleOverlay, setCircleOverlay] = useState<Record<string, Written<Circle>>>({});
  /** Circles deleted here, hidden until the space drops them. */
  const [circlesGone, setCirclesGone] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const have = new Map(fetchedCircles.map((c) => [c.rkey, c] as const));
    setCircleOverlay((o) => {
      const keys = Object.keys(o).filter((k) => {
        const c = have.get(k);
        return !!c && !o[k].behind.includes(version(c));
      });
      if (keys.length === 0) return o;
      const next = { ...o };
      for (const k of keys) delete next[k];
      return next;
    });
    setCirclesGone((g) => {
      const gone = [...g].filter((k) => !have.has(k));
      if (gone.length === 0) return g;
      const next = new Set(g);
      for (const k of gone) next.delete(k);
      return next;
    });
  }, [fetchedCircles]);

  const circles = useMemo(() => {
    const seen = new Set(fetchedCircles.map((c) => c.rkey));
    const all = [...Object.values(circleOverlay).filter((c) => !seen.has(c.rkey)), ...fetchedCircles];
    return all
      .filter((c) => !circlesGone.has(c.rkey))
      .map((c) => {
        // Use our copy until the fetched record catches up. A newer copy from elsewhere wins.
        const o = circleOverlay[c.rkey];
        return o && (o === c || o.behind.includes(version(c))) ? o : c;
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.rkey.localeCompare(b.rkey));
  }, [fetchedCircles, circleOverlay, circlesGone]);
  /** Ref so queued changes build on the latest circle, not a stale closure. */
  const circlesRef = useRef(circles);
  useLayoutEffect(() => {
    circlesRef.current = circles;
  }, [circles]);

  // ---- the list -----------------------------------------------------------
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const selectedRef = useRef(selected);
  useLayoutEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  /** On small screens, show either the list or the pane. */
  const [mobileView, setMobileView] = useState<"list" | "pane">("list");

  const matchesPerson = (did: string) =>
    matchesContact(
      bySubject.get(did) ?? { rkey: "", subject: did, createdAt: "" },
      filter,
      handleOf(did) ?? undefined,
    );
  const shownContacts = contacts.filter((c) => matchesPerson(c.subject));
  const current = contacts.find((c) => c.rkey === selected)
    ?? (selected && held.has(selected) ? contactBase.current[selected] : null);
  const contactsRef = useRef(contacts);
  useLayoutEffect(() => {
    contactsRef.current = contacts;
  }, [contacts]);

  /** The circle shown in the pane, when a circle is open instead of a person. */
  const [circleKey, setCircleKey] = useState<string | null>(null);
  const circleKeyRef = useRef(circleKey);
  useLayoutEffect(() => {
    circleKeyRef.current = circleKey;
  }, [circleKey]);
  const currentCircle = circles.find((c) => c.rkey === circleKey)
    ?? (circleKey && heldNames.has(circleKey) ? circleBase.current[circleKey] : null);
  const filtering = filter.trim() !== "";
  const shownCircles = filtering
    ? circles.filter((c) => c.name.toLowerCase().includes(filter.trim().toLowerCase()))
    : circles;
  const { nameFor: memberName, handleFor: memberHandle } = usePersonNames(currentCircle?.members ?? []);

  // ---- adding someone -----------------------------------------------------
  const [addValue, setAddValue] = useState("");
  /** The clicked suggestion, so adding doesn't need another lookup. */
  const [picked, setPicked] = useState<SpaceAccount | null>(null);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<Failure | null>(null);
  const suggestions = useDirectoryTypeahead(addValue, !!session);

  // ---- making a circle ----------------------------------------------------
  const [circleName, setCircleName] = useState("");
  const [making, setMaking] = useState(false);
  const [makeError, setMakeError] = useState<Failure | null>(null);

  // ---- the detail pane ----------------------------------------------------
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState<"idle" | "saving" | "saved">("idle");
  const [messaging, setMessaging] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  /** Whether the card is in edit mode. It opens in read mode. */
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<PaneFailure | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Last saved draft per contact, to skip saving unchanged drafts. */
  const lastSaved = useRef<Record<string, string>>({});
  /** Records with in-flight writes, so the pane isn't reset from a stale record. */
  const writing = useRef(new Map<string, number>());
  const removedRef = useRef(removed);
  useLayoutEffect(() => {
    removedRef.current = removed;
  }, [removed]);

  /**
   * One write at a time per contact. A save in progress when a remove
   * starts finishes first, and a queued save that finds the remove claim
   * does nothing. This stops a slow save from recreating a removed record
   * or an older save from overwriting a newer one.
   */
  const chain = useRef<Record<string, Promise<unknown>>>({});
  const queue = useCallback(<T,>(rkey: string, run: () => Promise<T>): Promise<T> => {
    const next = (chain.current[rkey] ?? Promise.resolve()).catch(() => {}).then(run);
    chain.current[rkey] = next;
    return next;
  }, []);
  useEffect(() => {
    if (!canWrite || !current || !draft) return;
    const saved = JSON.stringify(draft) === lastSaved.current[current.rkey];
    if (!saved && !held.has(current.rkey)) {
      held.hold(current.rkey, draft, version(contactBase.current[current.rkey] ?? current));
    } else {
      held.typed(current.rkey, draft, saved, writing.current.has(current.rkey));
    }
  }, [canWrite, current, draft, held]);

  /** Saves a contact's draft. Returns true if it's saved or already was. */
  const save = useCallback(
    async (contact: Contact, value: Draft): Promise<boolean> => {
      if (!session || !canWrite) return false;
      if (removedRef.current.has(contact.rkey)) return false;
      if (lastSaved.current[contact.rkey] === JSON.stringify(value)) return true;
      // Record the claim now, not after the write. An edit made meanwhile
      // (like clearing the field) then compares against this and gets
      // written next, instead of looking already saved.
      const claim = JSON.stringify(value);
      lastSaved.current[contact.rkey] = claim;
      writing.current.set(contact.rkey, (writing.current.get(contact.rkey) ?? 0) + 1);
      setSaving("saving");
      try {
        const written = await queue(contact.rkey, async () => {
          if (removedRef.current.has(contact.rkey)) return false;
          const base = contactBase.current[contact.rkey] ?? contact;
          checkDraftBase(held.base(contact.rkey), base, contactDraft(base), "contact");
          const saved = await updateContact(session.did, base, value);
          contactBase.current[contact.rkey] = saved;
          setOverlay((o) => ({ ...o, [contact.rkey]: writtenAfter(saved, base, o[contact.rkey]) }));
          held.landed(contact.rkey, value, (writing.current.get(contact.rkey) ?? 0) > 1, version(saved));
          return true;
        });
        if (!written) {
          setSaving("idle");
          return false;
        }
        setSaving("saved");
        setError((f) => (f?.autosave === "contact" ? null : f));
        refresh();
        return true;
      } catch (e) {
        if (lastSaved.current[contact.rkey] === claim) {
          lastSaved.current[contact.rkey] = JSON.stringify(contactDraft(contactBase.current[contact.rkey] ?? contact));
        }
        setSaving("idle");
        setError({ ...failure(SAVE_FAILED, e), autosave: "contact" });
        return false;
      } finally {
        // A counter, not a flag, because two saves for one record can overlap
        // and the guard must hold until the last one finishes.
        const left = (writing.current.get(contact.rkey) ?? 1) - 1;
        if (left > 0) writing.current.set(contact.rkey, left);
        else writing.current.delete(contact.rkey);
      }
    },
    [session, canWrite, refresh, queue, held],
  );

  // ---- a circle in the pane -----------------------------------------------
  // Circles share the queue and in-flight count with contacts. Both are
  // keyed by rkey: a DID for a contact, a TID for a circle.
  /** Last write per circle, which may be ahead of the list until the next render. */
  const circleWrites = useRef<Record<string, Written<Circle>>>({});
  /** Circles being deleted, so nothing queued can recreate them. */
  const deletingCircles = useRef(new Set<string>());
  /** The open circle's typed name. Saved shortly after typing stops. */
  const [nameDraft, setNameDraft] = useState("");
  /** Last saved name per circle, to skip saving an unchanged name. */
  const nameSaved = useRef<Record<string, string>>({});
  const nameTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Pending circle membership changes, as "rkey did". Their buttons are disabled. */
  const [pendingPeople, setPendingPeople] = useState<Set<string>>(() => new Set());

  /**
   * Changes a circle. The change runs when its turn in the queue comes, on
   * the circle as it is then, so quick successive changes (two removals, a
   * rename during an add) all apply. Returns the acknowledged version, or
   * null if a delete or read-only session prevented the change.
   */
  const changeCircle = useCallback(
    async (source: Circle, change: (c: Circle) => Circle): Promise<Circle | null> => {
      if (!session || !canWrite) return null;
      const rkey = source.rkey;
      writing.current.set(rkey, (writing.current.get(rkey) ?? 0) + 1);
      try {
        return await queue(rkey, async () => {
          if (deletingCircles.current.has(rkey)) return null;
          // Advance through our own queued writes, keeping the version the user saw.
          const mine = circleWrites.current[rkey];
          const base = mine?.behind.includes(version(source)) ? mine : source;
          checkDraftBase(heldNames.base(rkey), base, base.name, "circle");
          const next = change(base);
          if (next.name === base.name && next.members.join() === base.members.join()) return base;
          const written = await saveCircle(session.did, next, base);
          const entry = writtenAfter(written, base, mine);
          circleBase.current[rkey] = entry;
          circleWrites.current[rkey] = entry;
          setCircleOverlay((o) => ({ ...o, [rkey]: entry }));
          if (heldNames.has(rkey)) {
            const pending = heldNames.kept(rkey, base.name);
            // The typed name is released once it is the saved one and no
            // other write of this circle is queued. Otherwise it moves onto
            // the version just written.
            const settled = pending !== undefined && cleanName(pending) === entry.name && (writing.current.get(rkey) ?? 0) <= 1;
            if (pending !== undefined) heldNames.landed(rkey, pending, !settled, version(entry));
          }
          return entry;
        });
      } finally {
        const left = (writing.current.get(rkey) ?? 1) - 1;
        if (left > 0) writing.current.set(rkey, left);
        else writing.current.delete(rkey);
      }
    },
    [session, canWrite, queue, heldNames],
  );

  /** Saves a circle's name. Returns true if it's saved or already was. */
  const saveName = useCallback(
    async (circle: Circle, value: string): Promise<boolean> => {
      // Circles need a name. Skip saving an empty one (the field shows the error).
      if (!canWrite || !cleanName(value)) return false;
      if (nameSaved.current[circle.rkey] === value) return true;
      // Record the claim now, as with contact drafts, so typing meanwhile
      // compares against this name.
      const claim = value;
      nameSaved.current[circle.rkey] = claim;
      setSaving("saving");
      try {
        const written = await changeCircle(circleBase.current[circle.rkey] ?? circle, (c) => ({ ...c, name: cleanName(value) }));
        if (!written) return false;
        heldNames.landed(circle.rkey, value, writing.current.has(circle.rkey), version(written));
        setSaving("saved");
        setError((f) => (f?.autosave === "circle" ? null : f));
        refreshCircles();
        return true;
      } catch (e) {
        if (nameSaved.current[circle.rkey] === claim) {
          nameSaved.current[circle.rkey] = (circleBase.current[circle.rkey] ?? circle).name;
        }
        setSaving("idle");
        setError({ ...failure(RENAME_FAILED, e), autosave: "circle" });
        return false;
      }
    },
    [canWrite, changeCircle, refreshCircles, heldNames],
  );

  // An untouched pane follows its record through refetches and edits from
  // other devices. A draft with typing in it is kept.
  useEffect(() => {
    if (!draft || !current) return;
    if (writing.current.has(current.rkey)) return;
    if (JSON.stringify(draft) !== lastSaved.current[current.rkey]) return;
    if (held.has(current.rkey)) return;
    contactBase.current[current.rkey] = current;
    const fresh = contactDraft(current);
    const json = JSON.stringify(fresh);
    if (json === lastSaved.current[current.rkey]) return;
    // Ignore differences from our own trimming.
    if (fresh.nickname === draft.nickname.trim() && fresh.note === draft.note.trim()) return;
    lastSaved.current[current.rkey] = json;
    setDraft(fresh);
  }, [current, draft, held]);

  // Autosave shortly after typing stops.
  useEffect(() => {
    if (!canWrite || !draft || !current) return;
    if (lastSaved.current[current.rkey] === JSON.stringify(draft)) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void save(current, draft), AUTOSAVE_MS);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [canWrite, draft, current, save]);

  // Show "saved" briefly.
  useEffect(() => {
    if (saving !== "saved") return;
    const t = setTimeout(() => setSaving("idle"), 1_600);
    return () => clearTimeout(t);
  }, [saving]);

  /** Blurring the fields saves anything pending right away. */
  const flush = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (nameTimer.current) clearTimeout(nameTimer.current);
    if (currentCircle) void saveName(currentCircle, nameDraft);
    if (!draft || !current) return;
    void save(current, draft);
  }, [draft, current, save, currentCircle, nameDraft, saveName]);

  useEffect(() => {
    window.addEventListener("blur", flush);
    return () => window.removeEventListener("blur", flush);
  }, [flush]);

  /**
   * Saves every held draft and name, including the open one. Returns true
   * when none are left. Drafts for records not in the list are skipped and
   * restored from the stash if the record comes back.
   */
  const writeHeld = async (): Promise<boolean> => {
    if (!canWrite) return true;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (nameTimer.current) clearTimeout(nameTimer.current);
    for (const [rkey, value] of held.entries()) {
      const contact = contactBase.current[rkey] ?? contactsRef.current.find((c) => c.rkey === rkey);
      if (!contact) {
        held.shelve(rkey);
        continue;
      }
      // Save even if a save is already running, since this one is awaited.
      delete lastSaved.current[rkey];
      await save(contact, value);
    }
    for (const [rkey, name] of heldNames.entries()) {
      const circle = circleBase.current[rkey] ?? circlesRef.current.find((c) => c.rkey === rkey);
      if (!circle) {
        heldNames.shelve(rkey);
        continue;
      }
      delete nameSaved.current[rkey];
      await saveName(circle, name);
    }
    return held.entries().length === 0 && heldNames.entries().length === 0;
  };
  useHeldGuard(win.id, async () => {
    if (await writeHeld()) return true;
    // Open the first one that failed, with its error.
    const contact = held.entries().length ? contactBase.current[held.entries()[0][0]] : undefined;
    const circle = heldNames.entries().length ? circleBase.current[heldNames.entries()[0][0]] : undefined;
    if (contact) openContact(contact);
    else if (circle) openCircle(circle);
    setEditing(true);
    return false;
  });

  // Closing an in-app window doesn't fire blur, so also save on unmount,
  // since a forced close skips the guard. Uses a layout effect so the ref
  // stays in sync with the committed render.
  const writeHeldRef = useRef(writeHeld);
  useLayoutEffect(() => {
    writeHeldRef.current = writeHeld;
  });
  useEffect(() => () => void writeHeldRef.current(), []);

  useEffect(() => {
    if (!canWrite || !currentCircle) return;
    const rkey = currentCircle.rkey;
    const saved = nameDraft === nameSaved.current[rkey];
    if (!saved && !heldNames.has(rkey)) {
      heldNames.hold(rkey, nameDraft, version(circleBase.current[rkey] ?? currentCircle));
    } else {
      heldNames.typed(rkey, nameDraft, saved, writing.current.has(rkey));
    }
  }, [canWrite, currentCircle, nameDraft, heldNames]);

  // The circle name follows its record the same way, unless someone is
  // typing or the difference is only our own trimming.
  useEffect(() => {
    if (!currentCircle) return;
    const rkey = currentCircle.rkey;
    if (writing.current.has(rkey)) return;
    if (nameDraft !== nameSaved.current[rkey] || heldNames.has(rkey)) return;
    circleBase.current[rkey] = currentCircle;
    if (currentCircle.name === nameDraft || currentCircle.name === cleanName(nameDraft)) return;
    nameSaved.current[rkey] = currentCircle.name;
    setNameDraft(currentCircle.name);
  }, [currentCircle, nameDraft, heldNames]);

  // Autosave the name shortly after typing stops.
  useEffect(() => {
    if (!canWrite || !currentCircle) return;
    if (nameSaved.current[currentCircle.rkey] === nameDraft) return;
    if (nameTimer.current) clearTimeout(nameTimer.current);
    nameTimer.current = setTimeout(() => void saveName(currentCircle, nameDraft), AUTOSAVE_MS);
    return () => {
      if (nameTimer.current) clearTimeout(nameTimer.current);
    };
  }, [canWrite, nameDraft, currentCircle, saveName]);

  const openContact = (c: Contact) => {
    // Already open. Keep the current draft, which is newer than the record.
    if (c.rkey === selected) {
      setMobileView("pane");
      return;
    }
    flush();
    const fresh = contactDraft(c);
    const kept = held.has(c.rkey);
    const restored = canWrite ? held.kept(c.rkey, fresh, { keepOnConflict: true }) : undefined;
    if (!kept || !contactBase.current[c.rkey]) contactBase.current[c.rkey] = c;
    // A held draft stays marked unsaved, so autosave writes it and the fields show it.
    if (!kept) lastSaved.current[c.rkey] = JSON.stringify(fresh);
    setSelected(c.rkey);
    setCircleKey(null);
    setDraft(restored ?? fresh);
    setSaving("idle");
    setConfirmRemove(false);
    setError(null);
    setEditing(!!restored);
    setMobileView("pane");
  };

  // When opened from a folder with a contact (win.rkey is the DID) or a
  // circle (rkey is a TID) selected, select it once the list has it. Each
  // selection is handled separately, so picking the same one again works.
  const followed = useRef<string | null>(null);
  const target = win.rkey ? `${win.pick ?? 0} ${win.rkey}` : null;
  useEffect(() => {
    if (!win.rkey || !target) {
      followed.current = null;
      return;
    }
    if (followed.current === target) return;
    const hit = contacts.find((c) => c.rkey === win.rkey || c.subject === win.rkey);
    const circle = hit ? null : circles.find((c) => c.rkey === win.rkey);
    if (!hit && !circle) return;
    followed.current = target;
    if (hit) openContact(hit);
    else if (circle) openCircle(circle);
    // openContact and openCircle change every render, so they're left out of the deps.
  }, [target, contacts, circles]);

  const doAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = addValue.trim().replace(/^@/, "");
    if (!value || !session || !canWrite) return;
    setAdding(true);
    setAddError(null);
    try {
      // A typed DID is saved as is. A handle is resolved without the cache,
      // since a directory row can be stale after a handle moves.
      const did = value.startsWith("did:")
        ? value
        : await resolveHandle(value, undefined, true).catch(() => null);
      if (!did) {
        setAddError({ text: `No account found for @${value}.` });
        return;
      }
      if (picked && picked.handle === value && picked.did !== did) {
        // Keep the new account picked, so adding again saves it.
        setPicked({ did, handle: value });
        setAddError({ text: `@${value} is now ${did}. Add again to save this account.` });
        return;
      }
      if (did === session.did) {
        setAddError({ text: "That is your own account." });
        return;
      }
      const known = bySubject.get(did);
      if (known) {
        openContact(known);
        setAddValue("");
        setPicked(null);
        return;
      }
      const contact = await addContactRecord(session.did, { subject: did });
      setAdded((a) => ({ ...a, [contact.rkey]: contact }));
      setAddValue("");
      setPicked(null);
      openContact(contact);
      refresh();
    } catch (err) {
      setAddError(failure("Couldn't add the contact.", err));
    } finally {
      setAdding(false);
    }
  };

  const doMessageFor = async (c: Contact) => {
    if (!session || !canWrite) return;
    flush();
    setMessaging(true);
    setError(null);
    try {
      const space = await startChat(session.did, c.subject);
      // The new conversation record is in home, which the chat list reads.
      refresh();
      openChat(space, c.subject);
    } catch (err) {
      setError(failure("Couldn't start the chat.", err));
    } finally {
      setMessaging(false);
    }
  };
  const doMessage = () => current && doMessageFor(current);
  const ctx = useCtxMenu();

  const doRemove = async () => {
    if (!session || !canWrite || !current) return;
    const rkey = current.rkey;
    setRemoving(true);
    setError(null);
    try {
      // Claim it first so a queued save can't recreate it.
      if (saveTimer.current) clearTimeout(saveTimer.current);
      setRemoved((r) => new Set(r).add(rkey));
      removedRef.current = new Set(removedRef.current).add(rkey);
      await queue(rkey, () => removeContact(session.did, rkey));
      held.drop(rkey);
      // If another contact was opened during the removal, leave it open.
      if (selectedRef.current === rkey) {
        setSelected(null);
        setDraft(null);
        setMobileView("list");
      }
      setConfirmRemove(false);
      refresh();
    } catch (err) {
      // Still on screen and editable. If the delete went through but the
      // response was lost, the refresh removes it.
      setRemoved((r) => {
        const next = new Set(r);
        next.delete(rkey);
        return next;
      });
      refresh();
      setError(failure("Couldn't remove the contact.", err));
    } finally {
      setRemoving(false);
    }
  };

  /**
   * Discards the held draft and reverts to the saved contact. The button
   * doesn't take focus, or the field's blur would save what this discards.
   */
  const discardDraft = () => {
    if (!current || writing.current.has(current.rkey)) return;
    const original = contactDraft(current);
    contactBase.current[current.rkey] = current;
    refresh();
    held.drop(current.rkey);
    lastSaved.current[current.rkey] = JSON.stringify(original);
    setDraft(original);
    setError(null);
  };
  /** Reverts to the saved circle name. Like discardDraft, the button doesn't take focus. */
  const discardName = () => {
    if (!currentCircle || writing.current.has(currentCircle.rkey)) return;
    heldNames.drop(currentCircle.rkey);
    circleBase.current[currentCircle.rkey] = currentCircle;
    refreshCircles();
    nameSaved.current[currentCircle.rkey] = currentCircle.name;
    setNameDraft(currentCircle.name);
    setError(null);
  };

  // ---- circles: open, create, change, delete ------------------------------
  const openCircle = (c: Circle) => {
    // Already open. Keep the typed name, which is newer than the record.
    if (c.rkey === circleKey) {
      setMobileView("pane");
      return;
    }
    flush();
    const kept = heldNames.has(c.rkey);
    const restored = canWrite ? heldNames.kept(c.rkey, c.name, { keepOnConflict: true }) : undefined;
    if (!kept || !circleBase.current[c.rkey]) circleBase.current[c.rkey] = c;
    if (!kept) nameSaved.current[c.rkey] = c.name;
    setCircleKey(c.rkey);
    setNameDraft(restored ?? c.name);
    setSelected(null);
    setDraft(null);
    setSaving("idle");
    setConfirmRemove(false);
    setError(null);
    setEditing(restored !== undefined);
    setMobileView("pane");
  };

  const doMakeCircle = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = cleanName(circleName);
    // Wait until circles have loaded, since one with this name may exist.
    if (!name || !session || !canWrite || making || isLoading || loadError != null) return;
    // If a circle with that name exists, open it, as adding a known contact does.
    const known = circles.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (known) {
      openCircle(known);
      setCircleName("");
      return;
    }
    setMaking(true);
    setMakeError(null);
    try {
      const made: Written<Circle> = { ...(await addCircle(session.did, name)), behind: [] };
      circleWrites.current[made.rkey] = made;
      setCircleOverlay((o) => ({ ...o, [made.rkey]: made }));
      setCircleName("");
      // Open in edit mode, since a new circle is empty.
      openCircle(made);
      setEditing(true);
      refreshCircles();
    } catch (err) {
      setMakeError(failure("Couldn't make the circle.", err));
    } finally {
      setMaking(false);
    }
  };

  /** Adds people to a circle or removes them. */
  const memberChange = async (rkey: string, people: string[], into: boolean) => {
    const source = heldNames.has(rkey) ? circleBase.current[rkey] : circles.find((c) => c.rkey === rkey);
    if (!canWrite || !source) return;
    const keys = people.map((p) => `${rkey} ${p}`);
    setPendingPeople((s) => new Set([...s, ...keys]));
    setError(null);
    setSaving("saving");
    try {
      const written = await changeCircle(source, (c) => {
        if (!into) return { ...c, members: c.members.filter((m) => !people.includes(m)) };
        const members = [...new Set([...c.members, ...people])];
        if (members.length > MAX_CIRCLE_MEMBERS) {
          // Reject before writing anything. The message explains why.
          throw new Refusal(`A circle holds up to ${MAX_CIRCLE_MEMBERS} people.`);
        }
        return { ...c, members };
      });
      setSaving(written ? "saved" : "idle");
      if (written) refreshCircles();
    } catch (err) {
      setSaving("idle");
      const stale = err instanceof Refusal && (err.error === "RecordChanged" || err.error === "RecordDeleted");
      // Without a typed name there is nothing to copy. The fresh list is
      // all a second try needs.
      setError(
        stale && !heldNames.has(rkey)
          ? { text: err.error === "RecordDeleted" ? "This circle was deleted elsewhere." : "This circle changed elsewhere. Try again." }
          : failure(into ? "Couldn't add them to the circle." : "Couldn't remove them from the circle.", err),
      );
      if (stale) refreshCircles();
    } finally {
      setPendingPeople((s) => {
        const next = new Set(s);
        for (const k of keys) next.delete(k);
        return next;
      });
    }
  };

  const doDeleteCircle = async () => {
    if (!session || !canWrite || !currentCircle) return;
    const rkey = currentCircle.rkey;
    setRemoving(true);
    setError(null);
    try {
      // Claim it first so a queued change can't recreate it.
      if (nameTimer.current) clearTimeout(nameTimer.current);
      deletingCircles.current.add(rkey);
      await queue(rkey, () => deleteCircle(session.did, rkey));
      heldNames.drop(rkey);
      setCirclesGone((g) => new Set(g).add(rkey));
      setCircleOverlay((o) => {
        if (!(rkey in o)) return o;
        const next = { ...o };
        delete next[rkey];
        return next;
      });
      // If something else was opened during the delete, leave it open.
      if (circleKeyRef.current === rkey) {
        setCircleKey(null);
        setConfirmRemove(false);
        setMobileView("list");
      }
      refreshCircles();
    } catch (err) {
      // Still there and editable. If the delete went through but the
      // response was lost, the refresh removes it.
      deletingCircles.current.delete(rkey);
      refreshCircles();
      setError(failure("Couldn't delete the circle.", err));
    } finally {
      setRemoving(false);
    }
  };

  const title = <span className="text-[12.5px] font-semibold text-ink">Contacts</span>;

  const count = contacts.length;
  const currentHandle = current ? handleOf(current.subject) : null;
  const addedAt = current ? dateOf(current.createdAt) : null;
  const theirCircles = current ? circles.filter((c) => c.members.includes(current.subject)) : [];

  return (
    <OsWindowFrame
      id={win.id}
      x={win.x}
      y={win.y}
      z={win.z}
      front={front}
      width={win.w}
      height={win.h}
      max={win.max}
      label="Contacts"
      title={title}
      level="app"
      icon={<ContactsIcon size={13} />}
      onClose={() => void closeWindowSaved(win.id)}
    >
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to see your contacts.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : (
        <>
          <div className="flex min-h-0 flex-1">
            {/* List */}
            <div
              className={`w-full flex-col border-r border-line @lg:w-[250px] @lg:shrink-0 ${
                mobileView === "pane" ? "hidden @lg:flex" : "flex"
              }`}
            >
              {/* Add field */}
              {canWrite && <form onSubmit={doAdd} className="flex shrink-0 flex-col gap-1.5 border-b border-line px-3 py-2.5">
                <div className="flex items-center gap-2.5">
                  <input
                    value={addValue}
                    onChange={(e) => {
                      setAddValue(e.target.value);
                      setPicked(null);
                      setAddError(null);
                    }}
                    // Held while adding, so a lookup can't finish against a newer pick.
                    readOnly={adding}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setAddError(null);
                        return;
                      }
                      if (adding) return;
                      const first = tabCompletion(addValue, suggestions.current, suggestions.data);
                      // Tab completes. Shift+Tab still moves focus backward.
                      if (e.key === "Tab" && !e.shiftKey && first) {
                        setAddValue(first.handle);
                        setPicked(first);
                        e.preventDefault();
                      }
                    }}
                    aria-label="Add a contact by handle"
                    placeholder="add by handle"
                    spellCheck={false}
                    autoCapitalize="none"
                    className="os-line-bare min-w-0 flex-1 py-1.5 text-[12.5px]"
                  />
                  <button
                    type="submit"
                    className="os-btn"
                    disabled={adding || addValue.trim().length === 0}
                  >
                    add
                  </button>
                </div>
                {suggestions.data && suggestions.data.length > 0 && (
                  /* Accounts from the spaces directory, one per row. */
                  <div className="flex flex-col">
                    {suggestions.data.slice(0, 6).map((a) => (
                      <button
                        key={a.did}
                        type="button"
                        disabled={adding}
                        className="flex items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-hover"
                        onClick={() => {
                          setAddValue(a.handle);
                          setPicked(a);
                        }}
                      >
                        {a.avatar ? (
                          <img src={a.avatar} alt="" className="size-4 shrink-0 rounded-full" />
                        ) : (
                          <span className="size-4 shrink-0 rounded-full bg-line" aria-hidden />
                        )}
                        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                          <span className="min-w-0 font-mono text-[11px] text-ink-2 [overflow-wrap:anywhere]">
                            {breakAtDots(`@${a.handle}`)}
                          </span>
                          {a.displayName && (
                            <span className="min-w-0 text-[11px] leading-snug text-faint [overflow-wrap:anywhere]">
                              {a.displayName}
                            </span>
                          )}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {addError && (
                  <ErrorLine text={addError.text} detail={addError.detail} />
                )}
              </form>}
              <div className="flex h-[38px] shrink-0 items-center gap-2 border-b border-line px-3">
                <SearchIcon size={11} className="shrink-0 text-faint" />
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="filter"
                  spellCheck={false}
                  aria-label="Filter contacts"
                  className="os-line-bare w-full text-[11px]"
                />
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {/* Circles. With a filter, show only matches and hide the new-circle
                    field. A partial home read shows one error below for both lists. */}
                {!isLoading && (shownCircles.length > 0 || (canWrite && !filtering && loadError == null)) && (
                  <>
                    <div className="px-3 pb-1 pt-3">
                      <span className="os-glabel">circles</span>
                    </div>
                    {shownCircles.map((c) => {
                      const isSelected = circleKey === c.rkey;
                      return (
                        <button
                          key={c.rkey}
                          type="button"
                          onClick={() => openCircle(c)}
                          onContextMenu={(e) =>
                            ctx.open(e, [
                              { label: "Open", onSelect: () => openCircle(c) },
                              {
                                label: "Edit",
                                disabled: !canWrite,
                                onSelect: () => {
                                  openCircle(c);
                                  setEditing(true);
                                },
                              },
                              ...(space
                                ? [{
                                    label: "Show in folder",
                                    sep: true,
                                    onSelect: () => revealRecord(space, session!.did, CIRCLE_COLLECTION, c.rkey),
                                  }]
                                : []),
                              {
                                label: "Delete",
                                disabled: !canWrite,
                                sep: true,
                                danger: true,
                                onSelect: () => {
                                  openCircle(c);
                                  setEditing(true);
                                  setConfirmRemove(true);
                                },
                              },
                            ])
                          }
                          className={`flex w-full items-center gap-2.5 border-b border-line/60 px-3 py-2 text-left ${
                            isSelected
                              ? "border-l-2 border-l-accent bg-accent-soft"
                              : "border-l-2 border-l-transparent hover:bg-hover"
                          }`}
                        >
                          <UsersIcon size={14} className="shrink-0 text-faint" />
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="min-w-0 text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere]">
                              {c.name}
                            </span>
                            <span className="font-mono text-[10px] leading-snug text-mut">
                              {peopleCount(c.members.length)}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                    {canWrite && !filtering && loadError == null && (
                      <form onSubmit={doMakeCircle} className="flex flex-col gap-1 border-b border-line/60 px-3 py-2">
                        <div className="flex items-center gap-2.5">
                          <PlusIcon size={11} className="shrink-0 text-faint" />
                          <input
                            value={circleName}
                            onChange={(e) => {
                              setCircleName(e.target.value);
                              setMakeError(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                setCircleName("");
                                setMakeError(null);
                              }
                            }}
                            aria-label="Make a circle"
                            placeholder="new circle"
                            maxLength={MAX_NAME_GRAPHEMES * 4}
                            spellCheck={false}
                            className="os-line-bare min-w-0 flex-1 py-0.5 text-[12px]"
                          />
                        </div>
                        {makeError && (
                          <ErrorLine
                            text={makeError.text}
                            detail={makeError.detail}
                            className="pl-[21px]"
                          />
                        )}
                      </form>
                    )}
                  </>
                )}
                <div className="px-3 pb-1 pt-3">
                  <span className="os-glabel">contacts</span>
                </div>
                {isLoading &&
                  [0, 1, 2].map((i) => (
                    <div key={i} className="mx-3 my-3 h-3 animate-pulse rounded bg-panel" />
                  ))}
                {!isLoading && loadError != null && (
                  <ErrorLine
                    {...failure("Couldn't read all your contacts and circles.", loadError)}
                    onRetry={refresh}
                    className="px-3 py-2"
                  />
                )}
                {!isLoading && loadError == null && count === 0 && (
                  <p className="px-3 py-2 text-[12px] leading-relaxed text-mut">No contacts.</p>
                )}
                {count > 0 && shownContacts.length === 0 && (
                  <p className="px-3 py-2 text-[12px] leading-relaxed text-mut [overflow-wrap:anywhere]">
                    Nothing matches &ldquo;{filter}&rdquo;.{" "}
                    <button type="button" className="os-link cursor-pointer" onClick={() => setFilter("")}>
                      Clear
                    </button>
                  </p>
                )}
                {shownContacts.map((c) => {
                  const isSelected = selected === c.rkey;
                  const h = handleOf(c.subject);
                  return (
                    <button
                      key={c.rkey}
                      type="button"
                      onClick={() => openContact(c)}
                      onContextMenu={(e) =>
                        ctx.open(e, [
                          { label: "Open", onSelect: () => openContact(c) },
                          {
                            label: "Message",
                            disabled: !canWrite,
                            onSelect: () => {
                              openContact(c);
                              void doMessageFor(c);
                            },
                          },
                          {
                            label: "Edit",
                            disabled: !canWrite,
                            onSelect: () => {
                              openContact(c);
                              setEditing(true);
                            },
                          },
                          ...(space
                            ? [{
                                label: "Show in folder",
                                sep: true,
                                onSelect: () => revealRecord(space, session!.did, CONTACT_COLLECTION, c.rkey),
                              }]
                            : []),
                          {
                            label: "Remove",
                            disabled: !canWrite,
                            sep: true,
                            danger: true,
                            onSelect: () => {
                              openContact(c);
                              setEditing(true);
                              setConfirmRemove(true);
                            },
                          },
                        ])
                      }
                      className={`flex w-full flex-col gap-0.5 border-b border-line/60 px-3 py-2 text-left ${
                        isSelected
                          ? "border-l-2 border-l-accent bg-accent-soft"
                          : "border-l-2 border-l-transparent hover:bg-hover"
                      }`}
                    >
                      <span className="min-w-0 text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere]">
                        {nameOf(c.subject)}
                      </span>
                      {!!c.nickname?.trim() && (
                        <span className="min-w-0 font-mono text-[10px] leading-snug text-mut [overflow-wrap:anywhere]">
                          {breakAtDots(h ? `@${h}` : c.subject)}
                        </span>
                      )}
                    </button>
                  );
                })}

              </div>
            </div>

            {/* Detail pane */}
            <div
              className={`min-w-0 flex-1 flex-col ${mobileView === "list" ? "hidden @lg:flex" : "flex"}`}
            >
              <button
                type="button"
                className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-faint @lg:hidden"
                onClick={() => {
                  flush();
                  setMobileView("list");
                }}
              >
                <BackIcon size={12} /> contacts
              </button>
              {currentCircle ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  {/* Card header: circle name and member count */}
                  <div className="flex min-h-[38px] shrink-0 items-center gap-3 border-b border-line px-4 py-2">
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="min-w-0 text-[13.5px] font-semibold leading-snug text-ink [overflow-wrap:anywhere]">
                        {currentCircle.name}
                      </span>
                      <span className="font-mono text-[10.5px] leading-snug text-mut">
                        {peopleCount(currentCircle.members.length)}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-faint">
                      {saving === "saving" ? "saving" : saving === "saved" ? "saved" : ""}
                    </span>
                  </div>

                  {canWrite && editing ? (
                    /* Edit mode: name, members, then delete */
                    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">
                          name
                        </span>
                        <LineField
                          value={nameDraft}
                          onValue={setNameDraft}
                          onBlur={flush}
                          onKeyDown={(e) => e.key === "Escape" && setError(null)}
                          placeholder="Family"
                          aria-label="Circle name"
                          maxLength={MAX_NAME_GRAPHEMES * 4}
                          spellCheck={false}
                          autoFocus
                          className="os-line-input w-full"
                        />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">
                          people
                        </span>
                        {currentCircle.members.map((m) => (
                          <div key={m} className="flex items-center gap-2 border-b border-line/60 py-1.5">
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span className="text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere]">
                                {memberName(m)}
                              </span>
                              {memberName(m) !== memberHandle(m) && (
                                <span className="font-mono text-[10px] leading-snug text-mut [overflow-wrap:anywhere]">
                                  {breakAtDots(memberHandle(m))}
                                </span>
                              )}
                            </span>
                            <button
                              type="button"
                              className="os-btn-quiet !py-0.5 font-mono text-[10px]"
                              disabled={pendingPeople.has(`${currentCircle.rkey} ${m}`)}
                              onClick={() => void memberChange(currentCircle.rkey, [m], false)}
                            >
                              remove
                            </button>
                          </div>
                        ))}
                        <PeoplePicker
                          did={session.did}
                          picked={[]}
                          onChange={(who) => {
                            if (who.length > 0) void memberChange(currentCircle.rkey, who, true);
                          }}
                          already={currentCircle.members}
                          circlesBeforeTyping={false}
                        />
                      </div>
                      {!cleanName(nameDraft) && (
                        <p className="font-mono text-[10.5px] text-red">The circle needs a name.</p>
                      )}
                      {error && <ErrorLine text={error.text} detail={error.detail} />}
                      {error && heldNames.has(currentCircle.rkey) && (
                        <button type="button" className="os-btn-quiet self-start" onMouseDown={(e) => e.preventDefault()} onClick={discardName}>
                          discard changes
                        </button>
                      )}

                      <div className="mt-auto flex flex-wrap items-center gap-2 pt-4 font-mono text-[10px]">
                        {confirmRemove ? (
                          <>
                            <span className="text-red">delete this circle?</span>
                            <button
                              type="button"
                              className="os-btn-danger !py-1"
                              disabled={removing}
                              onClick={doDeleteCircle}
                            >
                              yes
                            </button>
                            <button
                              type="button"
                              className="os-btn-quiet !py-1"
                              onClick={() => setConfirmRemove(false)}
                            >
                              no
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="cursor-pointer text-faint underline decoration-transparent underline-offset-2 hover:text-red hover:decoration-current"
                            onClick={() => setConfirmRemove(true)}
                          >
                            delete this circle
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    /* Read mode: members, each opens on click */
                    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-2">
                      {currentCircle.members.length === 0 && (
                        <p className="px-4 py-3 text-[12px] leading-relaxed text-mut">
                          <button type="button" className="os-link cursor-pointer" onClick={() => setEditing(true)}>
                            Add people
                          </button>
                        </p>
                      )}
                      {currentCircle.members.map((m) => {
                        const contact = bySubject.get(m);
                        const row = "flex w-full flex-col gap-0.5 border-b border-line/60 px-4 py-2 text-left";
                        const label = (
                          <>
                            <span className="min-w-0 text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere]">
                              {memberName(m)}
                            </span>
                            {memberName(m) !== memberHandle(m) && (
                              <span className="min-w-0 font-mono text-[10px] leading-snug text-mut [overflow-wrap:anywhere]">
                                {breakAtDots(memberHandle(m))}
                              </span>
                            )}
                          </>
                        );
                        return contact ? (
                          <button
                            key={m}
                            type="button"
                            className={`${row} hover:bg-hover`}
                            onClick={() => openContact(contact)}
                          >
                            {label}
                          </button>
                        ) : (
                          <div key={m} className={row}>
                            {label}
                          </div>
                        );
                      })}
                      {error && <ErrorLine text={error.text} detail={error.detail} className="px-4 pt-2" />}
                    </div>
                  )}

                  <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
                    {canWrite && editing ? (
                      <button
                        type="button"
                        className="os-btn"
                        onClick={() => {
                          flush();
                          // An empty name was never saved, so reset the field to the saved name.
                          if (!cleanName(nameDraft)) {
                            heldNames.drop(currentCircle.rkey);
                            nameSaved.current[currentCircle.rkey] = currentCircle.name;
                            setNameDraft(currentCircle.name);
                          }
                          setConfirmRemove(false);
                          setEditing(false);
                        }}
                      >
                        done
                      </button>
                    ) : (
                      <button type="button" className="os-btn-quiet" disabled={!canWrite} onClick={() => setEditing(true)}>
                        edit
                      </button>
                    )}
                    <span className="flex-1" />
                    {space && (
                      <button
                        type="button"
                        className="os-link cursor-pointer text-[11px]"
                        onClick={() => revealRecord(space, session.did, CIRCLE_COLLECTION, currentCircle.rkey)}
                      >
                        show in folder
                      </button>
                    )}
                  </div>
                </div>
              ) : current && draft ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  {/* Card header: display name with the handle below */}
                  <div className="flex min-h-[38px] shrink-0 items-center gap-3 border-b border-line px-4 py-2">
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="min-w-0 text-[13.5px] font-semibold leading-snug text-ink [overflow-wrap:anywhere]">
                        {nameOf(current.subject)}
                      </span>
                      {!!current.nickname?.trim() && (
                        <span className="min-w-0 break-words font-mono text-[10.5px] leading-snug text-mut">
                          {breakAtDots(currentHandle ? `@${currentHandle}` : current.subject)}
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-faint">
                      {saving === "saving" ? "saving" : saving === "saved" ? "saved" : ""}
                    </span>
                  </div>

                  {canWrite && editing ? (
                    /* Edit mode: nickname and note, then remove */
                    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">
                          nickname
                        </span>
                        <LineField
                          value={draft.nickname}
                          onValue={(nickname) => setDraft({ ...draft, nickname })}
                          onBlur={flush}
                          onKeyDown={(e) => e.key === "Escape" && setError(null)}
                          aria-label="Nickname"
                          maxLength={64}
                          spellCheck={false}
                          autoFocus
                          className="os-line-input w-full"
                        />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">
                          note
                        </span>
                        <textarea
                          value={draft.note}
                          onChange={(e) => setDraft({ ...draft, note: e.target.value })}
                          onBlur={flush}
                          onKeyDown={(e) => e.key === "Escape" && setError(null)}
                          aria-label="Note"
                          maxLength={500}
                          rows={4}
                          className="os-line-input w-full resize-none leading-relaxed"
                        />
                      </div>
                      {circles.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          <span className="font-mono text-[10px] uppercase tracking-wider text-mut">
                            circles
                          </span>
                          <div className="flex flex-wrap gap-1.5">
                            {circles.map((c) => {
                              const inIt = c.members.includes(current.subject);
                              return (
                                <button
                                  key={c.rkey}
                                  type="button"
                                  aria-pressed={inIt}
                                  disabled={pendingPeople.has(`${c.rkey} ${current.subject}`)}
                                  className={`os-chip whitespace-normal text-left normal-case ${inIt ? "on" : ""}`}
                                  onClick={() => void memberChange(c.rkey, [current.subject], !inIt)}
                                >
                                  <span className="min-w-0 [overflow-wrap:anywhere]">{c.name}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                      {error && <ErrorLine text={error.text} detail={error.detail} />}
                      {error && held.has(current.rkey) && (
                        <button type="button" className="os-btn-quiet self-start" onMouseDown={(e) => e.preventDefault()} onClick={discardDraft}>
                          discard changes
                        </button>
                      )}

                      <div className="mt-auto flex flex-wrap items-center gap-2 pt-4 font-mono text-[10px]">
                        {confirmRemove ? (
                          <>
                            <span className="min-w-0 text-red [overflow-wrap:anywhere]">
                              remove {currentHandle ? breakAtDots(`@${currentHandle}`) : "this contact"}?
                            </span>
                            <button
                              type="button"
                              className="os-btn-danger !py-1"
                              disabled={removing}
                              onClick={doRemove}
                            >
                              yes
                            </button>
                            <button
                              type="button"
                              className="os-btn-quiet !py-1"
                              onClick={() => setConfirmRemove(false)}
                            >
                              no
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="cursor-pointer text-faint underline decoration-transparent underline-offset-2 hover:text-red hover:decoration-current"
                            onClick={() => setConfirmRemove(true)}
                          >
                            remove this contact
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    /* Read mode: all fields */
                    <dl className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-4 text-[12.5px]">
                      <div className="flex flex-col gap-0.5">
                        <dt className="font-mono text-[10px] uppercase tracking-wider text-mut">handle</dt>
                        <dd className="min-w-0 break-words font-mono text-ink">
                          {currentHandle ? breakAtDots(`@${currentHandle}`) : <span className="text-faint">none</span>}
                        </dd>
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <dt className="font-mono text-[10px] uppercase tracking-wider text-mut">did</dt>
                        <dd className="flex min-w-0 items-center gap-1.5">
                          <span className="identifier min-w-0 font-mono text-[11.5px] text-ink-2">
                            {current.subject}
                          </span>
                          <CopyButton value={current.subject} label="Copy DID" size={10} />
                        </dd>
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <dt className="font-mono text-[10px] uppercase tracking-wider text-mut">nickname</dt>
                        <dd className="min-w-0 break-words text-ink">
                          {current.nickname?.trim() || <span className="text-faint">none</span>}
                        </dd>
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <dt className="font-mono text-[10px] uppercase tracking-wider text-mut">note</dt>
                        <dd className="min-w-0 whitespace-pre-wrap break-words leading-relaxed text-ink">
                          {current.note?.trim() || <span className="text-faint">none</span>}
                        </dd>
                      </div>
                      {circles.length > 0 && (
                        <div className="flex flex-col gap-0.5">
                          <dt className="font-mono text-[10px] uppercase tracking-wider text-mut">circles</dt>
                          <dd className="min-w-0 break-words text-ink">
                            {theirCircles.length > 0 ? (
                              theirCircles.map((c, i) => (
                                <span key={c.rkey}>
                                  {i > 0 && ", "}
                                  <button
                                    type="button"
                                    className="os-link cursor-pointer"
                                    onClick={() => openCircle(c)}
                                  >
                                    {c.name}
                                  </button>
                                </span>
                              ))
                            ) : (
                              <span className="text-faint">none</span>
                            )}
                          </dd>
                        </div>
                      )}
                      <div className="flex flex-col gap-0.5">
                        <dt className="font-mono text-[10px] uppercase tracking-wider text-mut">added</dt>
                        <dd className="font-mono text-[11.5px] text-ink-2" title={addedAt?.toLocaleString()}>
                          {addedAt ? relativeTime(addedAt) : <span className="text-faint">unknown</span>}
                        </dd>
                      </div>
                      {error && <ErrorLine text={error.text} detail={error.detail} />}
                    </dl>
                  )}

                  <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
                    {canWrite && editing ? (
                      <button
                        type="button"
                        className="os-btn"
                        onClick={() => {
                          flush();
                          setConfirmRemove(false);
                          setEditing(false);
                        }}
                      >
                        done
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="os-btn"
                          disabled={!canWrite || messaging}
                          onClick={doMessage}
                        >
                          <ChatIcon size={11} />
                          message
                        </button>
                        <button type="button" className="os-btn-quiet" disabled={!canWrite} onClick={() => setEditing(true)}>
                          edit
                        </button>
                      </>
                    )}
                    <span className="flex-1" />
                    <a
                      className="os-link text-[11px]"
                      href={atprotoAtUrl(`at://${current.subject}`)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      inspect in taproot
                    </a>
                  </div>
                </div>
              ) : (
                <div className="flex flex-1 items-center justify-center p-6">
                  {count > 0 && <p className="text-center text-[12.5px] text-faint">Pick a contact.</p>}
                </div>
              )}
            </div>
          </div>

          {ctx.element}
          {/* Status bar */}
          <div className="flex shrink-0 items-center gap-2 border-t border-line px-3.5 py-1.5 font-mono text-[10px] text-faint">
            <span>
              {count} {count === 1 ? "contact" : "contacts"}
            </span>
            {circles.length > 0 && (
              <>
                <span>&middot;</span>
                <span>
                  {circles.length} {circles.length === 1 ? "circle" : "circles"}
                </span>
              </>
            )}
            {privacy && (
              <>
                <span>&middot;</span>
                <span>{privacy.label}</span>
              </>
            )}
          </div>
        </>
      )}
    </OsWindowFrame>
  );
}
