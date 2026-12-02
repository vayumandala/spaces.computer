/**
 * Deployment settings: name, origin, syncer and service accounts. The
 * defaults are for spaces.computer. A self-hosted build sets the
 * NEXT_PUBLIC_* variables at build time (see .env.example) and serves its
 * own copies of public/oauth-client-metadata*.json.
 */

function env(value: string | undefined, fallback: string): string {
  const v = value?.trim();
  return v ? v : fallback;
}

/**
 * A service account's DID. The built-in DID belongs to the default handle,
 * so a custom handle requires its own DID.
 */
function accountDid(did: string | undefined, handle: string | undefined, fallback: string, name: string): string {
  const v = did?.trim();
  if (v) return v;
  if (handle?.trim()) throw new Error(`${name} is required when its handle is set.`);
  return fallback;
}

/** Shown in the title bar, the menu bar and report screens. */
export const SITE_NAME = env(process.env.NEXT_PUBLIC_SITE_NAME, "spaces.computer");

/** The origin the app is served from, with no trailing slash. */
export const SITE_ORIGIN = env(process.env.NEXT_PUBLIC_SITE_ORIGIN, "https://spaces.computer").replace(/\/+$/, "");

/**
 * The picture a link to the site is shared with. The file is in public/,
 * and the size here has to match it.
 */
export const LINK_PREVIEW_IMAGE = { url: "/og.png", width: 2240, height: 1260 } as const;

/** The syncer's public host: its did:web and its HTTPS endpoint. */
export const SYNCER_HOST = env(process.env.NEXT_PUBLIC_SYNCER_HOST, "syncer.spaces.computer");

/** The account that receives Send feedback chats. */
export const FEEDBACK_HANDLE = env(process.env.NEXT_PUBLIC_FEEDBACK_HANDLE, "feedback.spaces.computer");

/** DID for FEEDBACK_HANDLE. Feedback chats are addressed to it. */
export const FEEDBACK_DID = accountDid(
  process.env.NEXT_PUBLIC_FEEDBACK_DID,
  process.env.NEXT_PUBLIC_FEEDBACK_HANDLE,
  "did:plc:v4aen2l63dymyuwszmxthe7c",
  "NEXT_PUBLIC_FEEDBACK_DID",
);

/** The account that receives reports. */
export const MODERATION_HANDLE = env(process.env.NEXT_PUBLIC_MODERATION_HANDLE, "moderation.spaces.computer");

/** DID for MODERATION_HANDLE. Reports are addressed to it. */
export const MODERATION_DID = accountDid(
  process.env.NEXT_PUBLIC_MODERATION_DID,
  process.env.NEXT_PUBLIC_MODERATION_HANDLE,
  "did:plc:brpun3bytjxxj6mvjlsracai",
  "NEXT_PUBLIC_MODERATION_DID",
);

/** Handle typeahead for accounts on spaces hosts. Empty disables it. */
export const SPACES_DIRECTORY_URL = (process.env.NEXT_PUBLIC_SPACES_DIRECTORY_URL ?? "https://spaces.didectory.com").trim();

/** The address if it is an https URL with a host, otherwise "". */
export function httpsUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && url.hostname ? url.href : "";
  } catch {
    return "";
  }
}

/**
 * The host of an address, which may be relative to this site. "" if it
 * can't be read.
 */
export function hostOf(value: string): string {
  try {
    return new URL(value.trim(), SITE_ORIGIN).host;
  } catch {
    return "";
  }
}

/**
 * Where this deployment's source is. About this computer links to it.
 * Empty, or anything but an https address, shows no link.
 */
export const SOURCE_URL = httpsUrl(process.env.NEXT_PUBLIC_SOURCE_URL ?? "https://github.com/vayumandala/spaces.computer");
