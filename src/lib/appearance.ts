/**
 * Theme (light, dark or system) and accent. Both are stored per browser in
 * localStorage and applied as data attributes on the root element. The root
 * attributes are the source of truth.
 */

import { useSyncExternalStore } from "react";
import { ACCENT_KEY, ACCENTS, THEME_KEY } from "./appearance-keys";

export { ACCENT_KEY, ACCENTS, THEME_KEY };

/** "system" means no attribute is set and the CSS follows the OS. */
export type Theme = "light" | "dark" | "system";
export const THEMES: readonly { value: Theme; label: string }[] = [
  { value: "light", label: "light" },
  { value: "dark", label: "dark" },
  { value: "system", label: "system" },
];

export type Accent = (typeof ACCENTS)[number];
export const DEFAULT_ACCENT: Accent = "cyan";
/** Swatch color for each preset on the dark palette. */
export const ACCENT_SWATCH: Record<Accent, string> = {
  cyan: "#22d3ee",
  yellow: "#f4c430",
  bone: "#e8e5dd",
  green: "#34d399",
  orange: "#f97316",
  amber: "#f59e0b",
};

export function isAccent(v: unknown): v is Accent {
  return typeof v === "string" && (ACCENTS as readonly string[]).includes(v);
}

/** Only light and dark are stored. "system" is stored as no value. */
export function isStoredTheme(v: unknown): v is "light" | "dark" {
  return v === "light" || v === "dark";
}

/** Maps a stored value to a theme, defaulting to "system". */
export function themeFromStored(v: unknown): Theme {
  return isStoredTheme(v) ? v : "system";
}

/** Maps a stored value to an accent, defaulting to DEFAULT_ACCENT. */
export function accentFromStored(v: unknown): Accent {
  return isAccent(v) ? v : DEFAULT_ACCENT;
}

function root(): HTMLElement | null {
  return typeof document === "undefined" ? null : document.documentElement;
}

function store(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage unavailable. The choice still applies to this page.
  }
}

export function readTheme(): Theme {
  return themeFromStored(root()?.dataset.theme);
}

export function setTheme(theme: Theme): void {
  const el = root();
  if (!el) return;
  if (theme === "system") delete el.dataset.theme;
  else el.dataset.theme = theme;
  store(THEME_KEY, theme === "system" ? null : theme);
}

/** The palette currently shown, resolving "system" from the OS. */
export function resolvedTheme(): "light" | "dark" {
  const chosen = readTheme();
  if (chosen !== "system") return chosen;
  // Dark is the default. Use light only when the system prefers it.
  return typeof window !== "undefined" &&
    window.matchMedia("(prefers-color-scheme: light)").matches
    ? "light"
    : "dark";
}

export function readAccent(): Accent {
  return accentFromStored(root()?.dataset.accent);
}

export function setAccent(accent: Accent): void {
  const el = root();
  if (!el) return;
  if (accent === DEFAULT_ACCENT) delete el.dataset.accent;
  else el.dataset.accent = accent;
  store(ACCENT_KEY, accent === DEFAULT_ACCENT ? null : accent);
}

/** Calls onChange when the root's theme or accent attribute changes. */
function subscribe(onChange: () => void): () => void {
  const el = root();
  if (!el) return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(el, { attributes: true, attributeFilter: ["data-theme", "data-accent"] });
  return () => observer.disconnect();
}

const serverTheme = (): Theme => "system";
const serverAccent = (): Accent => DEFAULT_ACCENT;

/** Current theme choice. Server and first client render return "system". */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, readTheme, serverTheme);
}

/** Current accent. Server and first client render return the default. */
export function useAccent(): Accent {
  return useSyncExternalStore(subscribe, readAccent, serverAccent);
}
