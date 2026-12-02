"use client";

/**
 * Who can read the home space, for the apps that live in it. Returns a
 * result only after both the space policy and the member list have loaded.
 * The sharing and settings panels invalidate the same queries, so changes
 * there show up here.
 */

import { useQuery } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { useSpaceAccess } from "@/lib/hooks/use-spaces";
import { useChatMembers } from "@/lib/hooks/use-chat-members";
import { describeSpace, type SpaceMember } from "@/lib/spaces/client";
import { homeSpaceUri } from "@/lib/spaces/home";
import type { SpacePolicy } from "@/lib/spaces/config";

export interface HomePrivacy {
  /** Short label for a footer or chip. */
  label: string;
  /** "private" when only you can read, otherwise "shared". */
  kind: "private" | "shared";
}

export const spaceConfigKey = (did: string, space: string) => ["space-config", did, space] as const;

/**
 * A space's config, which only its owner can fetch. The sharing and
 * settings panels invalidate this key when they change it.
 */
export function useSpaceConfig(did: string | null, space: string, enabled: boolean) {
  return useQuery({
    queryKey: spaceConfigKey(did ?? "", space),
    enabled: !!did && !!space && enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const f = await getSessionFetch(did!);
      if (!f) return null;
      return (await describeSpace(f, null, space)).config;
    },
  });
}

export function useHomePrivacy(): HomePrivacy | null {
  const session = useActiveSession();
  const did = session?.did ?? null;
  const space = did ? homeSpaceUri(did) : "";
  const access = useSpaceAccess(space || null);
  const ready = access.data?.state === "ready";
  const members = useChatMembers(did, space, !!did && ready);
  const config = useSpaceConfig(did, space, ready);
  if (!did) return null;
  if (access.data?.state === "error") return UNKNOWN;
  if (!ready) return null;
  return homePrivacyFrom(
    {
      policy: config.isError || config.data === null ? "failed" : (config.data?.policy ?? null),
      members: members.isError ? "failed" : (members.data ?? null),
    },
    did,
  );
}

const UNKNOWN: HomePrivacy = { label: "Readers unknown", kind: "shared" };

/**
 * Privacy from the home space's read policy and, for a member list, its
 * members. Null while a needed lookup is still loading. A failed lookup is
 * "Readers unknown", and members are only needed for a member list.
 */
export function homePrivacyFrom(
  input: {
    policy: SpacePolicy | "failed" | null;
    members: Pick<SpaceMember, "did" | "read" | "flagsKnown">[] | "failed" | null;
  },
  did: string,
): HomePrivacy | null {
  const { policy, members } = input;
  if (policy === null) return null;
  if (policy === "only-me") return { label: "Private", kind: "private" };
  if (policy === "public") return { label: "Public", kind: "shared" };
  if (policy === "managing-app") return { label: "Readers set by an app", kind: "shared" };
  if (policy !== "member-list") return UNKNOWN;
  if (members === "failed") return UNKNOWN;
  if (members === null) return null;
  return memberListPrivacy(members, did);
}

/**
 * Privacy of a member-list space. A member with unreported flags may be a
 * reader, so any such member makes the result "Readers unknown".
 */
export function memberListPrivacy(members: Pick<SpaceMember, "did" | "read" | "flagsKnown">[], did: string): HomePrivacy {
  const others = members.filter((m) => m.did !== did);
  if (others.some((m) => !m.flagsKnown)) return { label: "Readers unknown", kind: "shared" };
  const readers = others.filter((m) => m.read).length;
  if (readers > 0) {
    return { label: `Shared with ${readers} ${readers === 1 ? "person" : "people"}`, kind: "shared" };
  }
  return { label: "Private", kind: "private" };
}
