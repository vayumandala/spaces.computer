/**
 * Cleans names, titles and labels written by other people for display on
 * one line. Removes direction overrides, isolates and marks (U+202A-202E,
 * U+2066-2069, U+200E, U+200F, U+061C) and invisible spacers (U+200B,
 * U+2060, U+FEFF, U+180E). Keeps the joiners U+200C and U+200D.
 */
const HIDDEN = /[؜᠎​‎‏‪-‮⁠⁦-⁩﻿]/g;

export function plainLabel(text: string): string {
  return text.replace(HIDDEN, "").replace(/\s+/g, " ").trim();
}

const TRAILING_PUNCT = new Set([".", ",", ";", ":", "!", "?"]);

/**
 * Strips trailing ".,;:!?" from a word. Walks backwards because the regex
 * /[.,;:!?]+$/ is quadratic on long runs of punctuation mid-word, which
 * another app's note can contain.
 */
export function stripTrailingPunct(w: string): string {
  let end = w.length;
  while (end > 0 && TRAILING_PUNCT.has(w[end - 1])) end--;
  return end === w.length ? w : w.slice(0, end);
}
