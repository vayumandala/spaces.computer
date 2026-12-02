"use client";

/**
 * Turns notifications on and off for this device. The browser's push
 * service holds the subscription. The syncer keeps a copy so it can send
 * notifications when no tab is open (see live.ts).
 */

import { useCallback, useEffect, useState } from "react";
import { useAuthStore } from "@/stores/auth";
import { reconnectLive, removePushFromSyncer } from "@/lib/spaces/live";
import {
  browserPushAvailability,
  isPushLeaving,
  markPushLeaving,
  releaseOtherOwners,
  parsePushRecord,
  readLocalPush,
  urlBase64ToBytes,
  usePushStatus,
  writeLocalPush,
} from "@/lib/push-state";

/** What Settings shows for this device. */
export type PushState = "on" | "off" | "blocked" | "install" | "unsupported";

/** The service worker registration, if any. Does not wait for one. */
const registration = () => navigator.serviceWorker.getRegistration("/");

/**
 * Requests permission, subscribes with the push service and registers the
 * subscription with the syncer. Needs the syncer's public key from its hello.
 */
export async function enablePush(did: string): Promise<"on" | "off" | "blocked"> {
  const key = usePushStatus.getState().vapidKey;
  if (!key) throw new Error("Not connected to live updates yet.");
  const permission = await Notification.requestPermission();
  // A dismissed prompt can be shown again, so it maps to "off", not "blocked".
  if (permission !== "granted") return permission === "denied" ? "blocked" : "off";
  const reg = (await registration()) ?? (await navigator.serviceWorker.ready);
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(key) }));
  const record = parsePushRecord(sub.toJSON());
  if (!record) throw new Error("Couldn't subscribe to notifications.");
  // The account signed out while the prompt was open. Drop the subscription.
  if (isPushLeaving(did) || !useAuthStore.getState().sessions.some((s) => s.did === did)) {
    await sub.unsubscribe().catch(() => false);
    throw new Error("Signed out.");
  }
  releaseOtherOwners(did, record.endpoint);
  writeLocalPush(did, record);
  // The subscription is sent on the next stream, so reconnect now.
  reconnectLive(did);
  return "on";
}

/** Unsubscribes from the push service and removes the subscription from the syncer. */
export async function disablePush(did: string): Promise<void> {
  const stored = readLocalPush(did);
  writeLocalPush(did, null);
  try {
    await (await registration())?.pushManager.getSubscription().then((sub) => sub?.unsubscribe());
  } catch {
    // already gone
  }
  if (stored) await removePushFromSyncer(did, stored.endpoint);
}

/** Notification state and on/off actions for Settings. */
export function usePushControl(did: string | null) {
  const revision = usePushStatus((s) => s.revision);
  const vapidKey = usePushStatus((s) => s.vapidKey);
  const [state, setState] = useState<PushState>("off");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const availability = browserPushAvailability();
    if (availability !== "available") setState(availability);
    else if (Notification.permission === "denied") setState("blocked");
    else setState(did && readLocalPush(did) && Notification.permission === "granted" ? "on" : "off");
  }, [did, revision]);

  const turnOn = useCallback(async () => {
    if (!did) return;
    setBusy(true);
    setError(null);
    try {
      setState(await enablePush(did));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't turn notifications on.");
    } finally {
      setBusy(false);
    }
  }, [did]);

  const turnOff = useCallback(async () => {
    if (!did) return;
    setBusy(true);
    setError(null);
    try {
      await disablePush(did);
      setState("off");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't turn notifications off.");
    } finally {
      setBusy(false);
    }
  }, [did]);

  return { state, busy, error, ready: vapidKey !== null, turnOn, turnOff };
}

export { clearPushLeaving } from "@/lib/push-state";

/** On sign-out, stops notifications for this account on this device. */
export async function forgetPush(did: string): Promise<void> {
  markPushLeaving(did);
  if (!readLocalPush(did)) return;
  await disablePush(did);
}
