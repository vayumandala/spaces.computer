"use client";

/**
 * OAuth callback. Completes the code exchange, stores and enriches the
 * session, and returns the user to the desktop.
 */

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { callbackFailureMessage, processCallback } from "@/lib/auth/oauth-client";
import { enrichSession } from "@/lib/auth/session-manager";
import { consumeReturnPath } from "@/lib/auth/return-path";
import { useAuthStore } from "@/stores/auth";

type State =
  | { phase: "processing" }
  | { phase: "error"; message: string }
  | { phase: "no-params" };

export default function AuthCallbackPage() {
  const [state, setState] = useState<State>({ phase: "processing" });
  const router = useRouter();
  const addSession = useAuthStore((s) => s.addSession);
  const updateSession = useAuthStore((s) => s.updateSession);
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return; // strict-mode double-invoke guard
    ran.current = true;

    (async () => {
      try {
        const result = await processCallback();
        if (!result) {
          setState({ phase: "no-params" });
          return;
        }
        addSession(result.session);
        const returnTo = consumeReturnPath();
        router.replace(returnTo ?? "/");
        // Enrichment runs after navigation. Failures are ignored.
        void enrichSession(result.session).then((patch) => {
          if (Object.keys(patch).length > 0) {
            updateSession(result.session.did, patch);
          }
        });
      } catch (error) {
        setState({ phase: "error", message: callbackFailureMessage(error) });
      }
    })();
  }, [addSession, updateSession, router]);

  return (
    <main className="os-desktop flex min-h-dvh items-center justify-center p-4">
      <div className="os-window w-full max-w-sm" data-front="true">
        <div className="os-titlebar !cursor-default">
          <span className="os-wbtn opacity-40" aria-hidden />
          <span className="text-[12px] font-semibold text-ink">Signing in</span>
        </div>
        <div className="flex flex-col gap-3 p-5 text-center">
          {state.phase === "processing" && (
            <p className="text-[13px] text-mut">
              Signing in&hellip;
            </p>
          )}
          {state.phase === "no-params" && (
            <>
              <p className="text-[13px] text-mut">
                No sign-in in progress.
              </p>
              <Link href="/" className="os-link text-[12.5px]">
                Back to the desktop
              </Link>
            </>
          )}
          {state.phase === "error" && (
            <>
              <p className="text-[13px] font-semibold text-red">Sign-in failed</p>
              <p className="text-[12px] text-mut">{state.message}</p>
              <Link href="/" className="os-link text-[12.5px]">
                Back to the desktop
              </Link>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
