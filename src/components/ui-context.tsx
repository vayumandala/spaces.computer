"use client";

/**
 * Desktop actions available to any window: open sign-in, the mount dialog
 * or the new-space dialog, plus the current wallpaper. Provided by the
 * Desktop shell.
 */

import { createContext, useContext } from "react";

export interface UiActions {
  openLogin: () => void;
  openMount: () => void;
  /** Follow a link in content. Bookmarks open just the record window. */
  browseLink: (identifier: string, recordOnly?: boolean) => boolean;
  /** Optional space type to preset, e.g. from lexicon.store. */
  openNewSpace: (presetType?: string) => void;
  /** The current wallpaper (static under reduced motion), or null. */
  wallpaper: string | null;
  /** Opens the image picker. The desktop saves the chosen image. */
  chooseWallpaper: () => void;
  clearWallpaper: () => void;
}

const UiContext = createContext<UiActions>({
  openLogin: () => {},
  openMount: () => {},
  browseLink: () => false,
  openNewSpace: () => {},
  wallpaper: null,
  chooseWallpaper: () => {},
  clearWallpaper: () => {},
});

export const UiProvider = UiContext.Provider;
export function useUi(): UiActions {
  return useContext(UiContext);
}
