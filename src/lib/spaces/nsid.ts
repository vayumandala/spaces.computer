/**
 * NSID validation, per the AT Protocol spec. An NSID is a reversed domain
 * authority plus a name (`com.example.thing`).
 */

const MAX_NSID = 317;
const MAX_AUTHORITY = 253;
const MAX_SEGMENT = 63;

export function isValidNsid(value: string): boolean {
  if (!value || value.length > MAX_NSID) return false;

  const segments = value.split(".");
  // A domain authority (2+ segments) plus a name.
  if (segments.length < 3) return false;

  const name = segments[segments.length - 1];
  const authority = segments.slice(0, -1);
  if (authority.join(".").length > MAX_AUTHORITY) return false;

  for (let i = 0; i < authority.length; i++) {
    const segment = authority[i];
    if (segment.length === 0 || segment.length > MAX_SEGMENT) return false;
    if (!/^[a-zA-Z0-9-]+$/.test(segment)) return false;
    if (segment.startsWith("-") || segment.endsWith("-")) return false;
    if (i === 0 && /^[0-9]/.test(segment)) return false;
  }

  if (name.length === 0 || name.length > MAX_SEGMENT) return false;
  return /^[a-zA-Z]+$/.test(name);
}
