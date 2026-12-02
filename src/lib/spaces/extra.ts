/**
 * Record fields this app doesn't read, possibly written by another client.
 * Edits rewrite the whole record, so these are kept and written back
 * unchanged.
 */

/** The record's fields not in `known`, or undefined if there are none. */
export function extraFields(
  value: Record<string, unknown>,
  known: readonly string[],
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (!known.includes(k)) out[k] = v;
  return Object.keys(out).length > 0 ? out : undefined;
}
