/**
 * The add line's value once a submitted entry is saved. `edits` counts
 * changes to the line, and `submittedAt` is that count when the entry was
 * submitted. Any typing since then stays in the line, even the same text.
 */
export function afterSaved(current: string, edits: number, submittedAt: number): string {
  return edits === submittedAt ? "" : current;
}
