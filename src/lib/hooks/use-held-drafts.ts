"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { HeldDrafts } from "@/lib/held-drafts";
import { registerCloseGuard } from "@/stores/windows";

/** An editor's held drafts for the signed-in account (held-drafts.ts). */
export function useHeldDrafts<D>(app: string, did: string | null | undefined, based = false): HeldDrafts<D> {
  const [byAccount] = useState(() => new Map<string, HeldDrafts<D>>());
  const key = `${did ?? ""} ${app}`;
  let held = byAccount.get(key);
  if (!held) {
    held = new HeldDrafts<D>(app, did ?? null, based);
    byAccount.set(key, held);
  }
  return held;
}

/**
 * Registers a close guard so dock close, Close all and sign-out save an
 * editor's drafts first. `saveAll` saves every held draft and returns true
 * when none are left. If a save fails, the window stays open with the error.
 */
export function useHeldGuard(winId: string, saveAll: () => Promise<boolean>): void {
  const ref = useRef(saveAll);
  useLayoutEffect(() => {
    ref.current = saveAll;
  });
  useEffect(() => registerCloseGuard(winId, async () => ((await ref.current()) ? () => {} : false)), [winId]);
}
