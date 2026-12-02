/**
 * Moves unsent chat text (os-chat-draft:) and held editor drafts
 * (os-unsaved:) from storage keys with an old-form space URI (before
 * at:space/) to the new form. Runs once per page load, before either is
 * read. An existing new key wins. Remove together with old-form parsing.
 */

const OLD_SPACE = /at:\/\/(did:[a-z]+:[A-Za-z0-9._:%-]+)\/space\//g;
const PREFIXES = ["os-chat-draft:", "os-unsaved:"];

/** Rewrites every old-form space URI in `key` to the new form. */
export function legacyKeyToNew(key: string): string {
  return key.replace(OLD_SPACE, "at:space/$1/");
}

let moved = false;

export function moveLegacySpaceKeys(given?: Storage): void {
  if (moved) return;
  moved = true;
  try {
    // Accessing localStorage throws when storage is denied.
    const storage = given ?? globalThis.localStorage;
    if (!storage) return;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(
      (k): k is string => k !== null && PREFIXES.some((p) => k.startsWith(p)) && k.includes("/space/"),
    );
    for (const old of keys) {
      const next = legacyKeyToNew(old);
      if (next === old) continue;
      const value = storage.getItem(old);
      if (value !== null && storage.getItem(next) === null) storage.setItem(next, value);
      storage.removeItem(old);
    }
  } catch {
    // Storage unavailable or full. The old keys stay as they are.
  }
}

/** For tests: allow the migration to run again. */
export function resetLegacySpaceKeys(): void {
  moved = false;
}
