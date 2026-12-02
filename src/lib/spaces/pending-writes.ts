/**
 * Writes in flight, so sign-out can wait for them. Windows save on close,
 * and those saves must reach the host before the session is revoked.
 */
const inFlight = new Set<Promise<unknown>>();

/** Track a write until it resolves or rejects. */
export function trackWrite<T>(p: Promise<T>): Promise<T> {
  inFlight.add(p);
  void p.catch(() => {}).finally(() => inFlight.delete(p));
  return p;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Wait until no write has been in flight for a full grace period. A window
 * fires its last save shortly after it closes, and queued saves start only
 * after the previous one finishes, so the grace period is applied after
 * every drain. Capped at `maxMs` so an unresponsive host cannot block
 * sign-out.
 */
export async function settleWrites(graceMs = 250, maxMs = 5_000): Promise<void> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    await sleep(graceMs);
    if (inFlight.size === 0 || Date.now() >= deadline) return;
    await Promise.race([Promise.allSettled([...inFlight]), sleep(Math.max(0, deadline - Date.now()))]);
    if (Date.now() >= deadline) return;
  }
}
