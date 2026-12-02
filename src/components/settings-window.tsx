"use client";

/**
 * Computer-wide settings (space settings are in each space's window).
 * Covers appearance, wallpaper, accounts, live updates, invite permissions,
 * blocked accounts and build info.
 */

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession, useAuthStore } from "@/stores/auth";
import { liveLabel, useLiveStatus, type LiveState } from "@/stores/live-status";
import { useWindows, type OsWin } from "@/stores/windows";
import { endSession, forgetAccountCaches, windowsReadyToClose } from "@/lib/auth/end-session";
import { settleWrites } from "@/lib/spaces/pending-writes";
import { settleWaitingRequests } from "@/lib/hooks/use-invites";
import { useContacts } from "@/lib/spaces/contacts";
import {
  ACCENTS,
  ACCENT_SWATCH,
  THEMES,
  setAccent,
  setTheme,
  useAccent,
  useTheme,
} from "@/lib/appearance";
import { usePushControl } from "@/lib/push";
import { useReducedMotion } from "@/lib/hooks/use-still-wallpaper";
import {
  INVITE_REACH_CHOICES,
  setInviteReach,
  unignoreAccount,
  usePreferences,
  type InviteReach,
} from "@/lib/spaces/preferences";
import { sessionAsksForSyncer, sessionCanWrite } from "@/lib/spaces/scopes";
import { APP_RELEASE_STAGE, APP_VERSION } from "@/lib/version";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { useAboutPanel } from "./menu-bar";
import { ChipChoice } from "./controls";
import { CopyButton } from "./copy-button";
import { ErrorLine, failure, type Failure } from "./error-line";
import { SlidersIcon } from "./icons";
import { breakAtDots } from "./registry";
import { Sheet, usePersonNames } from "./share-sheet";
import { nameableUnasked } from "@/lib/spaces/invitations";

/** The PDS hostname, or the full URL if it has none. */
function hostOf(pds: string | undefined): string | null {
  if (!pds) return null;
  try {
    return new URL(pds).hostname;
  } catch {
    return pds;
  }
}

const LIVE_DOT: Record<LiveState, string> = {
  open: "bg-green",
  connecting: "bg-amber",
  reconnecting: "bg-amber",
  denied: "bg-red",
  off: "bg-line-strong",
};

const PUSH_OPTIONS = [
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
] as const;
const PUSH_LABEL = {
  blocked: "Blocked in browser settings",
  install: "Add to Home Screen to turn on",
  unsupported: "Not supported in this browser",
} as const;

const REACH_OPTIONS = INVITE_REACH_CHOICES.map((c) => ({ value: c.value, label: c.label }));
const REACH_CAPTIONS = Object.fromEntries(
  INVITE_REACH_CHOICES.map((c) => [c.value, c.meaning]),
) as Partial<Record<InviteReach, string>>;

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section
      aria-label={label}
      className="flex shrink-0 flex-col gap-2.5 border-b border-line px-4 pb-3.5 pt-3"
    >
      <span className="font-mono text-[10px] uppercase tracking-wider text-faint">{label}</span>
      {children}
    </section>
  );
}

/** A row with a name on the left and a value beside it. */
function Row({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-3 text-[12.5px]">
      <span className="w-[84px] shrink-0 text-faint">{name}</span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5">{children}</span>
    </div>
  );
}

export function SettingsWindow({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  const sessions = useAuthStore((s) => s.sessions);
  const setActiveSession = useAuthStore((s) => s.setActiveSession);
  const close = useWindows((s) => s.close);
  const closeAll = useWindows((s) => s.closeAll);
  const openSettings = useWindows((s) => s.openSettings);
  const openChats = useWindows((s) => s.openChats);
  const openFeedback = useWindows((s) => s.openFeedback);
  const showAbout = useAboutPanel((s) => s.set);
  const queryClient = useQueryClient();
  const { contacts, ready: contactsReady } = useContacts();
  const isContact = (did: string) => contacts.some((c) => c.subject === did);
  const ui = useUi();

  // ---- appearance ---------------------------------------------------------
  const theme = useTheme();
  const accent = useAccent();
  const reduceMotion = useReducedMotion();

  // ---- live updates -------------------------------------------------------
  const live = useLiveStatus();
  /** False for a sign-in with no stream (read-only, or a host without spaces). Notifications need the stream. */
  const liveAsked = sessionAsksForSyncer(session);
  const push = usePushControl(session?.did ?? null);
  const canWrite = sessionCanWrite(session);

  // ---- privacy ------------------------------------------------------------
  const { prefs, error: prefsLoadError, refresh: refreshPrefs } = usePreferences();
  const [pendingReach, setPendingReach] = useState<InviteReach | null>(null);
  const [prefSaving, setPrefSaving] = useState<"idle" | "saving" | "saved">("idle");
  /** The last failure and its original error. */
  const [prefError, setPrefError] = useState<Failure | null>(null);
  // Clear the "saved" status after a moment.
  useEffect(() => {
    if (prefSaving !== "saved") return;
    const t = setTimeout(() => setPrefSaving("idle"), 1_600);
    return () => clearTimeout(t);
  }, [prefSaving]);
  const changeReach = async (reach: InviteReach) => {
    // Selecting the shown value still saves when it stands in for a value
    // another client wrote (reachAsWritten), replacing it.
    if (!session || !canWrite || prefSaving === "saving" || (reach === prefs.inviteReach && prefs.reachAsWritten === undefined)) return;
    setPendingReach(reach);
    setPrefSaving("saving");
    setPrefError(null);
    try {
      await setInviteReach(session.did, reach);
      refreshPrefs();
      setPrefSaving("saved");
    } catch (e) {
      setPrefError(failure("Couldn't save who can invite you.", e));
      setPrefSaving("idle");
      setPendingReach(null);
      return;
    }
    setPendingReach(null);
    // Same as the Chat window does with waiting requests.
    try {
      await settleWaitingRequests(session.did, reach, { ready: contactsReady, isContact }, queryClient);
    } catch (e) {
      setPrefError(failure("Couldn't update waiting invites.", e));
    }
  };
  const blocked = prefs.ignored.length;
  const muted = prefs.mutedChats.length;
  const [blockedOpen, setBlockedOpen] = useState(false);
  // Only resolve names that don't need their host, so a blocked did:web shows as a DID.
  const { nameFor, handleFor } = usePersonNames(prefs.ignored.filter(nameableUnasked));
  /** Kept in the sheet while its button is disabled, then removed. */
  const blockedCountRef = useRef<HTMLParagraphElement>(null);
  const unblock = async (who: string) => {
    if (!session || !canWrite || prefSaving === "saving") return;
    blockedCountRef.current?.focus();
    setPrefSaving("saving");
    setPrefError(null);
    try {
      const next = await unignoreAccount(session.did, who);
      refreshPrefs();
      setPrefSaving("saved");
      // Close the sheet when the list is empty.
      if (next.ignored.length === 0) setBlockedOpen(false);
    } catch (e) {
      setPrefError(failure(`Couldn't unblock ${nameFor(who)}.`, e));
      setPrefSaving("idle");
    }
  };

  // ---- account ------------------------------------------------------------
  const [signingOut, setSigningOut] = useState(false);
  const doSignOut = async () => {
    if (!session) return;
    setSigningOut(true);
    // endSession closes every window, this one included.
    if (!(await endSession(session.did, { onLocalCleared: () => queryClient.clear() }))) setSigningOut(false);
  };
  /**
   * Switches to another signed-in account. Open windows belong to the old
   * account, so they close, caches are cleared, and Settings reopens.
   */
  const switching = useRef(false);
  const switchTo = async (did: string) => {
    if (!session || did === session.did || switching.current) return;
    // Block a second switch, which could close the new account's windows
    // without running their guards.
    switching.current = true;
    // Block new windows until the switch finishes or is cancelled.
    const endLeaving = useWindows.getState().beginLeaving();
    try {
      const leaving = session.did;
      // Close windows and save their data under the old account before
      // switching.
      if (!(await windowsReadyToClose(leaving))) return;
      closeAll();
      await settleWrites();
      // Windows opened while writes settled belong to the old account and
      // may have unsaved work too.
      if (!(await windowsReadyToClose(leaving))) return;
      closeAll();
      setActiveSession(did);
      // Clear the old account's caches (blob URLs, live revs, wallpaper pin,
      // cached reads).
      forgetAccountCaches(leaving);
      queryClient.clear();
      endLeaving();
      openSettings();
    } finally {
      endLeaving();
      switching.current = false;
    }
  };
  const host = hostOf(session?.pds);

  const title = <span className="text-[12.5px] font-semibold text-ink">Settings</span>;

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
      label="Settings"
      title={title}
      level="app"
      icon={<SlidersIcon size={13} />}
      onClose={() => close(win.id)}
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Section label="appearance">
          <Row name="theme">
            <ChipChoice value={theme} options={THEMES} onChange={setTheme} label="Theme" />
          </Row>
          <Row name="accent">
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Accent">
              {ACCENTS.map((a) => (
                <button
                  key={a}
                  type="button"
                  aria-pressed={accent === a}
                  aria-label={a}
                  title={a}
                  className={`flex size-6 cursor-pointer items-center justify-center rounded-full border ${
                    accent === a ? "border-ink" : "border-line hover:border-line-strong"
                  }`}
                  onClick={() => setAccent(a)}
                >
                  <span
                    aria-hidden
                    className="block size-3.5 rounded-full"
                    style={{ background: ACCENT_SWATCH[a] }}
                  />
                </button>
              ))}
              <span className="font-mono text-[10px] text-faint">{accent}</span>
            </div>
          </Row>
          <Row name="reduce motion">
            <span className="text-mut">System setting: {reduceMotion ? "on" : "off"}</span>
          </Row>
        </Section>

        {session ? (
          <>
            <Section label="wallpaper">
              <div className="flex flex-wrap items-center gap-3">
                {ui.wallpaper ? (
                  <img
                    src={ui.wallpaper}
                    alt="The current wallpaper"
                    className="h-14 w-[88px] shrink-0 rounded-md border border-line object-cover"
                  />
                ) : (
                  <span className="flex h-14 w-[88px] shrink-0 items-center justify-center rounded-md border border-dashed border-line font-mono text-[10px] text-faint">
                    none
                  </span>
                )}
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="os-btn-quiet !py-1" onClick={ui.chooseWallpaper}>
                    choose an image
                  </button>
                  {ui.wallpaper && (
                    <button type="button" className="os-btn-quiet !py-1" onClick={ui.clearWallpaper}>
                      remove
                    </button>
                  )}
                </div>
              </div>
            </Section>

            <Section label="account">
              <Row name="handle">
                <span className="min-w-0 font-mono text-ink-2 [overflow-wrap:anywhere]">
                  {breakAtDots(`@${session.handle}`)}
                </span>
              </Row>
              <Row name="DID">
                <span className="identifier min-w-0 font-mono text-[11.5px] text-ink-2">{session.did}</span>
                <CopyButton value={session.did} label="Copy DID" />
              </Row>
              <Row name="host">
                <span className="min-w-0 font-mono text-ink-2 [overflow-wrap:anywhere]">
                  {host ? breakAtDots(host) : "unknown"}
                </span>
              </Row>
              {sessions.length > 1 && (
                <div className="flex flex-col gap-1.5 pt-1">
                  <span className="font-mono text-[10px] text-faint">
                    accounts signed in on this computer
                  </span>
                  {sessions.map((s) => (
                    <div key={s.did} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 font-mono text-[11.5px] text-ink [overflow-wrap:anywhere]">
                        {breakAtDots(`@${s.handle}`)}
                      </span>
                      {s.did === session.did ? (
                        <span className="font-mono text-[9.5px] text-faint">current</span>
                      ) : (
                        <button
                          type="button"
                          className="os-btn-quiet !py-0.5"
                          onClick={() => void switchTo(s.did)}
                        >
                          switch
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <div className="pt-1">
                <button
                  type="button"
                  className="os-btn-quiet !py-1"
                  disabled={signingOut}
                  onClick={() => void doSignOut()}
                >
                  {signingOut ? "signing out" : "sign out"}
                </button>
              </div>
            </Section>

            <Section label="live updates">
              <div className="flex items-center gap-2 text-[12.5px] text-ink">
                <span
                  className={`inline-block size-1.5 shrink-0 rounded-full ${LIVE_DOT[liveAsked ? live.state : "off"]}`}
                  aria-hidden
                />
                {liveLabel(live.state, liveAsked)}
              </div>
              {liveAsked && live.detail && live.state !== "open" && (
                <p className="font-mono text-[10px] leading-snug text-mut [overflow-wrap:anywhere]">{live.detail}</p>
              )}
            </Section>

            {liveAsked && (
              <Section label="notifications">
                {push.state === "on" || push.state === "off" ? (
                  <ChipChoice
                    value={push.state}
                    options={PUSH_OPTIONS}
                    label="Notifications"
                    onChange={(v) => {
                      if (push.busy || v === push.state) return;
                      void (v === "on" ? push.turnOn() : push.turnOff());
                    }}
                  />
                ) : (
                  <span className="text-[12.5px] text-mut">{PUSH_LABEL[push.state]}</span>
                )}
                {push.error && <ErrorLine text={push.error} />}
              </Section>
            )}

            <Section label="privacy">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 text-[12px] text-ink">Who can invite you</span>
                {prefSaving !== "idle" && (
                  <span className="font-mono text-[9.5px] text-faint">
                    {prefSaving === "saving" ? "saving" : "saved"}
                  </span>
                )}
              </div>
              <ChipChoice
                value={pendingReach ?? prefs.inviteReach}
                options={REACH_OPTIONS}
                captions={REACH_CAPTIONS}
                label="Who can invite you"
                disabled={!canWrite}
                onChange={(v) => void changeReach(v)}
              />
              {prefError && <ErrorLine text={prefError.text} detail={prefError.detail} />}
              {prefsLoadError != null && (
                <ErrorLine {...failure("Couldn't load your preferences.", prefsLoadError)} onRetry={refreshPrefs} />
              )}
              <p className="text-[12px] text-mut">
                {blocked} {blocked === 1 ? "account" : "accounts"} blocked.{" "}
                {blocked > 0 && (
                  <button type="button" className="os-link cursor-pointer" onClick={() => setBlockedOpen(true)}>
                    see blocked
                  </button>
                )}
              </p>
              <p className="text-[12px] text-mut">
                {muted} {muted === 1 ? "chat" : "chats"} muted.{" "}
                <button type="button" className="os-link cursor-pointer" onClick={openChats}>
                  manage in Chats
                </button>
              </p>
            </Section>
          </>
        ) : (
          <div className="border-b border-line px-4 py-4">
            <p className="text-[12.5px] text-mut">
              Sign in to see account and privacy settings.{" "}
              <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
                Sign in
              </button>
            </p>
          </div>
        )}

        <Section label="this computer">
          <Row name="version">
            <span className="font-mono text-ink-2">{APP_VERSION} &middot; {APP_RELEASE_STAGE}</span>
          </Row>
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              className="os-btn-quiet !py-1"
              disabled={!canWrite}
              title={!session ? "Sign in first" : undefined}
              onClick={openFeedback}
            >
              send feedback
            </button>
            <button type="button" className="os-btn-quiet !py-1" onClick={() => showAbout(true)}>
              about this computer
            </button>
          </div>
        </Section>
      </div>
      {blockedOpen && (
        <Sheet label="Blocked" onClose={() => setBlockedOpen(false)} busy={prefSaving === "saving"}>
          <p ref={blockedCountRef} tabIndex={-1} className="font-mono text-[10px] text-mut outline-none">
            {blocked} blocked
          </p>
          {prefs.ignored.length > 0 && (
            <div className="flex flex-col gap-1.5">
              {prefs.ignored.map((d) => (
                <div key={d} className="flex items-center gap-2">
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-[12px] text-ink [overflow-wrap:anywhere]">{breakAtDots(nameFor(d))}</span>
                    {/* Nicknames can repeat, so also show the handle or DID. */}
                    {nameFor(d) !== handleFor(d) && (
                      <span className="font-mono text-[10px] text-mut [overflow-wrap:anywhere]">
                        {breakAtDots(handleFor(d))}
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    className="os-btn-quiet !py-0.5"
                    aria-label={`unblock ${nameFor(d)}`}
                    disabled={!canWrite || prefSaving === "saving"}
                    onClick={() => void unblock(d)}
                  >
                    unblock
                  </button>
                </div>
              ))}
            </div>
          )}
          {prefError && <ErrorLine text={prefError.text} detail={prefError.detail} />}
        </Sheet>
      )}
    </OsWindowFrame>
  );
}
