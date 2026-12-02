"use client";

import { useEffect } from "react";
import { isMissingScript, STALE_RELOAD_KEY, staleReloadDue } from "@/lib/stale-build";

/**
 * Catches render errors so a bad record from another writer shows this
 * instead of a blank page. When a script failed to load, the tab reloads
 * itself, at most once a minute, and the button reloads too.
 */
export default function DesktopError({ error, reset }: { error: Error; reset: () => void }) {
  const stale = isMissingScript(error);
  useEffect(() => {
    if (!stale) return;
    try {
      if (!staleReloadDue(sessionStorage.getItem(STALE_RELOAD_KEY), Date.now())) return;
      sessionStorage.setItem(STALE_RELOAD_KEY, String(Date.now()));
    } catch {
      // Without storage there is no telling a first failure from a repeat, so the button is left to the person.
      return;
    }
    window.location.reload();
  }, [stale]);
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-canvas p-6 text-ink">
      <span className="text-[14px]">{stale ? "This page is from an older version." : "Something went wrong."}</span>
      {!stale && <span className="max-w-[48ch] text-center font-mono text-[11px] text-mut">{error.message}</span>}
      <button type="button" className="os-btn" onClick={stale ? () => window.location.reload() : reset}>
        {stale ? "reload" : "try again"}
      </button>
    </div>
  );
}
