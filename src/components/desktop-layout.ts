/**
 * Desktop icon grid shared by the volumes layer and the files layer. On a
 * phone both use one grid, with apps and the drive first and files after.
 */

/** Size of one desktop icon, including its label. */
export const ICON_W = 118;
export const ICON_H = 116;
/** Below this width, ignore stored positions and lay icons out in a grid. */
export const NARROW = 640;
const EDGE = 12;
const GAP = 8;
const TOP = 10;

function phoneGrid(count: number, width: number) {
  const perRow = Math.max(1, Math.floor((width - EDGE) / (ICON_W + GAP)));
  return { perRow, rows: Math.ceil(count / perRow) };
}

/** Position of the i-th icon in the phone grid. */
export function phoneSlot(i: number, width: number) {
  const { perRow } = phoneGrid(0, width);
  return {
    x: EDGE + (i % perRow) * (ICON_W + GAP),
    y: TOP + Math.floor(i / perRow) * (ICON_H + GAP),
  };
}

/** Icon count in the volumes layer. Nine apps plus the drive when signed in. */
function desktopItemCount(signedIn: boolean) {
  return signedIn ? 10 : 1;
}

/** On a phone, files start below the last row of app icons. */
export function phoneFilesTop(signedIn: boolean, width: number) {
  const { rows } = phoneGrid(desktopItemCount(signedIn), width);
  return TOP + rows * (ICON_H + GAP) - 2;
}
