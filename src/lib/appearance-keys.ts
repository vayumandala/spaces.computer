/**
 * Storage keys and accent names. Kept apart from appearance.ts so the root
 * layout (a server component) can import them without the React hooks.
 */
export const THEME_KEY = "atproto-space-os-theme";
export const ACCENT_KEY = "atproto-space-os-accent";

/** The accent presets, in the order shown. Cyan is the default. */
export const ACCENTS = ["cyan", "yellow", "bone", "green", "orange", "amber"] as const;
