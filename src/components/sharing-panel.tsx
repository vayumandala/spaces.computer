"use client";

/**
 * Owner sharing panel for member-list spaces: who can read and write. The
 * member list is stored on the host. Adding a member also sends an invite
 * through the syncer, saved on their side as a computer.spaces.invitation
 * record. Read and write flags are set on add and can be changed per member.
 */

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { addMember, putMember, removeMember, type RepoRef } from "@/lib/spaces/client";
import { membersKey, useChatMembers } from "@/lib/hooks/use-chat-members";
import { tabCompletion, useDirectoryTypeahead } from "@/lib/hooks/use-directory";
import type { SpaceMember } from "@/lib/spaces/client";
import { resolveIdentity } from "@/lib/identity/resolve";
import {
  dropPendingRemoval,
  memberRemovalFailed,
  notifyMemberRemoved,
  queueMemberRemoval,
  sendInvite,
} from "@/lib/spaces/live";
import { invitationKindOf } from "@/lib/spaces/invitations";
import { XrpcError } from "@/lib/spaces/errors";
import { useResolvedHandles } from "@/lib/hooks/use-spaces";
import { breakAtDots } from "./registry";
import { ErrorLine, failure, type Failure } from "./error-line";
import { BackIcon } from "./icons";

export function SharingPanel({
  spaceUri,
  repos,
  owner,
  onBack,
}: {
  spaceUri: string;
  repos: RepoRef[];
  /** Whether the signed-in account is the authority, compared by resolved DID. */
  owner: boolean;
  onBack: () => void;
}) {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const [addValue, setAddValue] = useState("");
  // Shared typeahead. Ignores results for text no longer in the field.
  const suggestions = useDirectoryTypeahead(addValue);
  const [pending, setPending] = useState<string | null>(null);
  /**
   * The last failure, with the host's message as detail. `add` marks a
   * failed add, which relates to the text in the field.
   */
  const [error, setError] = useState<(Failure & { add?: true }) | null>(null);
  /** A non-blocking message for the user. */
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  /** Updates the add field and clears messages about the old text. */
  const editAdd = (value: string) => {
    setAddValue(value);
    setNotice(null);
    setError((err) => (err?.add ? null : err));
  };

  // Same query key as the chat window and People view, so all three share
  // one cache entry.
  const members = useChatMembers(session?.did ?? null, spaceUri, owner);

  const handles = useResolvedHandles((members.data ?? []).map((m) => m.did));
  const writerSet = new Set(repos.map((r) => r.did));
  // The host can list a member twice (across pages), so dedupe.
  const listed = members.data ?? [];
  const people = listed.filter((m, i) => listed.findIndex((o) => o.did === m.did) === i);
  /** Read-only members, whose writes aren't tracked. */
  const [readOnly, setReadOnly] = useState(false);
  const written = people.filter((m) => writerSet.has(m.did)).length;

  // Writers and listings come from other queries, and adding or removing a
  // member changes both.
  const refresh = () =>
    queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "members" && q.queryKey[2] === spaceUri) ||
        (q.queryKey[0] === "space-access" && q.queryKey[2] === spaceUri) ||
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === spaceUri),
    });

  const doAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = addValue.trim().replace(/^@/, "");
    if (!value || !session) return;
    setPending("add");
    setError(null);
    setNotice(null);
    try {
      const identity = await resolveIdentity(value, { fresh: true });
      if (!identity?.did) {
        setError({ text: `Couldn't find "${value}".`, add: true });
        return;
      }
      // Re-read, since another session may have added them since the list
      // loaded, and the write has no precondition.
      const listedNow = (await members.refetch({ throwOnError: true })).data;
      if (!listedNow) {
        setError({ text: "Member list not loaded yet. Try again.", add: true });
        return;
      }
      if (listedNow.some((m) => m.did === identity.did)) {
        setNotice("Already a member.");
        return;
      }
      const f = await getSessionFetch(session.did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      await addMember(f, { space: spaceUri, did: identity.did, read: true, write: !readOnly });
      dropPendingRemoval(session.did, spaceUri, identity.did);
      // Send an invite so the space shows up for them without a link. The
      // protocol doesn't notify their PDS of membership. Skipped for home
      // spaces, which Invites doesn't show.
      if (invitationKindOf(spaceUri)) {
        // The member is added either way. Only the invite can fail.
        await sendInvite(session.did, identity.did, spaceUri).catch(() => {
          setNotice("Added. Couldn't send the invite.");
        });
      }
      setAddValue("");
      await refresh();
    } catch (err) {
      setError({ ...failure("Couldn't add them.", err), add: true });
    } finally {
      setPending(null);
    }
  };

  /** Changes a member's flags. Both are written together, and an omitted flag keeps its current value. */
  const doFlags = async (did: string, change: { read?: boolean; write?: boolean }) => {
    if (!session) return;
    // Both flags are written together, so if the host didn't report them
    // the write would have to guess the unchanged one.
    setPending(did);
    setError(null);
    try {
      // Re-read first, since another window may have removed them and
      // writing their entry would add them back.
      const listedNow = (await members.refetch({ throwOnError: true })).data;
      const entry = listedNow?.find((m) => m.did === did);
      if (!listedNow) {
        setError({ text: "Member list not loaded yet. Try again." });
        return;
      }
      if (!entry) {
        setError({ text: "No longer a member." });
        await refresh();
        return;
      }
      if (!entry.flagsKnown) {
        setError({ text: "Couldn't change access. Remove and add them again." });
        return;
      }
      const f = await getSessionFetch(session.did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      await putMember(f, {
        space: spaceUri,
        did,
        read: change.read ?? entry.read,
        write: change.write ?? entry.write,
      });
      await refresh();
    } catch (err) {
      setError(failure("Couldn't change access.", err));
    } finally {
      setPending(null);
    }
  };

  const doRemove = async (did: string) => {
    if (!session) return;
    setPending(did);
    setError(null);
    // Queued before any request, so closing the tab mid-removal keeps it.
    const rev = queueMemberRemoval(session.did, spaceUri, did);
    let removed = false;
    try {
      const f = await getSessionFetch(session.did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      await removeMember(f, { space: spaceUri, member: did });
      removed = true;
      void notifyMemberRemoved(session.did, spaceUri, did, rev);
      setConfirming(null);
      await refresh();
    } catch (err) {
      if (!removed) memberRemovalFailed(session.did, spaceUri, did, rev, err);
      setError(failure("Couldn't remove them.", err));
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2.5 border-b border-line px-3.5 py-2">
        <button type="button" className="os-icon-btn" aria-label="Back to folders" onClick={onBack}>
          <BackIcon size={14} />
        </button>
        <span className="os-glabel flex-1">sharing</span>
        {members.data && (
          <span className="font-mono text-[10px] text-faint">
            {written} of {people.length} have written
          </span>
        )}
      </div>

      <form onSubmit={doAdd} className="flex flex-col gap-1.5 border-b border-line px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <input
            value={addValue}
            onChange={(e) => editAdd(e.target.value)}
            onKeyDown={(e) => {
              const first = tabCompletion(addValue, suggestions.current, suggestions.data);
              // Tab completes and Shift+Tab navigates back.
              if (e.key === "Tab" && !e.shiftKey && first) {
                editAdd(first.handle);
                e.preventDefault();
              }
            }}
            aria-label="Add a member by handle"
            placeholder="add a member by handle"
            spellCheck={false}
            autoCapitalize="none"
            className="os-line-input min-w-0 flex-1"
          />
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 font-mono text-[10px] text-mut">
            <input
              type="checkbox"
              checked={readOnly}
              onChange={(e) => setReadOnly(e.target.checked)}
              className="accent-accent"
            />
            read only
          </label>
          <button
            type="submit"
            className="os-btn"
            disabled={pending === "add" || addValue.trim().length === 0}
          >
            add
          </button>
        </div>
        {suggestions.data && suggestions.data.length > 0 && (
          /* spaces accounts from the spaces directory, one per row */
          <div className="flex flex-col">
            {suggestions.data.slice(0, 6).map((a) => (
              <button
                key={a.did}
                type="button"
                className="flex items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-hover"
                onClick={() => editAdd(a.handle)}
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
      </form>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {members.isLoading &&
          [0, 1, 2].map((i) => (
            <div key={i} className="mx-4 my-3 h-4 animate-pulse rounded bg-panel" />
          ))}
        {members.isError && (
          <ErrorLine
            className="px-4 py-3"
            {...failure("Couldn't load the members.", members.error)}
            onRetry={() => void members.refetch()}
          />
        )}
        {members.data?.length === 0 && (
          <p className="px-4 py-3 text-[13px] text-mut">
            No members yet.
          </p>
        )}
        {people.map((m) => (
          /* Actions wrap below the name when the row is too narrow. */
          <div
            key={m.did}
            className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-line/60 px-4 py-2.5"
          >
            <span className="flex min-w-0 flex-auto items-center gap-2.5">
              <span
                className={`size-1.5 shrink-0 rounded-full ${writerSet.has(m.did) ? "bg-green" : "bg-line-strong"}`}
                title={writerSet.has(m.did) ? "has written" : "hasn't written yet"}
                aria-hidden
              />
              <span className="min-w-0 font-mono text-[11.5px] text-ink-2 [overflow-wrap:anywhere]">
                {breakAtDots(
                  handles.data?.[m.did] && handles.data[m.did] !== m.did
                    ? `@${handles.data[m.did]}`
                    : m.did,
                )}
                {(!m.write || !m.read || !m.flagsKnown) && (
                  <span className="ml-2 font-mono text-[9.5px] uppercase tracking-wider text-faint">
                    {!m.flagsKnown ? "access unknown" : !m.read && !m.write ? "no access" : !m.read ? "writes only" : "read only"}
                  </span>
                )}
              </span>
            </span>
            <span className="flex flex-wrap items-center gap-2 pl-4">
              {confirming === m.did ? (
                <>
                  <span className="font-mono text-[10px] text-red">remove?</span>
                  <button
                    type="button"
                    className="os-btn-danger"
                    disabled={pending === m.did}
                    onClick={() => doRemove(m.did)}
                  >
                    yes
                  </button>
                  <button
                    type="button"
                    className="os-btn-quiet"
                    onClick={() => setConfirming(null)}
                  >
                    no
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="os-btn-quiet"
                    disabled={pending === m.did || !m.flagsKnown}
                    title={!m.flagsKnown ? "Remove and add them again to set access." : undefined}
                    onClick={() => void (m.read ? doFlags(m.did, { write: !m.write }) : doFlags(m.did, { read: true }))}
                  >
                    {!m.read ? "let them read" : m.write ? "make read only" : "let them write"}
                  </button>
                  <button
                    type="button"
                    className="os-btn-quiet"
                    onClick={() => setConfirming(m.did)}
                  >
                    remove
                  </button>
                </>
              )}
            </span>
          </div>
        ))}
      </div>

      {notice && !error && (
        <p className="border-t border-line px-4 py-2 text-[12px] text-faint">{notice}</p>
      )}
      {error && (
        <ErrorLine className="border-t border-line px-4 py-2" text={error.text} detail={error.detail} />
      )}
    </div>
  );
}
