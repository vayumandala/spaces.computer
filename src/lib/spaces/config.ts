/**
 * Normalizes a space's policy from com.atproto.space.getSpace (alpha). The
 * response has one `policy` object whose $type is personalspace, memberspace
 * or managedspace. The UI reads policies only through here, so an unknown
 * policy or odd value shows as "unknown" instead of crashing.
 */

export const PERSONAL_POLICY = "com.atproto.personalspace.policy";
export const MEMBER_POLICY = "com.atproto.memberspace.policy";
export const MANAGED_POLICY = "com.atproto.managedspace.policy";

export type SpacePolicyKind = "personal" | "member" | "managed" | "unknown";

/** Read or write access, in the UI's terms. */
export type SpacePolicy = "only-me" | "public" | "member-list" | "managing-app" | "unknown";

export interface NormalizedSpaceConfig {
  kind: SpacePolicyKind;
  /** Who may read. */
  policy: SpacePolicy;
  /** Whose writes are tracked and forwarded. */
  writePolicy: SpacePolicy;
  /** Service identifier of the managing app (managedspace only). */
  managingApp?: string;
  /** OAuth client_ids allowed to read (memberspace only). Absent means any app. */
  allowedApps?: string[];
  /** The policy object as received, for the raw view and for saving it back unchanged. */
  raw: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function normalizePolicy(v: unknown): Omit<NormalizedSpaceConfig, "raw"> {
  const type = isRecord(v) && typeof v.$type === "string" ? v.$type : null;
  if (!isRecord(v)) return { kind: "unknown", policy: "unknown", writePolicy: "unknown" };
  switch (type) {
    case PERSONAL_POLICY:
      return { kind: "personal", policy: "only-me", writePolicy: "only-me" };
    case MEMBER_POLICY: {
      const allowedApps = Array.isArray(v.allowedApps)
        ? v.allowedApps.filter((x): x is string => typeof x === "string")
        : undefined;
      return {
        kind: "member",
        policy: v.publicRead === true ? "public" : "member-list",
        writePolicy: v.publicWrite === true ? "public" : "member-list",
        ...(allowedApps ? { allowedApps } : {}),
      };
    }
    case MANAGED_POLICY:
      return {
        kind: "managed",
        policy: "managing-app",
        writePolicy: "managing-app",
        ...(typeof v.managingApp === "string" ? { managingApp: v.managingApp } : {}),
      };
    default:
      return { kind: "unknown", policy: "unknown", writePolicy: "unknown" };
  }
}

/** Normalize a getSpace response body ({ uri, policy }). */
export function normalizeSpaceConfig(body: unknown): NormalizedSpaceConfig {
  const policy = isRecord(body) ? body.policy : undefined;
  return { ...normalizePolicy(policy), raw: policy ?? null };
}

/**
 * Label for how many people can read a space. Only a member-list read policy
 * makes the listed people the whole audience. Under any other policy the
 * count is only who is listed.
 */
export function audienceLabel(count: number, readers: SpacePolicy): string {
  if (readers === "public") return `${count === 1 ? "you" : `${count} people`} · anyone can read`;
  if (readers !== "member-list") return `${count} listed`;
  return count === 1 ? "Only you" : `${count} people`;
}
