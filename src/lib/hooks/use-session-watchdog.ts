"use client";

/**
 * Detects expired sessions. Otherwise the desktop would still show a handle
 * while every call fails. Checks on mount, on tab focus and periodically.
 * When the session is gone, it reports it and clears the session.
 */

import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { probeSession } from "@/lib/auth/oauth-client";
import { useAuthStore } from "@/stores/auth";
import { forgetLocalSession } from "@/lib/auth/end-session";
import { clearPushLeaving, forgetPush } from "@/lib/push";
import { forgetSyncerFilter } from "@/lib/push-state";
import { settleWrites } from "@/lib/spaces/pending-writes";
import { useWindows } from "@/stores/windows";

const CHECK_EVERY_MS = 10 * 60_000;
/** Delay before rechecking, long enough to ride out a brief network blip. */
const CONFIRM_AFTER_MS = 5_000;

export function useSessionWatchdog(did: string | null, onExpired: () => void) {
  const queryClient = useQueryClient();
  const notified = useRef<string | null>(null);

  useEffect(() => {
    if (!did) {
      // Reset on sign-out so a later expiry of the same account is reported.
      notified.current = null;
      return;
    }
    let cancelled = false;

    const gone = async () => {
      const { outcome } = await probeSession(did).catch(
        () => ({ outcome: "failed" as const }),
      );
      // Only a "revoked" response from the token endpoint means the session
      // expired. Other failures (unreachable server, network blip) don't count.
      return outcome === "revoked" ? "gone" : outcome === "dropped" ? "dropped" : "here";
    };

    const check = async () => {
      if (cancelled) return;
      const first = await gone();
      if (first === "here") return;
      if (cancelled || notified.current === did) return;
      // Confirm a revocation with a second check after a pause. Skip this for
      // a session the library dropped, since it's already gone from storage
      // and a second check would return "failed".
      if (first !== "dropped") {
        await new Promise((r) => setTimeout(r, CONFIRM_AFTER_MS));
        if (cancelled) return;
        if ((await gone()) === "here") return;
        if (cancelled) return;
      }
      if (notified.current === did) return;
      notified.current = did;
      // Close windows and flush their writes while the credentials are still
      // available, then clear local state. After a real revocation the writes
      // fail; after a library drop they can succeed. Failed drafts stay held
      // for this account (held-drafts.ts).
      useWindows.getState().closeAll();
      await settleWrites();
      if (cancelled) return;
      // Stop push to this device, as on sign-out. The browser subscription is
      // removed right away. The syncer request may fail with an expired
      // session (the syncer drops the device on its next failed push), so it
      // gets a 5 second timeout.
      try {
        await Promise.race([forgetPush(did).catch(() => {}), new Promise((r) => setTimeout(r, 5_000))]);
      } finally {
        // Always clear the flag so a later sign-in on this page isn't marked as leaving.
        clearPushLeaving(did);
      }
      if (cancelled) return;
      // Keep unsent chat text for the next sign-in, since the user didn't sign out.
      forgetLocalSession(did, { expired: true });
      forgetSyncerFilter(did);
      queryClient.clear();
      onExpired();
    };

    void check();
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    const timer = setInterval(() => void check(), CHECK_EVERY_MS);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
  }, [did, onExpired, queryClient]);
}
