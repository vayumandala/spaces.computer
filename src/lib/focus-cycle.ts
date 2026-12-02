/**
 * Where Tab goes inside a dialog with `count` focusable items, from item
 * `at` (-1 when focus is outside them). Shift+Tab goes back. Both ends wrap.
 */
export function nextInCycle(count: number, at: number, back: boolean): number {
  if (count <= 0) return -1;
  if (back) return at <= 0 ? count - 1 : at - 1;
  return at < 0 || at >= count - 1 ? 0 : at + 1;
}
