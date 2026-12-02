"use client";

/**
 * Sign-in window. Uses OAuth with the user's own host, and tokens stay in
 * this browser. The handle field autocompletes from the spaces directory,
 * which indexes accounts that can use spaces.
 */

import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { isUnresolvedIdentity, startLogin } from "@/lib/auth/oauth-client";
import { LOGIN_MODE_LABELS, type LoginMode } from "@/lib/auth/constants";
import { searchSpaceAccounts } from "@/lib/spaces/directory";
import { SITE_NAME } from "@/lib/site";
import { ErrorLine, failure, type Failure } from "./error-line";
import { ComputerMark, CloseIcon } from "./icons";
import { breakAtDots } from "./registry";
import { currentReturnPath } from "@/lib/auth/return-path";

/** The warning as Bluesky's consent screen showed it on 2026-12-01. Retake it when that screen changes. */
const CONSENT_WARNING = { src: "/consent-warning.png", width: 870, height: 462 } as const;

/**
 * One line saying sign-in happens at the person's own provider, whose
 * consent screen may warn about access to every space. The words "this
 * warning" show a picture of it while hovered or focused. A press keeps it
 * open.
 */
function ConsentHeadsUp() {
  const pictureId = useId();
  const wordsRef = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const shown = pinned || (!dismissed && (hovered || focused));

  // Once hover and focus have both left, the next visit shows it again.
  useEffect(() => {
    if (dismissed && !hovered && !focused) setDismissed(false);
  }, [dismissed, hovered, focused]);

  useEffect(() => {
    if (!shown) return;
    const putAway = () => {
      setPinned(false);
      setDismissed(true);
    };
    const pressed = (e: PointerEvent) => {
      // A press on the words is theirs to handle.
      if (!wordsRef.current?.contains(e.target as Node)) putAway();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // The key puts the picture away and does nothing else.
      e.stopPropagation();
      putAway();
    };
    document.addEventListener("pointerdown", pressed);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", pressed);
      document.removeEventListener("keydown", key, true);
    };
  }, [shown]);

  return (
    <p className="relative text-[11.5px] leading-snug text-mut">
      You&apos;ll sign in at your provider and may see{" "}
      <button
        ref={wordsRef}
        type="button"
        aria-describedby={pictureId}
        aria-expanded={shown}
        aria-controls={pictureId}
        className="cursor-help underline decoration-dotted underline-offset-2 hover:text-ink-2"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={() => {
          // A press pins it open. A press while it is pinned puts it away.
          setDismissed(pinned);
          setPinned(!pinned);
        }}
      >
        this warning
      </button>
      .
      <span
        id={pictureId}
        className={`pointer-events-none absolute inset-x-0 bottom-full z-10 mb-2 overflow-hidden rounded-lg border border-line-strong bg-sheet shadow-lg ${
          shown ? "block" : "hidden"
        }`}
      >
        <img
          src={CONSENT_WARNING.src}
          width={CONSENT_WARNING.width}
          height={CONSENT_WARNING.height}
          loading="lazy"
          alt="The warning. This app wants every private space you're in. Very few apps need this. If you don't know why this one does, deny access."
          className="block h-auto w-full"
        />
        <span className="block px-2.5 py-1.5 text-ink-2">
          {SITE_NAME} shows all your spaces, so it asks for all of them.
        </span>
      </span>
    </p>
  );
}

export function LoginWindow({
  onClose,
  closable,
  notice,
}: {
  onClose: () => void;
  closable: boolean;
  /** Why the window opened, when the user didn't open it. */
  notice?: string | null;
}) {
  const [identifier, setIdentifier] = useState("");
  const [mode, setMode] = useState<LoginMode>("explorer");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);

  /** Debounced suggestions from the spaces directory. */
  const [directoryQ, setDirectoryQ] = useState("");
  useEffect(() => {
    const t = setTimeout(
      () => setDirectoryQ(identifier.trim().replace(/^@/, "")),
      250,
    );
    return () => clearTimeout(t);
  }, [identifier]);
  const suggestions = useQuery({
    queryKey: ["space-directory", directoryQ],
    enabled: directoryQ.length >= 2 && !busy,
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) => searchSpaceAccounts(directoryQ, { signal }),
  });
  const showSuggestions =
    (suggestions.data?.length ?? 0) > 0 &&
    identifier.trim().replace(/^@/, "") !== suggestions.data?.[0]?.handle;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // startLogin redirects on success, so this only runs on failure.
      await startLogin(identifier.trim().replace(/^@/, ""), mode, currentReturnPath());
    } catch (err) {
      // An unknown handle is usually a typo, so say so. An invalid handle
      // shows startLogin's own error.
      setError(
        failure(
          err instanceof Error && isUnresolvedIdentity(err.message)
            ? "Couldn't find that account."
            : "Couldn't start signing in.",
          err,
        ),
      );
      setBusy(false);
    }
  };

  return (
    <div className="os-window w-full max-w-sm" data-front="true">
      <div className="os-titlebar !cursor-default">
        {closable ? (
          <button type="button" className="os-wbtn" aria-label="Close" onClick={onClose}>
            <CloseIcon size={7} strokeWidth={3} />
          </button>
        ) : (
          <span className="os-wbtn opacity-40" aria-hidden />
        )}
        <span className="text-[12px] font-semibold text-ink">Sign in</span>
      </div>
      <form onSubmit={submit} className="flex flex-col gap-4 p-5">
        {notice && (
          <p className="rounded-lg border border-amber/40 bg-amber-soft px-3 py-2 text-[12px] leading-relaxed text-ink-2">
            {notice}
          </p>
        )}
        <div className="flex items-center gap-2.5">
          <ComputerMark size={22} />
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="flex flex-col gap-1.5">
            <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
              your handle
            </span>
            <input
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            onKeyDown={(e) => {
              const first = suggestions.data?.[0];
              // Tab completes and Shift+Tab navigates back. Only complete on a
              // prefix match, since the directory's top result may only look
              // similar to what was typed.
              const typed = identifier.trim().replace(/^@/, "").toLowerCase();
              const completes = !!first && !!typed && first.handle.toLowerCase().startsWith(typed);
              if (e.key === "Tab" && !e.shiftKey && showSuggestions && completes) {
                setIdentifier(first.handle);
                e.preventDefault();
              }
            }}
            placeholder="handle"
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            autoFocus
            className="os-line-input w-full"
          />
          </label>
          {showSuggestions && (
            <div className="flex flex-col">
              {suggestions.data!.slice(0, 4).map((a) => (
                <button
                  key={a.did}
                  type="button"
                  className="flex items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-hover"
                  onClick={() => setIdentifier(a.handle)}
                >
                  {a.avatar ? (
                    <img src={a.avatar} alt="" className="size-4 shrink-0 rounded-full" />
                  ) : (
                    <span className="size-4 shrink-0 rounded-full bg-line" aria-hidden />
                  )}
                  {/* Long handles wrap at dots and the name moves below. */}
                  <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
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
        </div>

        <fieldset className="flex flex-col gap-2">
          {(Object.keys(LOGIN_MODE_LABELS) as LoginMode[]).map((m) => (
            <label
              key={m}
              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 ${
                mode === m ? "border-accent/50 bg-accent-soft" : "border-line"
              }`}
            >
              <input
                type="radio"
                name="mode"
                checked={mode === m}
                onChange={() => setMode(m)}
                className="mt-0.5"
              />
              <span>
                <span className="block text-[13px] font-medium text-ink">
                  {LOGIN_MODE_LABELS[m].label}
                </span>
                <span className="block text-[11.5px] leading-snug text-mut">
                  {LOGIN_MODE_LABELS[m].description}
                </span>
              </span>
            </label>
          ))}
        </fieldset>

        <ConsentHeadsUp />

        {error && <ErrorLine text={error.text} detail={error.detail} />}

        <button
          type="submit"
          className="os-btn w-full !py-2.5"
          disabled={busy || identifier.trim().length === 0}
        >
          {busy ? "redirecting…" : "continue"}
        </button>
        <nav className="flex justify-center gap-4 font-mono text-[10.5px] text-faint">
          <a href="/privacy" target="_blank" rel="noopener" className="hover:text-mut">
            privacy
          </a>
          <a href="/terms" target="_blank" rel="noopener" className="hover:text-mut">
            terms
          </a>
        </nav>
      </form>
    </div>
  );
}
