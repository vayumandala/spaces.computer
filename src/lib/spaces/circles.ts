"use client";

/**
 * Circles are named groups of people (Family, Climbing crew), stored as
 * computer.spaces.circle records in the home space. A circle is a shortcut
 * for picking people. Sharing with a circle adds each person to the shared
 * space's member list, so later changes to the circle don't affect
 * existing shares.
 */

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { useActiveSession } from "@/stores/auth";
import { useSpaceAccess, useSpaceContents, type SpaceRecord } from "@/lib/hooks/use-spaces";
import { createSpaceRecord, deleteSpaceRecord, editSpaceRecord } from "./client";
import { Refusal, XrpcError } from "./errors";
import { extraFields } from "./extra";
import { CIRCLE_COLLECTION, homeReadError, homeSpaceUri, withHomeSpace } from "./home";
import { cleanName } from "./shared";
import { plainLabel } from "@/lib/plain-text";

export const MAX_CIRCLE_MEMBERS = 500;

export interface Circle {
  rkey: string;
  name: string;
  members: string[];
  createdAt: string;
  updatedAt?: string;
  /** The record's CID, as read or as last written. */
  cid?: string;
  /** Original wire value, including fields normalized for display. */
  storedValue?: Record<string, unknown>;
  /** Fields from other clients that this app doesn't read. Written back unchanged. */
  extra?: Record<string, unknown>;
}

const CIRCLE_FIELDS = ["$type", "name", "members", "createdAt", "updatedAt"] as const;

/** Parse a circle record. Non-DID members and duplicates are dropped. */
export function circleFromRecord(
  r: Pick<SpaceRecord, "collection" | "rkey" | "value"> & { cid?: string | null },
): Circle | null {
  if (r.collection !== CIRCLE_COLLECTION) return null;
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<string, unknown>;
  if (typeof v.name !== "string" || !plainLabel(v.name)) return null;
  const members = Array.isArray(v.members)
    ? [...new Set(v.members.filter((m): m is string => typeof m === "string" && m.startsWith("did:")))]
    : [];
  const extra = extraFields(v, CIRCLE_FIELDS);
  return {
    rkey: r.rkey,
    storedValue: v,
    name: plainLabel(v.name),
    members: members.slice(0, MAX_CIRCLE_MEMBERS),
    createdAt: typeof v.createdAt === "string" ? v.createdAt : "",
    ...(typeof v.updatedAt === "string" && v.updatedAt ? { updatedAt: v.updatedAt } : {}),
    ...(r.cid ? { cid: r.cid } : {}),
    ...(extra ? { extra } : {}),
  };
}

function circleRecord(c: Omit<Circle, "rkey">) {
  return {
    ...c.extra,
    $type: CIRCLE_COLLECTION,
    name: cleanName(c.name),
    members: [...new Set(c.members)].slice(0, MAX_CIRCLE_MEMBERS),
    createdAt: c.createdAt || new Date().toISOString(),
    ...(c.updatedAt ? { updatedAt: c.updatedAt } : {}),
  };
}

export function useCircles(): {
  circles: Circle[];
  isLoading: boolean;
  /** Set when the circles failed to load, so an empty list doesn't mean "no circles". */
  error: unknown;
  refresh: () => void;
} {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const home = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(home);
  const contents = useSpaceContents(home, access.data);
  const circles = useMemo(
    () =>
      (contents.data?.records ?? [])
        .filter((r) => r.author === session?.did)
        .map(circleFromRecord)
        .filter((c): c is Circle => c !== null)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [contents.data?.records, session?.did],
  );
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
        (q.queryKey[0] === "space-access" && q.queryKey[2] === home),
    });
  }, [queryClient, home]);
  return {
    circles,
    isLoading: access.isLoading || contents.isLoading,
    error: homeReadError(session?.did, access, contents),
    refresh,
  };
}

export async function addCircle(did: string, name: string, members: string[] = []): Promise<Circle> {
  if (!cleanName(name)) throw new Refusal("Give the circle a name.");
  const record = circleRecord({ name, members, createdAt: new Date().toISOString() });
  const out = await withHomeSpace(did, ({ fetch: f, space }) =>
    createSpaceRecord(f, { space, repo: did, collection: CIRCLE_COLLECTION, record }),
  );
  const rkey = out.uri?.split("/").pop();
  if (!rkey) throw new XrpcError(502, "BadResponse", "The circle was saved, but no key came back. Refresh to see it.");
  return circleFromRecord({ collection: CIRCLE_COLLECTION, rkey, value: record, cid: out.cid })!;
}

export async function saveCircle(did: string, circle: Circle, original = circle): Promise<Circle> {
  if (!cleanName(circle.name)) throw new Refusal("Give the circle a name.");
  const record = circleRecord({ ...circle, updatedAt: new Date().toISOString() });
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const saved = await editSpaceRecord(f, homeSpaceUri(did), {
    author: did, collection: CIRCLE_COLLECTION, rkey: original.rkey, cid: original.cid ?? null,
    value: original.storedValue ?? circleRecord(original),
  }, record, { generatedUpdatedAt: true, noun: "circle" });
  return circleFromRecord({ collection: CIRCLE_COLLECTION, rkey: original.rkey, ...saved })!;
}

export async function deleteCircle(did: string, rkey: string): Promise<void> {
  await withHomeSpace(did, ({ fetch: f, space }) =>
    deleteSpaceRecord(f, { space, repo: did, collection: CIRCLE_COLLECTION, rkey }),
  );
}
