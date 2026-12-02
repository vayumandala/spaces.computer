import { describe, expect, it } from "vitest";
import {
  ACCENTS,
  ACCENT_SWATCH,
  DEFAULT_ACCENT,
  THEMES,
  accentFromStored,
  isAccent,
  isStoredTheme,
  themeFromStored,
} from "./appearance";

describe("appearance", () => {
  it("reads a stored theme as itself and anything else as system", () => {
    expect(themeFromStored("light")).toBe("light");
    expect(themeFromStored("dark")).toBe("dark");
    expect(themeFromStored(undefined)).toBe("system");
    expect(themeFromStored("system")).toBe("system");
    expect(themeFromStored("blue")).toBe("system");
    expect(isStoredTheme("system")).toBe(false);
  });

  it("offers the three theme choices", () => {
    expect(THEMES.map((t) => t.value)).toEqual(["light", "dark", "system"]);
  });

  it("reads a known accent and falls back to the default", () => {
    for (const a of ACCENTS) expect(accentFromStored(a)).toBe(a);
    expect(accentFromStored(undefined)).toBe(DEFAULT_ACCENT);
    expect(accentFromStored("magenta")).toBe(DEFAULT_ACCENT);
    expect(isAccent("cyan")).toBe(true);
    expect(isAccent(3)).toBe(false);
  });

  it("has a swatch for every preset", () => {
    for (const a of ACCENTS) expect(ACCENT_SWATCH[a]).toMatch(/^#[0-9a-f]{6}$/);
  });
});
