"use client";

/**
 * Lists pending invites to chats, shared calendars, lists and folders. Each
 * is a computer.spaces.invitation record in your home space. The space's
 * host is contacted only on accept.
 */

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession, useAuthStore } from "@/stores/auth";
import { useInvites, type Invite } from "@/stores/invites";
import { useWindows, type OsWin } from "@/stores/windows";
import { acceptInvite, dismissUncheckedInvite, ignoreInvite, settleCopies } from "@/lib/hooks/use-invites";
import { invitationKindOf, nameableUnasked, useInvitations, type InvitationKind } from "@/lib/spaces/invitations";
import { parseAtIdentifier } from "@/lib/spaces/uri";
import { useContacts } from "@/lib/spaces/contacts";
import { ignoreAccount, mayReach, usePreferences } from "@/lib/spaces/preferences";
import { sessionCanWrite } from "@/lib/spaces/scopes";
import { relativeTime } from "@/lib/spaces/tid";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { usePersonNames } from "./share-sheet";
import { InviteIcon } from "./icons";
import { ErrorLine, failure, type Failure } from "./error-line";
import { breakAtDots } from "./registry";

const WHAT: Record<InvitationKind, string> = {
  chat: "wants to chat",
  calendar: "shared a calendar with you",
  list: "shared a list with you",
  folder: "shared a folder with you",
  space: "shared a space with you",
};

/** The space type in a URI. Shown on invites to spaces of other types. */
function spaceTypeOf(space: string): string {
  const parsed = parseAtIdentifier(space);
  return parsed.kind === "space" ? parsed.spaceType : "";
}

/**
 * Invites to list and count: waiting ones, plus ones being rechecked that
 * aren't already listed.
 */
export function useWaitingInvites(): { requests: Invite[]; checking: Invite[] } {
  const { contacts } = useContacts();
  const { prefs } = usePreferences();
  const allRequests = useInvites((s) => s.requests);
  const allPending = useInvites((s) => s.pending);

  // Hide invites your preferences block. The invite handler drops them too.
  const isContact = (did: string) => contacts.some((c) => c.subject === did);
  const reachable = (from: string) => mayReach(prefs, from, isContact(from));
  // One row per space, keeping the newest copy. Dedupe after filtering so a
  // hidden copy can't hide a visible one.
  const onePerSpace = (list: Invite[]) =>
    [...list].sort((a, b) => b.at - a.at).filter((r, i, all) => all.findIndex((x) => x.space === r.space) === i);
  const requests = onePerSpace(allRequests.filter((r) => reachable(r.from) && invitationKindOf(r.space) !== null));
  const checking = onePerSpace(
    allPending.filter((r) => reachable(r.from) && !requests.some((x) => x.space === r.space)),
  );
  return { requests, checking };
}

/** An invite that failed to check. Can be retried, dismissed or blocked. */
export function StuckInvite({ invite, name }: { invite: Invite; name: React.ReactNode }) {
  const session = useActiveSession();
  const unstick = useInvites((s) => s.unstick);
  const { refresh: refreshPrefs } = usePreferences();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);

  const dismiss = () => {
    if (session) dismissUncheckedInvite(session.did, invite);
  };

  const block = async () => {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      await ignoreAccount(session.did, invite.from);
      // Stop if the active account changed while blocking.
      if (useAuthStore.getState().activeSessionDid !== session.did) return;
      refreshPrefs();
      // Also dismiss their other invites still being checked.
      const theirs = useInvites.getState().pending.filter((q) => q.from === invite.from);
      for (const q of [invite, ...theirs.filter((q) => q.id !== invite.id)]) dismissUncheckedInvite(session.did, q);
    } catch (e) {
      setError(failure("Couldn't block them.", e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1 border-b border-line/60 px-3 py-2">
      <span className="min-w-0 text-[12px] text-mut [overflow-wrap:anywhere]">Invite from {name}</span>
      <ErrorLine text="Could not check this invite" onRetry={() => unstick(invite.id)} />
      <span className="flex flex-wrap items-center gap-2">
        <button type="button" className="os-btn-quiet !py-1" disabled={busy} onClick={dismiss}>
          Dismiss
        </button>
        <button type="button" className="os-btn-quiet !py-1" disabled={busy} onClick={() => void block()}>
          Block
        </button>
      </span>
      {error && <ErrorLine text={error.text} detail={error.detail} />}
    </div>
  );
}

export function InvitesWindow({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  // Accepting, ignoring and blocking all write to the home space.
  const canWrite = sessionCanWrite(session);
  const close = useWindows((s) => s.close);
  const openCalendar = useWindows((s) => s.openCalendar);
  const openTasks = useWindows((s) => s.openTasks);
  const openSharedFolder = useWindows((s) => s.openSharedFolder);
  const openSpace = useWindows((s) => s.openSpace);
  const ui = useUi();
  const queryClient = useQueryClient();
  const { refresh: refreshPrefs } = usePreferences();
  const { requests, checking } = useWaitingInvites();
  /** Saved invites from the home space. Until loaded, an empty list means unknown. */
  const saved = useInvitations();
  const trouble = useInvites((s) => s.trouble);
  const stuck = useInvites((s) => s.stuck);
  // Only resolve names that don't require contacting the sender's host (nameableUnasked).
  const { nameFor } = usePersonNames([...requests, ...checking].map((r) => r.from).filter(nameableUnasked));

  const [deciding, setDeciding] = useState<string | null>(null);
  const [error, setError] = useState<Failure | null>(null);

  const accept = async (invite: Invite) => {
    if (!session || !canWrite) return;
    setDeciding(invite.id);
    setError(null);
    try {
      await acceptInvite(session.did, invite, queryClient);
      // Don't open anything if the active account changed while accepting.
      if (useAuthStore.getState().activeSessionDid !== session.did) return;
      settleCopies(session.did, invite);
      const kind = invitationKindOf(invite.space);
      if (kind === "calendar") openCalendar(undefined, { space: invite.space });
      else if (kind === "list") openTasks(undefined, { space: invite.space });
      else if (kind === "folder") openSharedFolder(invite.space);
      else if (kind === "space") openSpace(invite.space);
    } catch (e) {
      setError(failure("Couldn't accept the invite.", e));
    } finally {
      setDeciding(null);
    }
  };

  const ignore = (invite: Invite) => {
    if (!session || !canWrite) return;
    ignoreInvite(session.did, invite);
    settleCopies(session.did, invite);
  };

  /** Block the sender and ignore all their invites. */
  const block = async (invite: Invite) => {
    if (!session || !canWrite) return;
    setDeciding(invite.id);
    setError(null);
    try {
      await ignoreAccount(session.did, invite.from);
      // Stop if the active account changed while blocking.
      if (useAuthStore.getState().activeSessionDid !== session.did) return;
      refreshPrefs();
      for (const q of useInvites.getState().requests) {
        if (q.from === invite.from) ignoreInvite(session.did, q);
      }
    } catch (e) {
      setError(failure("Couldn't block them.", e));
    } finally {
      setDeciding(null);
    }
  };

  const title = (
    <>
      <span className="text-[12.5px] font-semibold text-ink">Invites</span>
      <div className="flex-1" />
      {requests.length > 0 && (
        <span className="font-mono text-[9.5px] text-faint">{requests.length} waiting</span>
      )}
    </>
  );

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
      label="Invites"
      title={title}
      level="app"
      icon={<InviteIcon size={13} />}
      onClose={() => close(win.id)}
    >
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to see your invites.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {checking.map((r) =>
              stuck[r.id] ? (
                <StuckInvite key={r.id} invite={r} name={breakAtDots(nameFor(r.from))} />
              ) : (
                <div key={r.id} className="flex flex-col gap-0.5 border-b border-line/60 px-3 py-2">
                  <span className="min-w-0 text-[12px] text-mut [overflow-wrap:anywhere]">
                    Checking an invite from {breakAtDots(nameFor(r.from))}
                  </span>
                  {trouble[r.id] && <ErrorLine text="Couldn't check it yet." detail={trouble[r.id]} />}
                </div>
              ),
            )}
            {!saved.complete && saved.error != null && (
              <ErrorLine
                className="px-3 py-2"
                {...failure("Couldn't load your invites.", saved.error)}
                onRetry={saved.refresh}
              />
            )}
            {saved.complete && requests.length === 0 && checking.length === 0 && (
              <p className="px-3 py-4 text-[12.5px] text-mut">No invites.</p>
            )}
            {requests.map((r) => {
              const kind = invitationKindOf(r.space)!;
              const at = new Date(r.at);
              return (
                <div
                  key={r.id}
                  className="flex flex-col gap-2 border-b border-l-2 border-line/60 border-l-accent bg-accent-soft px-3 py-2.5"
                >
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <span className="min-w-0 text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere]">
                      {breakAtDots(nameFor(r.from))}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-mut">{WHAT[kind]}</span>
                    {!Number.isNaN(at.getTime()) && (
                      <span className="shrink-0 font-mono text-[10px] text-faint" title={at.toLocaleString()}>
                        {relativeTime(at)}
                      </span>
                    )}
                  </span>
                  {kind === "space" && (
                    <span className="font-mono text-[10px] text-mut [overflow-wrap:anywhere]">
                      {breakAtDots(spaceTypeOf(r.space))}
                    </span>
                  )}
                  <span className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="os-btn !py-1"
                      disabled={!canWrite || deciding === r.id}
                      onClick={() => void accept(r)}
                    >
                      accept
                    </button>
                    <button
                      type="button"
                      className="os-btn-quiet !py-1"
                      disabled={!canWrite || deciding === r.id}
                      onClick={() => ignore(r)}
                    >
                      ignore
                    </button>
                    <button
                      type="button"
                      className="os-btn-quiet !py-1"
                      disabled={!canWrite || deciding === r.id}
                      onClick={() => void block(r)}
                    >
                      ignore and block
                    </button>
                  </span>
                </div>
              );
            })}
            {error && <ErrorLine className="px-3 py-2" text={error.text} detail={error.detail} />}
          </div>
        </>
      )}
    </OsWindowFrame>
  );
}
