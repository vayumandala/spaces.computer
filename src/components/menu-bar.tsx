"use client";

/**
 * Menu bar with the wordmark, the Spaces and at:// menus, and the session
 * controls. The at:// menu links to atproto.at for inspecting and at.new for
 * composing.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useActiveSession } from "@/stores/auth";
import { useQueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { resolvedTheme, setTheme } from "@/lib/appearance";
import { APP_RELEASE_STAGE, APP_VERSION } from "@/lib/version";
import { canUploadBlobs, sessionAsksForSyncer, sessionCanManage, sessionCanWrite } from "@/lib/spaces/scopes";
import { CHOOSE_FILES_EVENT } from "./desktop-files";
import { dateToTid } from "@/lib/spaces/tid";
import { closeAllSaved, useWindows } from "@/stores/windows";

import { useUi } from "./ui-context";
import { breakAtDots } from "./registry";
import { ButterflyIcon, ComputerMark, ExitFullscreenIcon, FullscreenIcon, SignOutIcon, SunMoonIcon } from "./icons";
import { endSession, windowsReadyToClose } from "@/lib/auth/end-session";
import { startLogin } from "@/lib/auth/oauth-client";
import type { LoginMode } from "@/lib/auth/constants";
import { settleWrites } from "@/lib/spaces/pending-writes";
import { SITE_NAME, SOURCE_URL } from "@/lib/site";
import { useLiveStatus } from "@/stores/live-status";
import { ErrorLine, failure, type Failure } from "./error-line";
import { currentReturnPath } from "@/lib/auth/return-path";

/**
 * Whether About this computer is open. Kept in a store so Settings can open
 * the same panel.
 */
export const useAboutPanel = create<{ open: boolean; set: (open: boolean) => void }>((set) => ({
  open: false,
  set: (open) => set({ open }),
}));

/** The system clock shown as a TID, since record keys are timestamps. */
function TidClock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  if (!now) return null;
  return (
    <span
      className="hidden font-mono text-[10.5px] text-faint sm:inline"
      title={now.toLocaleString()}
    >
      {dateToTid(now)}
    </span>
  );
}

/**
 * Toggles browser full screen. The button tracks the state, including when
 * the user exits with Esc.
 */
function FullscreenToggle() {
  const [on, setOn] = useState(false);
  const [can, setCan] = useState(false);
  useEffect(() => {
    setCan(typeof document !== "undefined" && !!document.documentElement.requestFullscreen);
    const sync = () => setOn(!!document.fullscreenElement);
    sync();
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  if (!can) return null;
  const toggle = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void document.documentElement.requestFullscreen().catch(() => {});
  };
  return (
    <button
      type="button"
      className="os-icon-btn hidden sm:inline-flex"
      aria-label={on ? "Leave full screen" : "Full screen"}
      title={on ? "Leave full screen" : "Full screen"}
      aria-pressed={on}
      onClick={toggle}
    >
      {on ? <ExitFullscreenIcon size={13} /> : <FullscreenIcon size={13} />}
    </button>
  );
}

function toggleTheme() {
  // Flips the current theme, even if it came from the system setting.
  // Settings can switch back to following the system.
  setTheme(resolvedTheme() === "light" ? "dark" : "light");
}

function Menu({
  name,
  label,
  open,
  onOpen,
  onClose,
  children,
}: {
  name: string;
  /** Trigger content, for menus that show an icon instead of a name. */
  label?: React.ReactNode;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);

  // Close on outside press and on Escape. A fixed click-away backdrop won't
  // work because the bar's backdrop blur makes it the containing block for
  // fixed children, which clips the backdrop to the bar.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        rootRef.current?.querySelector("button")?.focus();
        onClose();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        className={`rounded-md px-2 py-0.5 text-[12.5px] ${open ? "bg-hover text-ink" : "text-mut hover:text-ink"}`}
        onClick={open ? onClose : onOpen}
        aria-label={name}
        aria-haspopup="true"
        aria-expanded={open}
      >
        {label ?? name}
      </button>
      {open && (
        <div className="os-menu" onClick={onClose}>
          {children}
        </div>
      )}
    </div>
  );
}

export function MenuBar() {
  const session = useActiveSession();
  const queryClient = useQueryClient();
    const openFeedback = useWindows((s) => s.openFeedback);
  const openSettings = useWindows((s) => s.openSettings);
  const ui = useUi();
  const [openMenu, setOpenMenu] = useState<"about" | "spaces" | "go" | null>(null);
  const about = useAboutPanel((s) => s.open);
  const setAbout = useAboutPanel((s) => s.set);
  // Stable so the panel's focus effect runs once per open, not every render.
  const closeAbout = useCallback(() => setAbout(false), [setAbout]);
  const close = () => setOpenMenu(null);

  const canManage = sessionCanManage(session);
  const canUpload = !!session && canUploadBlobs(session.grantedScopes);

  const doSignOut = async () => {
    if (!session) return;
    // Clear cached data so the next account can't see it.
    await endSession(session.did, { onLocalCleared: () => queryClient.clear() });
  };

  return (
    <>
    {about && <AboutPanel session={session} onClose={closeAbout} />}
    <div className="relative z-50 flex min-h-[34px] shrink-0 flex-wrap items-center gap-x-2 gap-y-1 sm:gap-x-4 border-b border-line bg-sheet/70 px-4 py-0.5 backdrop-blur-md">
      <Menu
        name={SITE_NAME}
        open={openMenu === "about"}
        onOpen={() => setOpenMenu("about")}
        onClose={close}
        label={
          <span className="flex items-center gap-2">
            <ComputerMark size={19} />
            {/* The wordmark is too wide for phones, so only the mark shows there. */}
            <span className="os-display hidden text-[13px] text-ink sm:inline">
              {SITE_NAME}
            </span>
            <span className="os-release-chip">{APP_RELEASE_STAGE}</span>
          </span>
        }
      >
        <button type="button" className="os-menu-item" onClick={() => setAbout(true)}>
          About this computer
        </button>
        <button
          type="button"
          className="os-menu-item"
          onClick={() => {
            openSettings();
            close();
          }}
        >
          Settings
        </button>
        {sessionCanWrite(session) && (
          <button
            type="button"
            className="os-menu-item"
            onClick={() => {
              openFeedback();
              close();
            }}
          >
            Send feedback
          </button>
        )}
      </Menu>

      <div className="flex items-center gap-1">
        <Menu
          name="Spaces"
          open={openMenu === "spaces"}
          onOpen={() => setOpenMenu("spaces")}
          onClose={close}
        >
          <button
            type="button"
            className="os-menu-item"
            disabled={!canManage}
            title={
              !session
                ? "Sign in first"
                : !canManage
                  ? "Your sign-in doesn't allow creating spaces"
                  : undefined
            }
            onClick={() => ui.openNewSpace()}
          >
            New space&hellip;
          </button>
          <button
            type="button"
            className="os-menu-item"
            disabled={!session}
            title={!session ? "Sign in first" : undefined}
            onClick={ui.openMount}
          >
            <span>Mount a space&hellip;</span>
            <span className="font-mono text-[10px] text-faint">&#8984;K</span>
          </button>
          <button
            type="button"
            className="os-menu-item"
            disabled={!canUpload}
            title={!session ? "Sign in first" : !canUpload ? "Your sign-in doesn't allow uploads" : undefined}
            onClick={() => {
              window.dispatchEvent(new CustomEvent(CHOOSE_FILES_EVENT));
              close();
            }}
          >
            Add files to desktop&hellip;
          </button>
          <div className="os-menu-sep" aria-hidden />
          <button type="button" className="os-menu-item" onClick={() => void closeAllSaved()}>
            Close all windows
          </button>
        </Menu>

        <Menu
          name="at://"
          open={openMenu === "go"}
          onOpen={() => setOpenMenu("go")}
          onClose={close}
        >
          <a className="os-menu-item" href="https://atproto.at" target="_blank" rel="noreferrer">
            <span>Taproot</span>
            <span className="text-[10.5px] text-faint">atproto.at</span>
          </a>
          <a className="os-menu-item" href="https://at.new" target="_blank" rel="noreferrer">
            <span>at.new</span>
            <span className="text-[10.5px] text-faint">composer</span>
          </a>
        </Menu>
      </div>

      {/* The read-only notice sits between two equal gaps, so it is in the middle of the bar. */}
      <div className="flex-1" />
      {session && <ReadOnly key={`read-only ${session.did}`} session={session} />}
      <div className="flex-1" />

      <TidClock />

      <a
        className="os-icon-btn hidden sm:inline-flex"
        href="https://bsky.app/profile/spaces.computer"
        target="_blank"
        rel="noreferrer"
        title="spaces.computer on Bluesky"
        aria-label="spaces.computer on Bluesky"
      >
        <ButterflyIcon size={13} />
      </a>

      <FullscreenToggle />

      <button
        type="button"
        className="os-icon-btn"
        aria-label="Toggle light or dark"
        onClick={toggleTheme}
      >
        <SunMoonIcon size={14} />
      </button>

      {session && <LiveOff key={session.did} session={session} />}

      {session ? (
        <div className="flex items-center gap-2.5">
          <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] text-ink-2">
            <span
              className={`size-1.5 shrink-0 rounded-full ${session.spacesCapable === false ? "bg-amber" : "bg-accent"}`}
              aria-hidden
            />
            {/* Hidden on phones, where the full handle would wrap the bar onto
                two rows. The dot still shows the session, and About shows the handle. */}
            <span className="identifier hidden min-w-0 sm:inline">@{session.handle}</span>
          </span>
          <button
            type="button"
            className="os-icon-btn"
            aria-label="Sign out"
            title="Sign out"
            onClick={doSignOut}
          >
            <SignOutIcon size={14} />
          </button>
        </div>
      ) : (
        <button type="button" className="os-btn" onClick={ui.openLogin}>
          sign in
        </button>
      )}
    </div>
    </>
  );
}

/**
 * Leaves for the host's sign-in page as the same account. Open windows are
 * saved first, as when switching accounts. Resolves false if the person
 * stayed with unsaved work. On success the page redirects.
 */
async function signInAgainAs(session: { did: string }, mode: LoginMode): Promise<boolean> {
  // No new windows until the page leaves or the person stays. One opened
  // while a discard prompt was up would otherwise be closed unasked.
  const endLeaving = useWindows.getState().beginLeaving();
  try {
    if (!(await windowsReadyToClose(session.did))) return false;
    useWindows.getState().closeAll();
    await settleWrites();
    // A window that opened while writes settled may have unsaved work too.
    if (!(await windowsReadyToClose(session.did))) return false;
    useWindows.getState().closeAll();
    // Use the DID, since the handle may have changed since sign-in.
    await startLogin(session.did, mode, currentReturnPath());
    return true;
  } finally {
    endLeaving();
  }
}

/**
 * Shown in the middle of the bar for a read-only sign-in, so the controls
 * that are disabled in every app have a reason in view. The button signs in
 * again as the same account with full access. On a narrow screen it takes
 * its own row.
 */
function ReadOnly({ session }: { session: NonNullable<ReturnType<typeof useActiveSession>> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  // On a host without spaces full access would change nothing, and the desktop already says the host has none.
  if (session.mode !== "read-only" || session.spacesCapable === false) return null;
  const switchToFull = async () => {
    setBusy(true);
    setError(null);
    try {
      if (!(await signInAgainAs(session, "explorer"))) setBusy(false);
    } catch (e) {
      setError(failure("Couldn't start signing in.", e));
      setBusy(false);
    }
  };
  return (
    <span
      role="status"
      className="order-last flex basis-full flex-wrap items-center justify-center gap-x-2 gap-y-1 font-mono text-[11px] text-amber lg:order-none lg:basis-auto"
    >
      <span className="flex items-center gap-1.5">
        <span className="size-1.5 shrink-0 rounded-full bg-amber" aria-hidden />
        Read only. Apps can&apos;t add or change anything.
      </span>
      <button type="button" className="os-link cursor-pointer" disabled={busy} onClick={() => void switchToFull()}>
        {busy ? "signing in" : "switch to full access"}
      </button>
      {error && <ErrorLine text={error.text} detail={error.detail} />}
    </span>
  );
}

/**
 * Shown when live updates were refused for a missing grant. Invites and
 * other people's writes stop arriving until the account signs in again.
 * On phones it takes its own row. Read-only sign-ins and hosts without
 * spaces never request the grant, so they never see this.
 */
function LiveOff({ session }: { session: NonNullable<ReturnType<typeof useActiveSession>> }) {
  const refusedDid = useLiveStatus((s) => s.refusedDid);
  const refusal = useLiveStatus((s) => s.refusal);
  const [busy, setBusy] = useState(false);
  /** A failed sign-in attempt, shown only while its refusal is current. */
  const [error, setError] = useState<{ refusal: number; failure: Failure } | null>(null);
  if (refusedDid !== session.did) return null;
  if (!sessionAsksForSyncer(session)) return null;
  const again = async () => {
    setBusy(true);
    setError(null);
    try {
      if (!(await signInAgainAs(session, session.mode))) setBusy(false);
    } catch (e) {
      setError({ refusal, failure: failure("Couldn't start signing in.", e) });
      setBusy(false);
    }
  };
  return (
    <span
      role="status"
      className="order-last flex basis-full flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-red sm:order-none sm:basis-auto"
    >
      <span className="flex items-center gap-1.5">
        <span className="size-1.5 shrink-0 rounded-full bg-red" aria-hidden />
        live updates off
      </span>
      <button type="button" className="os-link cursor-pointer" disabled={busy} onClick={() => void again()}>
        {busy ? "signing in" : "sign in again"}
      </button>
      {error?.refusal === refusal && <ErrorLine text={error.failure.text} detail={error.failure.detail} />}
    </span>
  );
}

/**
 * About this computer. Portalled to the body because the menu bar's backdrop
 * blur would otherwise clip the fixed panel to the bar's height.
 */
function AboutPanel({
  session,
  onClose,
}: {
  session: ReturnType<typeof useActiveSession>;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // The menu item that opened this unmounts with its menu, so restore
    // focus to where it was, or to the wordmark.
    const opener = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      // Trap Tab inside the overlay.
      const stops = panel.querySelectorAll<HTMLElement>(
        'a[href], button:not(:disabled), [tabindex]:not([tabindex="-1"])',
      );
      if (stops.length === 0) return;
      const first = stops[0];
      const last = stops[stops.length - 1];
      const on = document.activeElement;
      if (e.shiftKey && (on === first || on === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && on === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const back =
        opener?.isConnected && opener !== document.body
          ? opener
          : document.querySelector<HTMLElement>(`button[aria-label="${CSS.escape(SITE_NAME)}"]`);
      back?.focus();
    };
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="About this computer"
        tabIndex={-1}
        className="w-full max-w-[420px] rounded-xl border border-line bg-sheet p-6 shadow-[var(--window-shadow)] focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3">
          <ComputerMark size={40} />
          <div>
            <p className="os-display text-[17px] text-ink">{SITE_NAME}</p>
            <p className="font-mono text-[11px] text-faint">
              version {APP_VERSION} · {APP_RELEASE_STAGE}
            </p>
          </div>
        </div>

        <p className="mt-5 text-[13.5px] leading-relaxed text-mut">
          A desktop for your AT Protocol spaces.
        </p>

        {session && (
          <dl className="mt-5 flex flex-col gap-2 border-t border-line pt-4 text-[12px]">
            <div className="flex justify-between gap-4">
              <dt className="shrink-0 text-faint">Signed in</dt>
              <dd className="min-w-0 text-right font-mono text-ink-2 [overflow-wrap:anywhere]">
                {breakAtDots(session.handle)}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="shrink-0 text-faint">Account</dt>
              <dd className="identifier min-w-0 text-right font-mono text-ink-2">{session.did}</dd>
            </div>
          </dl>
        )}

        <div className="mt-5 flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px]">
            <a
              className="text-accent"
              href="https://atproto.at/lexicon/computer.spaces.home"
              target="_blank"
              rel="noreferrer"
            >
              computer.spaces.home
            </a>
            {SOURCE_URL && (
              <a className="text-accent" href={SOURCE_URL} target="_blank" rel="noreferrer">
                source
              </a>
            )}
            {/* Kept together so the pair wraps as one. */}
            <span className="flex gap-x-4">
              <a className="text-accent" href="/privacy" target="_blank" rel="noopener">
                privacy
              </a>
              <a className="text-accent" href="/terms" target="_blank" rel="noopener">
                terms
              </a>
            </span>
          </div>
          <button type="button" className="os-btn" onClick={onClose}>
            close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
