"use client";

/**
 * The People view in a chat window. A chat is a space owned by whoever
 * started it, and only the space authority can change membership, so only
 * the owner can add and remove people. Everyone else sees the member list
 * the host publishes, or the list of writers if there isn't one.
 */

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveHandle, resolveIdentity } from "@/lib/identity/resolve";
import { tabCompletion, useDirectoryTypeahead } from "@/lib/hooks/use-directory";
import type { SpaceAccount } from "@/lib/spaces/directory";
import { addMember, putMember, removeMember, type SpaceMember } from "@/lib/spaces/client";
import { addVerdict, membersKey, useChatMembers } from "@/lib/hooks/use-chat-members";
import { matchesContact, useContacts, type Contact } from "@/lib/spaces/contacts";
import { audienceLabel, type SpacePolicy } from "@/lib/spaces/config";
import { XrpcError } from "@/lib/spaces/errors";
import {
  dropPendingRemoval,
  memberRemovalFailed,
  notifyMemberRemoved,
  queueMemberRemoval,
  sendInvite,
} from "@/lib/spaces/live";
import { ErrorLine, failure, type Failure } from "./error-line";
import { BackIcon } from "./icons";

export function ChatPeople({
  did,
  space,
  owner,
  canManage,
  authority,
  participants,
  readers,
  published,
  nameFor,
  handleFor,
  onBack,
  onChanged,
}: {
  /** The signed-in account. */
  did: string;
  space: string;
  /** Whether the signed-in account started the chat (owns the space). */
  owner: boolean;
  canManage: boolean;
  /** The account that started the chat. */
  authority: string;
  /** Known participants other than the signed-in account. For non-owners, these are the writers. */
  participants: string[];
  /** The read policy, undefined while it loads. */
  readers: SpacePolicy | undefined;
  /** For non-owners, the member list the host publishes, if any. */
  published?: SpaceMember[];
  nameFor: (did: string) => string;
  handleFor: (did: string) => string;
  onBack: () => void;
  /** Called when membership changes, so the chat reloads its members. */
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const { contacts } = useContacts();

  // Only the authority can read the member list. Others read the copy the
  // host publishes. Without either, fall back to the chat's writers, which
  // leaves out readers who never write, so no count is shown.
  const members = useChatMembers(did, space, owner);
  // Changing members needs the owner's list, because adding writes both flags.
  const hasList = canManage && !!members.data;
  // The member list is authoritative. People who wrote and were later
  // removed aren't on it, and the owner can add them back.
  const known = owner ? members.data : published;
  // Everyone on the list is in the chat as a reader, writer or both. The
  // published list omits the owner, so add them. Members whose access the
  // host didn't report stay listed as unknown.
  const listed = !known
    ? participants
    : owner
      ? known.map((m) => m.did)
      : [authority, ...known.filter((m) => m.read || m.write || !m.flagsKnown).map((m) => m.did)];
  /** Members without write access. They can read but their messages aren't shown. */
  const silenced = new Set((known ?? []).filter((m) => m.flagsKnown && !m.write).map((m) => m.did));
  /** Members whose access the host didn't report. They can't be changed from here. */
  const unknown = new Set((known ?? []).filter((m) => !m.flagsKnown).map((m) => m.did));
  const person = (d: string) => d !== did;
  // Dedupe, since the host's list may include someone on two pages.
  const people = [
    ...new Set([
      did,
      ...listed.filter(person),
      ...(known ? [] : participants.filter((d) => person(d) && !listed.includes(d))),
    ]),
  ];

  const [value, setValue] = useState("");
  const [picked, setPicked] = useState<SpaceAccount | null>(null);
  /** A contact chosen from the list. Nothing is granted until Add. */
  const [pickedContact, setPickedContact] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<Failure | null>(null);
  /** Set when a person was added but the invite failed. */
  const [notice, setNotice] = useState<Failure | null>(null);
  const directory = useDirectoryTypeahead(value, canManage && !busy);
  const typed = value.trim().replace(/^@/, "");
  const inChat = (d: string) => people.includes(d);
  /** The handle without @, or the DID if there is no handle. */
  const handleText = (d: string) => handleFor(d).replace(/^@/, "");
  /** True if the typed text is the contact's full nickname or handle. These sort first. */
  const exact = (c: Contact) =>
    c.nickname?.trim().toLowerCase() === typed.toLowerCase() || handleText(c.subject) === typed;
  /** Enter picks a contact only by nickname. A typed handle is resolved fresh, since the cached handle may have moved. */
  const byNickname = (c: Contact) => c.nickname?.trim().toLowerCase() === typed.toLowerCase();
  const rank = (c: Contact) => (byNickname(c) ? 2 : exact(c) ? 1 : 0);
  const fromContacts =
    typed.length >= 1
      ? contacts
          .filter((c) => !inChat(c.subject))
          .filter((c) => matchesContact(c, typed, handleText(c.subject)))
          // Nickname matches first, then handle matches, so the cap never
          // drops the one Enter adds.
          .sort((a, b) => rank(b) - rank(a))
          // Dedupe contact records for the same account.
          .filter((c, i, all) => all.findIndex((o) => o.subject === c.subject) === i)
          .slice(0, 4)
      : [];
  const fromDirectory = (directory.data ?? [])
    .filter((a) => !inChat(a.did) && !fromContacts.some((c) => c.subject === a.did))
    .slice(0, 4);

  /** Who Add will add, once someone is picked from a list. */
  const staged = pickedContact ? nameFor(pickedContact) : picked?.handle === typed ? `@${picked.handle}` : null;

  const changed = () => {
    void queryClient.invalidateQueries({ queryKey: membersKey(did, space) });
    onChanged();
  };

  const add = async (who: string) => {
    if (!canManage) return;
    setBusy("add");
    setError(null);
    setNotice(null);
    try {
      const identity = who.startsWith("did:") ? { did: who } : await resolveIdentity(who, { fresh: true });
      if (!identity?.did) {
        setError({ text: `No account found for @${who}.` });
        return;
      }
      // Refetch the list before writing. It may have changed during the
      // resolve or in another session, and the write has no precondition.
      // Re-adding an existing member would restore their write flag, and
      // without the full list we could overwrite flags of a member the
      // fallback list doesn't show.
      const listedNow = (await members.refetch({ throwOnError: true })).data;
      const verdict = addVerdict(listedNow, identity.did);
      if (verdict === "no-list") {
        setError({ text: "Member list not loaded yet. Try again." });
        return;
      }
      if (verdict === "already" || inChat(identity.did)) {
        setError({ text: "Already in this chat." });
        return;
      }
      const f = await getSessionFetch(did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      await addMember(f, { space, did: identity.did, read: true, write: true });
      dropPendingRemoval(did, space, identity.did);
      // Adding a member doesn't notify them, so send an invite. The syncer
      // holds invites until the person connects, so being offline isn't an
      // error. Only a failed send is reported.
      await sendInvite(did, identity.did, space).catch((e: unknown) => {
        setNotice(failure(`Couldn't send the invite to ${nameFor(identity.did)}.`, e));
      });
      setValue("");
      setPicked(null);
      setPickedContact(null);
      changed();
    } catch (e) {
      setError(failure("Couldn't add them.", e));
    } finally {
      setBusy(null);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!typed || busy || !hasList) return;
    if (pickedContact) return add(pickedContact);
    if (picked?.handle === typed) {
      // The directory can be stale if a handle moved to another account, so
      // resolve the handle again instead of trusting the picked row.
      setBusy("add");
      const now = await resolveHandle(typed, undefined, true).catch(() => null);
      if (!now) {
        setBusy(null);
        setError({ text: `No account found for @${typed}.` });
        return;
      }
      return add(now);
    }
    if (typed.startsWith("did:")) return add(typed);
    // A leading @ always means a handle, even if a nickname matches.
    const contact = value.trim().startsWith("@") ? undefined : fromContacts.find(byNickname);
    if (contact) return add(contact.subject);
    setBusy("add");
    const resolved = await resolveHandle(typed, undefined, true).catch(() => null);
    if (!resolved) {
      setBusy(null);
      setError({ text: `No account found for @${typed}.` });
      return;
    }
    return add(resolved);
  };

  /** Silence a member (they can still read, but new messages aren't shown) or undo it. */
  const silence = async (who: string, on: boolean) => {
    if (!canManage) return;
    setBusy(who);
    setError(null);
    try {
      const f = await getSessionFetch(did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      // Only members on the list can be silenced, since the flags live on
      // their entry. Adding someone from the fallback list would grant read
      // access instead. Refetch first, because another window may have
      // removed them and writing their entry would add them back.
      const listedNow = (await members.refetch({ throwOnError: true })).data;
      if (!listedNow) {
        setError({ text: "Member list not loaded yet. Try again." });
        return;
      }
      const entry = listedNow.find((m) => m.did === who);
      if (!entry) {
        setError({ text: "No longer in this chat." });
        changed();
        return;
      }
      // Only change the write flag and keep read as it was. Skip members
      // whose flags the host didn't report.
      if (!entry.flagsKnown) {
        setError({ text: "Can't silence this member." });
        return;
      }
      await putMember(f, { space, did: who, read: entry.read, write: !on });
      changed();
    } catch (e) {
      setError(failure(on ? "Couldn't silence." : "Couldn't unsilence.", e));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (who: string) => {
    if (!canManage) return;
    setBusy(who);
    setError(null);
    // Queued before any request, so closing the tab mid-removal keeps it.
    const rev = queueMemberRemoval(did, space, who);
    try {
      const f = await getSessionFetch(did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      await removeMember(f, { space, member: who });
      void notifyMemberRemoved(did, space, who, rev);
      setConfirming(null);
      changed();
    } catch (e) {
      memberRemovalFailed(did, space, who, rev, e);
      setError(failure("Couldn't remove them.", e));
    } finally {
      setBusy(null);
    }
  };

  const count = people.length;
  const heading = !known
    ? readers === "public"
      ? "Who can write · anyone can read"
      : "Who can write"
    : !readers
      ? "People"
      : audienceLabel(count, readers);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-[38px] shrink-0 items-center gap-2 border-b border-line px-3">
        <button type="button" className="os-icon-btn" aria-label="Back to messages" onClick={onBack}>
          <BackIcon size={12} />
        </button>
        <span className="text-[12.5px] text-ink">{heading}</span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {people.map((d) => {
          const you = d === did;
          const started = d === authority;
          return (
            <div
              key={d}
              className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-line/60 px-3 py-2"
            >
              {/* basis-48 makes the actions wrap below the name on narrow panels. */}
              <div className="min-w-0 grow basis-48">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="min-w-0 text-[12.5px] text-ink [overflow-wrap:anywhere]">
                    {you ? "You" : nameFor(d)}
                  </span>
                  {started && (
                    <span className="shrink-0 font-mono text-[9.5px] uppercase tracking-wider text-faint">
                      started the chat
                    </span>
                  )}
                  {silenced.has(d) && (
                    <span className="shrink-0 font-mono text-[9.5px] uppercase tracking-wider text-amber">
                      silenced
                    </span>
                  )}
                  {unknown.has(d) && (
                    <span className="shrink-0 font-mono text-[9.5px] uppercase tracking-wider text-faint">
                      access unknown
                    </span>
                  )}
                </div>
                {!you && nameFor(d) !== handleFor(d) && (
                  <div className="identifier text-[10.5px] text-faint">{handleFor(d)}</div>
                )}
              </div>
              {canManage && !you && (
                confirming === d ? (
                  <span className="flex items-center gap-1.5 font-mono text-[10px]">
                    <span className="text-red">remove?</span>
                    <button
                      type="button"
                      className="os-btn-danger !py-0.5"
                      disabled={busy === d}
                      onClick={() => void remove(d)}
                    >
                      yes
                    </button>
                    <button type="button" className="os-btn-quiet !py-0.5" onClick={() => setConfirming(null)}>
                      no
                    </button>
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5">
                    <button
                      type="button"
                      className="os-btn-quiet !py-0.5 font-mono text-[10px]"
                      disabled={busy === d || unknown.has(d)}
                      onClick={() => void silence(d, !silenced.has(d))}
                    >
                      {silenced.has(d) ? "unsilence" : "silence"}
                    </button>
                    <button
                      type="button"
                      className="os-btn-quiet !py-0.5 font-mono text-[10px]"
                      onClick={() => setConfirming(d)}
                    >
                      remove
                    </button>
                  </span>
                )
              )}
            </div>
          );
        })}
        {owner && members.isLoading && (
          <p className="px-3 py-2 font-mono text-[10px] text-faint">checking the member list</p>
        )}
        {owner && members.error != null && (
          <ErrorLine
            className="px-3 py-2"
            {...failure("Couldn't load the member list.", members.error)}
            onRetry={() => void members.refetch()}
          />
        )}
      </div>

      {canManage && (
        <form onSubmit={submit} className="flex shrink-0 flex-col gap-1.5 border-t border-line px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <input
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setPicked(null);
                setPickedContact(null);
                setError(null);
              }}
              onKeyDown={(e) => {
                const first = tabCompletion(value, directory.current, fromDirectory);
                if (e.key === "Tab" && !e.shiftKey && first) {
                  setValue(first.handle);
                  setPicked(first);
                  setPickedContact(null);
                  e.preventDefault();
                }
              }}
              aria-label="Add someone by handle or nickname"
              placeholder="add someone by handle or nickname"
              spellCheck={false}
              autoCapitalize="none"
              disabled={busy === "add"}
              className="os-line-bare min-w-0 flex-1 py-1.5 text-[12.5px]"
            />
            <button
              type="submit"
              className="os-btn min-w-0 text-left [overflow-wrap:anywhere]"
              disabled={busy === "add" || typed.length === 0 || !hasList}
            >
              {busy === "add" ? "adding" : staged ? `add ${staged}` : "add"}
            </button>
          </div>
          {(fromContacts.length > 0 || fromDirectory.length > 0) && (
            <div className="flex flex-col">
              {fromContacts.map((c) => (
                <button
                  key={c.subject}
                  type="button"
                  className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md px-1.5 py-1 text-left hover:bg-hover disabled:opacity-50 aria-pressed:bg-accent-soft"
                  disabled={!hasList || busy === "add"}
                  aria-pressed={pickedContact === c.subject}
                  onClick={() => {
                    setValue(c.nickname?.trim() || handleText(c.subject));
                    setPicked(null);
                    setPickedContact(c.subject);
                    setError(null);
                  }}
                >
                  <span className="min-w-0 text-[11.5px] text-ink [overflow-wrap:anywhere]">
                    {nameFor(c.subject)}
                  </span>
                  {c.nickname?.trim() && (
                    <span className="identifier min-w-0 text-[10.5px] text-faint">{handleFor(c.subject)}</span>
                  )}
                  <span className="ml-auto font-mono text-[9.5px] uppercase tracking-wider text-faint">contact</span>
                </button>
              ))}
              {fromDirectory.map((a) => (
                <button
                  key={a.did}
                  type="button"
                  className="flex items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-hover disabled:opacity-50 aria-pressed:bg-accent-soft"
                  disabled={busy === "add"}
                  aria-pressed={!pickedContact && picked?.did === a.did}
                  onClick={() => {
                    setValue(a.handle);
                    setPicked(a);
                    setPickedContact(null);
                    setError(null);
                  }}
                >
                  {a.avatar ? (
                    <img src={a.avatar} alt="" className="size-4 shrink-0 rounded-full" />
                  ) : (
                    <span className="size-4 shrink-0 rounded-full bg-line" aria-hidden />
                  )}
                  {/* Handle and name wrap next to the avatar. */}
                  <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="identifier min-w-0 text-[11px] text-ink-2">@{a.handle}</span>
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
          {notice && !error && <ErrorLine text={notice.text} detail={notice.detail} />}
          {error && <ErrorLine text={error.text} detail={error.detail} />}
        </form>
      )}
    </div>
  );
}
