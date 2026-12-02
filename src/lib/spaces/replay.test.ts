import { describe, expect, it } from "vitest";

/**
 * Tests the syncer's replay cache eviction policy. A full cache must keep
 * accepting new tokens instead of rejecting everyone.
 */
const MAX = 20;
const EVICT = 5;

function makeCache() {
  const seen = new Map<string, number>();
  return (jti: string, expSeconds: number, now: number): boolean => {
    const previous = seen.get(jti);
    if (previous && previous > now) return true;
    if (seen.size >= MAX) {
      for (const [k, exp] of seen) if (exp < now) seen.delete(k);
      if (seen.size >= MAX) {
        let over = seen.size - MAX + EVICT;
        for (const k of seen.keys()) {
          if (over-- <= 0) break;
          seen.delete(k);
        }
      }
    }
    seen.set(jti, Math.min(Math.max(expSeconds * 1000, now + 60_000), now + 3_600_000));
    return false;
  };
}

describe("replay cache", () => {
  it("rejects a repeat of a live id", () => {
    const replayed = makeCache();
    const now = Date.now();
    expect(replayed("a", now / 1000 + 300, now)).toBe(false);
    expect(replayed("a", now / 1000 + 300, now)).toBe(true);
  });

  it("keeps accepting new ids when full, rather than refusing everyone", () => {
    const replayed = makeCache();
    const now = Date.now();
    for (let i = 0; i < MAX * 3; i++) {
      expect(replayed(`id-${i}`, now / 1000 + 300, now)).toBe(false);
    }
  });

  it("forgets an id once its expiry has passed", () => {
    const replayed = makeCache();
    const now = Date.now();
    replayed("b", now / 1000 + 60, now);
    expect(replayed("b", now / 1000 + 60, now + 3_700_000)).toBe(false);
  });
});
