"use client";

/**
 * Creating a shared calendar, list or folder, and the People panel for an
 * existing one. Only the creator can change the member list. Everyone else
 * can view it and leave. Picking a circle copies its members.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { resolveHandle } from "@/lib/identity/resolve";
import { useDirectoryTypeahead } from "@/lib/hooks/use-directory";
import { useActiveSession } from "@/stores/auth";
import { sessionCanManage, sessionCanWrite } from "@/lib/spaces/scopes";
import { useSpaceConfig } from "@/lib/hooks/use-home-privacy";
import { useResolvedHandles } from "@/lib/hooks/use-spaces";
import { useCircles } from "@/lib/spaces/circles";
import { matchesContact, useContacts, type Contact } from "@/lib/spaces/contacts";
import { audienceLabel } from "@/lib/spaces/config";
import {
  cleanName,
  addPeople,
  createShared,
  endShared,
  KIND_NOUN,
  leaveShared,
  listPeople,
  MAX_NAME_GRAPHEMES,
  removePerson,
  renameShared,
  inviteAgain,
  type SharedKind,
  type SharedView,
} from "@/lib/spaces/shared";
import { CloseIcon } from "./icons";
import { CopyButton } from "./copy-button";
import { ErrorLine, failure, type Failure } from "./error-line";
import { LineField } from "./line-field";
import { breakAtDots } from "./registry";
import { isDid, linkPath } from "@/lib/spaces/uri";

/** Display name: contact nickname, else @handle, else DID. */
export function usePersonNames(dids: string[]) {
  const handles = useResolvedHandles(dids);
  const { contacts } = useContacts();
  const handleFor = (did: string) => {
    const h = handles.data?.[did];
    return h && h !== did ? `@${h}` : did;
  };
  const nameFor = (did: string) => contacts.find((c) => c.subject === did)?.nickname?.trim() || handleFor(did);
  return { nameFor, handleFor };
}

/**
 * Label for a shared space in menus and toolbars. Spaces made by others
 * include the owner, since the owner picks the name and it could otherwise
 * look like one of yours (even "My calendar").
 */
export function useSharedLabels(views: SharedView[], me: string | undefined) {
  const { nameFor } = usePersonNames(views.map((v) => v.mount.owner).filter((o) => o !== me));
  return (view: SharedView) => (view.mount.owner === me ? view.name : `${view.name} · ${nameFor(view.mount.owner)}`);
}

/**
 * Picked people as chips, plus a field to add more. Contacts and circles
 * match as you type, and a handle resolves on Enter.
 */
export function PeoplePicker({
  did,
  picked,
  onChange,
  already = [],
  disabled,
  circlesBeforeTyping = true,
}: {
  did: string;
  picked: string[];
  onChange: (next: string[]) => void;
  /** People already in the space, so they aren't offered. */
  already?: string[];
  disabled?: boolean;
  /** Show circles when the field is empty. Otherwise only after typing. */
  circlesBeforeTyping?: boolean;
}) {
  // Contacts and circles load together from the home space, so they share one error.
  const { contacts, error: homeError, refresh: refreshHome } = useContacts();
  const { circles } = useCircles();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const typed = value.trim().replace(/^@/, "");
  const taken = new Set([did, ...already, ...picked]);
  const { nameFor, handleFor } = usePersonNames([...picked, ...already, ...contacts.map((c) => c.subject)]);

  /** Contact that exactly matches by nickname or handle. These sort first. */
  const exact = (c: Contact) =>
    c.nickname?.trim().toLowerCase() === typed.toLowerCase() || handleFor(c.subject).replace(/^@/, "") === typed;
  /** Enter picks a contact only by nickname. A typed handle is resolved fresh, since the cached handle may have moved. */
  const byNickname = (c: Contact) => c.nickname?.trim().toLowerCase() === typed.toLowerCase();
  const rank = (c: Contact) => (byNickname(c) ? 2 : exact(c) ? 1 : 0);
  const fromContacts =
    typed.length >= 1
      ? contacts
          .filter((c) => !taken.has(c.subject))
          .filter((c) => matchesContact(c, typed, handleFor(c.subject).replace(/^@/, "")))
          // Nickname matches first, then handle matches, so the cap can't
          // drop the one Enter adds.
          .sort((a, b) => rank(b) - rank(a))
          // One row per account, keeping the best-ranked contact record.
          .filter((c, i, all) => all.findIndex((x) => x.subject === c.subject) === i)
          .slice(0, 4)
      : [];
  const fromCircles = circles
    .filter((c) => c.members.some((m) => !taken.has(m)))
    .filter((c) => (typed ? c.name.toLowerCase().includes(typed.toLowerCase()) : circlesBeforeTyping))
    .slice(0, 6);
  // The directory is an external service. Only query it for handle-like
  // input or when nothing local matches, so nicknames and circle names
  // aren't sent to it.
  const looksLikeHandle = value.trim().startsWith("@") || typed.includes(".");
  const directory = useDirectoryTypeahead(
    value,
    !disabled && (looksLikeHandle || (fromContacts.length === 0 && fromCircles.length === 0)),
  );
  const fromDirectory = (directory.data ?? [])
    .filter((a) => !taken.has(a.did) && !fromContacts.some((c) => c.subject === a.did))
    .slice(0, 4);

  const add = (who: string[]) => {
    const next = [...picked];
    for (const w of who) if (!taken.has(w) && !next.includes(w)) next.push(w);
    onChange(next);
    setValue("");
    setError(null);
  };

  /** Resolves a handle without the cache, so the account it points to now gets access. */
  const addHandle = async (handle: string) => {
    setResolving(true);
    try {
      const resolved = await resolveHandle(handle, undefined, true).catch(() => null);
      if (!resolved) setError(`No account found for @${handle}.`);
      else if (taken.has(resolved)) setError(resolved === did ? "That's you." : `${nameFor(resolved)} is in already.`);
      else add([resolved]);
    } finally {
      setResolving(false);
    }
  };

  const submit = async () => {
    if (!typed || resolving || disabled) return;
    if (typed.startsWith("did:")) {
      if (!isDid(typed)) {
        setError("Not a valid DID.");
        return;
      }
      return add([typed]);
    }
    // A leading @ always means a handle, even if a nickname or circle has the same name.
    if (value.trim().startsWith("@")) return addHandle(typed);
    const contact = fromContacts.find(byNickname);
    if (contact) return add([contact.subject]);
    const circle = fromCircles.find((c) => c.name.toLowerCase() === typed.toLowerCase());
    if (circle) return add(circle.members.filter((m) => !taken.has(m)));
    return addHandle(typed);
  };

  // Lock picks during a handle lookup, since the lookup adds to the picks it
  // started with, and while the sheet's action runs.
  const locked = !!disabled || resolving;

  return (
    <div className="flex flex-col gap-1.5">
      {picked.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {picked.map((p) => (
            <span key={p} className="os-chip flex min-w-0 items-center gap-1 !pr-1">
              <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{breakAtDots(nameFor(p))}</span>
              <button
                type="button"
                className="os-icon-btn !size-4"
                aria-label={`Remove ${nameFor(p)}`}
                disabled={locked}
                onClick={() => onChange(picked.filter((x) => x !== p))}
              >
                <CloseIcon size={7} strokeWidth={3} />
              </button>
            </span>
          ))}
        </div>
      )}
      <input
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
        aria-label="Add someone by handle, nickname or circle"
        placeholder="add people by handle, nickname or circle"
        spellCheck={false}
        autoCapitalize="none"
        // Read only during a lookup instead of disabled, which would lose the caret.
        readOnly={resolving}
        disabled={!!disabled}
        className="os-line-input w-full"
      />
      {(fromCircles.length > 0 || fromContacts.length > 0 || fromDirectory.length > 0) && (
        <div className="flex flex-col">
          {fromCircles.map((c) => {
            const fresh = c.members.filter((m) => !taken.has(m));
            return (
              <button
                key={c.rkey}
                type="button"
                disabled={locked}
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md px-1.5 py-1 text-left enabled:hover:bg-hover disabled:opacity-45"
                onClick={() => add(fresh)}
              >
                <span className="min-w-0 text-[11.5px] text-ink [overflow-wrap:anywhere]">{c.name}</span>
                <span className="font-mono text-[10px] text-faint">
                  {fresh.length === c.members.length ? `${c.members.length}` : `${fresh.length} more`}{" "}
                  {(fresh.length === c.members.length ? c.members.length : fresh.length) === 1 ? "person" : "people"}
                </span>
                <span className="ml-auto font-mono text-[9.5px] uppercase tracking-wider text-faint">circle</span>
              </button>
            );
          })}
          {fromContacts.map((c) => (
            <button
              key={c.subject}
              type="button"
              disabled={locked}
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md px-1.5 py-1 text-left enabled:hover:bg-hover disabled:opacity-45"
              onClick={() => add([c.subject])}
            >
              <span className="min-w-0 text-[11.5px] text-ink [overflow-wrap:anywhere]">{breakAtDots(nameFor(c.subject))}</span>
              <span className="ml-auto font-mono text-[9.5px] uppercase tracking-wider text-faint">contact</span>
            </button>
          ))}
          {fromDirectory.map((a) => (
            <button
              key={a.did}
              type="button"
              disabled={locked}
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md px-1.5 py-1 text-left enabled:hover:bg-hover disabled:opacity-45"
              // Resolve the handle, since the directory may be out of date.
              onClick={() => void addHandle(a.handle)}
            >
              <span className="min-w-0 font-mono text-[11px] text-ink-2 [overflow-wrap:anywhere]">
                {breakAtDots(`@${a.handle}`)}
              </span>
              {a.displayName && (
                <span className="min-w-0 text-[11px] text-faint [overflow-wrap:anywhere]">{a.displayName}</span>
              )}
            </button>
          ))}
        </div>
      )}
      {error && <p className="font-mono text-[10.5px] text-red [overflow-wrap:anywhere]">{error}</p>}
      {homeError != null && (
        <ErrorLine {...failure("Couldn't read all your contacts and circles.", homeError)} onRetry={refreshHome} />
      )}
    </div>
  );
}

/** Focusable elements in a sheet, in order. */
function focusablesIn(el: HTMLElement): HTMLElement[] {
  return Array.from(
    el.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((n) => n.offsetParent !== null || n === document.activeElement);
}

/**
 * A panel over a window's contents, closed by its button or Escape. It
 * stays open while its action runs so the result can show.
 */
export function Sheet({
  label,
  onClose,
  busy = false,
  children,
}: {
  label: string;
  onClose: () => void;
  busy?: boolean;
  children: React.ReactNode;
}) {
  // Move focus into the sheet, trap it there, and restore it on close. The
  // opener is read during the first render, since a field may take focus
  // before the first effect runs.
  const panel = useRef<HTMLDivElement>(null);
  const [opener] = useState(() => (typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null)));
  useEffect(() => {
    const el = panel.current;
    if (el && !el.contains(document.activeElement)) (focusablesIn(el)[0] ?? el).focus();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, [opener]);
  // The sheet covers one window, so only keys inside it close it or move focus.
  const keepFocus = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && !busy && !e.defaultPrevented) {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab" || !panel.current) return;
    const items = focusablesIn(panel.current);
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className="absolute inset-0 z-20 flex items-start justify-center overflow-y-auto p-4 pt-10"
      style={{ background: "var(--scrim)" }}
      role="dialog"
      aria-label={label}
      onClick={busy ? undefined : onClose}
    >
      <div
        ref={panel}
        tabIndex={-1}
        className="os-window w-full max-w-md outline-none"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={keepFocus}
      >
        <div className="os-titlebar !cursor-default">
          <button type="button" className="os-wbtn" aria-label="Close" disabled={busy} onClick={onClose}>
            <CloseIcon size={7} strokeWidth={3} />
          </button>
          <span className="min-w-0 text-[12px] font-semibold text-ink [overflow-wrap:anywhere]">{label}</span>
        </div>
        <div className="flex flex-col gap-3 p-4">{children}</div>
      </div>
    </div>
  );
}

/** Placeholder for the name field, per kind. */
const NAME_EXAMPLE: Record<SharedKind, string> = { calendar: "Family", list: "Groceries", folder: "Photos" };

/** What a removed person had added to the space. */
const THEIR_ITEMS: Record<SharedKind, string> = { calendar: "Their events", list: "Their tasks", folder: "Their files" };

/** Creates a shared calendar, list or folder with a name and people. */
export function NewSharedSheet({
  did,
  kind,
  onClose,
  onCreated,
}: {
  did: string;
  kind: SharedKind;
  onClose: () => void;
  onCreated: (space: string, name: string) => void;
}) {
  const session = useActiveSession();
  const canCreate = session?.did === did && sessionCanManage(session) && sessionCanWrite(session);
  const [name, setName] = useState("");
  const [people, setPeople] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  /** Set when created but some invites failed, so the sheet can say so before closing. */
  const [made, setMade] = useState<{ space: string; notInvited: string[] } | null>(null);
  const { nameFor } = usePersonNames(made?.notInvited ?? []);
  const noun = KIND_NOUN[kind];

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    // Same check as the button, since Enter submits even when it's disabled.
    if (!canCreate || busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const out = await createShared(did, kind, name, people);
      // People can't list spaces they were added to, so anyone the invite
      // missed needs the link from the sharer.
      if (out.notInvited.length > 0) setMade(out);
      else onCreated(out.space, cleanName(name));
    } catch (err) {
      setError(failure(`Couldn't make the ${noun}.`, err));
    } finally {
      setBusy(false);
    }
  };

  if (made) {
    const link = typeof window === "undefined" ? made.space : `${window.location.origin}${linkPath(made.space)}`;
    return (
      <Sheet label={`New shared ${noun}`} onClose={() => onCreated(made.space, cleanName(name))}>
        <p className="text-[12.5px] leading-relaxed text-ink [overflow-wrap:anywhere]">
          Created. Couldn't invite {breakAtDots(made.notInvited.map(nameFor).join(", "))}. Send them the link.
        </p>
        <div className="flex items-center gap-1.5">
          <span className="identifier min-w-0 flex-1 text-[10.5px] text-ink-2">{link}</span>
          <CopyButton value={link} label="Copy link" />
        </div>
        <div className="flex justify-end">
          <button type="button" className="os-btn" onClick={() => onCreated(made.space, cleanName(name))}>
            done
          </button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet label={`New shared ${noun}`} onClose={onClose} busy={busy}>
      <form onSubmit={create} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="os-glabel">name</span>
          <LineField
            value={name}
            onValue={setName}
            readOnly={!canCreate}
            placeholder={NAME_EXAMPLE[kind]}
            maxLength={MAX_NAME_GRAPHEMES * 4}
            autoFocus
            className="os-line-input w-full"
          />
        </label>
        <div className="flex flex-col gap-1">
          <span className="os-glabel">people</span>
          <PeoplePicker did={did} picked={people} onChange={setPeople} disabled={!canCreate || busy} />
        </div>
        {error && <ErrorLine text={error.text} detail={error.detail} />}
        <div className="flex items-center justify-end gap-2">
          <button type="button" className="os-btn-quiet" disabled={busy} onClick={onClose}>
            cancel
          </button>
          <button type="submit" className="os-btn" disabled={!canCreate || busy || !name.trim()}>
            {busy ? "making" : people.length === 0 ? `make ${noun}` : `share with ${people.length}`}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/**
 * A shared space's name and people. The owner can rename, add, remove and
 * delete it for everyone. Others can see who is in it and leave.
 */
export function SharedPeopleSheet({
  did,
  kind,
  space,
  owner,
  name,
  onClose,
  onGone,
  onChanged,
}: {
  did: string;
  kind: SharedKind;
  space: string;
  owner: string;
  name: string;
  onClose: () => void;
  /** Called after the space is deleted or left. */
  onGone: () => void;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const mine = owner === did;
  const session = useActiveSession();
  const canWrite = session?.did === did && sessionCanWrite(session);
  const canManage = mine && session?.did === did && sessionCanManage(session);
  const canLeaveOrDelete = canWrite && (!mine || canManage);
  const noun = KIND_NOUN[kind];
  const peopleKey = ["shared-people", did, space, canManage] as const;
  const people = useQuery({
    queryKey: peopleKey,
    enabled: session?.did === did,
    queryFn: () => listPeople(did, space, canManage),
    retry: false,
  });
  const listed = useMemo(() => people.data?.people ?? [...new Set([did, owner])], [people.data, did, owner]);
  // Read access comes from the policy, which only the owner can fetch.
  const config = useSpaceConfig(did, space, mine);
  const readers = !mine || config.isError ? "unknown" : config.data?.policy;
  const [draftName, setDraftName] = useState(name);
  // An unedited name follows the space's name, which may load after the sheet opens.
  const shownName = useRef(name);
  useEffect(() => {
    // Read the ref first, since React may run the updater later.
    const prev = shownName.current;
    shownName.current = name;
    setDraftName((d) => (d === prev ? name : d));
  }, [name]);
  const [adding, setAdding] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"end" | "leave" | string | null>(null);
  const [error, setError] = useState<Failure | null>(null);
  /** Who was invited or missed. Stored as DIDs so names that resolve later are used. */
  const [notice, setNotice] = useState<{ sent: string } | { missed: string[] } | null>(null);
  const { nameFor, handleFor } = usePersonNames(
    notice && "missed" in notice ? [...listed, ...notice.missed] : listed,
  );
  const link = typeof window === "undefined" ? space : `${window.location.origin}${linkPath(space)}`;

  /** Runs one change. `failed` is the error text if it throws. */
  const run = async (tag: string, failed: string, work: () => Promise<void>) => {
    if (!canWrite && !canManage) return;
    setBusy(tag);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (e) {
      setError(failure(failed, e));
    } finally {
      setBusy(null);
    }
  };
  const reread = () => {
    void queryClient.invalidateQueries({ queryKey: peopleKey });
    onChanged();
  };

  return (
    <Sheet label={`${name}: people`} onClose={onClose} busy={busy !== null}>
      {mine && canWrite ? (
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            // Same check as the button, since Enter submits even when it's disabled.
            if (busy !== null || !draftName.trim() || draftName.trim() === name) return;
            void run("rename", `Couldn't rename this ${noun}.`, async () => {
              await renameShared(did, space, draftName);
              onChanged();
            });
          }}
        >
          <label className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="os-glabel">name</span>
            <LineField value={draftName} onValue={setDraftName} className="os-line-input w-full" />
          </label>
          <button type="submit" className="os-btn-quiet" disabled={busy !== null || !draftName.trim() || draftName.trim() === name}>
            rename
          </button>
        </form>
      ) : null}

      <div className="flex flex-col">
        {/* Count only from a loaded member list (the owner's or the host's published one).
            The placeholder list while loading or after an error isn't accurate, and without
            a published list a member only sees who has added something. */}
        <span className="os-glabel pb-1">
          {!people.data || !readers
            ? "people"
            : !people.data.fromMemberList
              ? "added something"
              : audienceLabel(listed.length, readers)}
        </span>
        {people.isLoading && <p className="font-mono text-[10px] text-faint">loading people</p>}
        {people.error != null && (
          <ErrorLine
            {...failure(`Couldn't load the people in this ${noun}.`, people.error)}
            onRetry={() => void people.refetch()}
          />
        )}
        {listed.map((p) => (
          // Actions wrap below the name when there isn't room beside it.
          <div key={p} className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 border-b border-line/60 py-1.5">
            <div className="min-w-0 flex-1 basis-40">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="min-w-0 text-[12.5px] text-ink [overflow-wrap:anywhere]">
                  {p === did ? "You" : breakAtDots(nameFor(p))}
                </span>
                {p === owner && (
                  <span className="shrink-0 font-mono text-[9.5px] uppercase tracking-wider text-faint">owner</span>
                )}
              </div>
              {p !== did && nameFor(p) !== handleFor(p) && (
                <div className="font-mono text-[10.5px] text-faint [overflow-wrap:anywhere]">{breakAtDots(handleFor(p))}</div>
              )}
            </div>
            {canManage && p !== did &&
              (confirm === p ? (
                <span className="flex flex-wrap items-center justify-end gap-1.5 font-mono text-[10px]">
                  <span className="text-red">
                    remove? {THEIR_ITEMS[kind]} stop showing.
                  </span>
                  <button
                    type="button"
                    className="os-btn-danger !py-0.5"
                    disabled={busy === p}
                    onClick={() =>
                      void run(p, "Couldn't remove them.", async () => {
                        await removePerson(did, space, p);
                        setConfirm(null);
                        reread();
                      })
                    }
                  >
                    yes
                  </button>
                  <button type="button" className="os-btn-quiet !py-0.5" onClick={() => setConfirm(null)}>
                    no
                  </button>
                </span>
              ) : (
                <span className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className="os-btn-quiet !py-0.5 font-mono text-[10px]"
                    disabled={busy === `invite ${p}`}
                    onClick={() =>
                      void run(`invite ${p}`, "Couldn't send the invite.", async () => {
                        await inviteAgain(did, space, p);
                        setNotice({ sent: p });
                      })
                    }
                  >
                    invite again
                  </button>
                  <button type="button" className="os-btn-quiet !py-0.5 font-mono text-[10px]" onClick={() => setConfirm(p)}>
                    remove
                  </button>
                </span>
              ))}
          </div>
        ))}
      </div>

      {canManage && (
        <div className="flex flex-col gap-1.5">
          <span className="os-glabel">add people</span>
          {/* Disabled until the member list loads, or existing members could be
              added again with write access and re-invited. */}
          <PeoplePicker
            did={did}
            picked={adding}
            onChange={setAdding}
            already={people.data?.people ?? listed}
            disabled={busy !== null || !people.data}
          />
          {adding.length > 0 && (
            <div className="flex justify-end">
              <button
                type="button"
                className="os-btn"
                disabled={busy !== null || !people.data}
                onClick={() =>
                  void run("add", "Couldn't add them.", async () => {
                    const members = new Set(people.data?.people ?? []);
                    const out = await addPeople(did, space, adding.filter((p) => !members.has(p)));
                    // Keep people who weren't added picked, so they can be retried.
                    setAdding(out.notAdded);
                    reread();
                    // Both can happen: people added before a failure may also have missed the invite.
                    if (out.notAdded.length > 0) {
                      setError(failure(`Couldn't add ${out.notAdded.map(nameFor).join(", ")}.`, out.stopped));
                    }
                    if (out.notInvited.length > 0) setNotice({ missed: out.notInvited });
                  })
                }
              >
                {busy === "add" ? "adding" : `add ${adding.length}`}
              </button>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col gap-1">
        <span className="os-glabel">link</span>
        <div className="flex items-center gap-1.5">
          <span className="identifier min-w-0 flex-1 text-[10.5px] text-ink-2">{link}</span>
          <CopyButton value={link} label="Copy link" />
        </div>
      </div>

      {notice && (
        <p className="font-mono text-[10px] text-faint [overflow-wrap:anywhere]">
          {"sent" in notice
            ? `Invite sent to ${nameFor(notice.sent)}.`
            : `Added. Couldn't invite ${notice.missed.map(nameFor).join(", ")}. Send them the link.`}
        </p>
      )}
      {error && <ErrorLine text={error.text} detail={error.detail} />}

      {canLeaveOrDelete && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3 font-mono text-[10px]">
          {confirm === "end" || confirm === "leave" ? (
            <>
              <span className="text-red">
                {confirm === "end"
                  ? `delete this ${noun} for everyone?`
                  : `leave? Everything you added is deleted.`}
              </span>
              <button
                type="button"
                className="os-btn-danger !py-1"
                disabled={busy !== null}
                onClick={() =>
                  void run(confirm, confirm === "end" ? `Couldn't delete this ${noun}.` : `Couldn't leave this ${noun}.`, async () => {
                    if (confirm === "end") await endShared(did, space);
                    else await leaveShared(did, space);
                    onGone();
                  })
                }
              >
                yes
              </button>
              <button type="button" className="os-btn-quiet !py-1" onClick={() => setConfirm(null)}>
                no
              </button>
            </>
          ) : (
            <button
              type="button"
              className="cursor-pointer text-faint underline decoration-transparent underline-offset-2 hover:text-red hover:decoration-current"
              onClick={() => setConfirm(mine ? "end" : "leave")}
            >
              {mine ? `delete this ${noun}` : `leave this ${noun}`}
            </button>
          )}
        </div>
      )}
    </Sheet>
  );
}
