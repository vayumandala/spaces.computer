"use client";

/**
 * The account's volumes (spaces shown on the desktop), grouped by space type
 * domain (the first two NSID segments). Used by the desktop icons and
 * domain-folder windows.
 */

import { useMemo } from "react";
import { hiddenVolumes, useHiddenVolumesVersion } from "@/lib/spaces/leftovers";
import { useActiveSession } from "@/stores/auth";
import { useMySpaces } from "@/lib/hooks/use-spaces";
import { useMounts } from "@/lib/spaces/shared";
import { parseAtIdentifier } from "@/lib/spaces/uri";
import { spaceTypeName, useRegistry } from "./registry";

export interface Volume {
  uri: string;
  name: string;
  skey: string;
  spaceType: string;
  authority: string;
  hosted: boolean;
}

export interface VolumeGroup {
  domain: string;
  volumes: Volume[];
}

/** The space type's domain: its first two segments. */
export function getDomain(spaceType: string): string {
  return spaceType.split(".").slice(0, 2).join(".");
}

/** "at.tasked" to "tasked.at", the domain as normally written. */
export function reverseDomain(domain: string): string {
  return domain.split(".").reverse().join(".");
}

export function useVolumes() {
  const session = useActiveSession();
  const registry = useRegistry();
  const spaces = useMySpaces();
  // Hide spaces right away instead of waiting for the next fetch.
  const hiddenVersion = useHiddenVolumesVersion();
  // Spaces in my mount list are shown even if hidden, since they were rejoined.
  const { mounts } = useMounts();

  const volumes = useMemo<Volume[]>(() => {
    if (!spaces.data || !session) return [];
    const hidden = hiddenVolumes(session.did);
    const mounted = new Set(mounts.map((m) => m.space));
    // Key by URI, since a host can list a space twice (e.g. across pages).
    const byUri = new Map<string, Volume>();
    for (const info of spaces.data) {
      const parsed = parseAtIdentifier(info.uri);
      if (parsed.kind !== "space") continue;
      // Skip spaces hidden after cleanup on this device (see leftovers.ts).
      const hosted = parsed.authority.raw === session.did || info.isOwner === true;
      if (hidden.has(parsed.uri) && !hosted && !mounted.has(parsed.uri)) continue;
      const seen = byUri.get(parsed.uri);
      if (seen) {
        if (hosted) seen.hosted = true;
        continue;
      }
      byUri.set(parsed.uri, {
        uri: parsed.uri,
        name: spaceTypeName(registry, parsed.spaceType),
        skey: parsed.skey,
        spaceType: parsed.spaceType,
        authority: parsed.authority.raw,
        hosted,
      });
    }
    // Joined spaces I haven't written to yet aren't listed by my host, so add them from my mount list.
    for (const m of mounts) {
      if (byUri.has(m.space)) continue;
      const parsed = parseAtIdentifier(m.space);
      if (parsed.kind !== "space") continue;
      byUri.set(m.space, {
        uri: m.space,
        name: spaceTypeName(registry, parsed.spaceType),
        skey: parsed.skey,
        spaceType: parsed.spaceType,
        authority: m.owner,
        hosted: m.owner === session.did,
      });
    }
    return [...byUri.values()];
  }, [spaces.data, session, registry, hiddenVersion, mounts]);

  /** Grouped by domain, alphabetically, with hosted before mounted in each group. */
  const groups = useMemo<VolumeGroup[]>(() => {
    const byDomain = new Map<string, Volume[]>();
    for (const v of volumes) {
      const d = getDomain(v.spaceType);
      byDomain.set(d, [...(byDomain.get(d) ?? []), v]);
    }
    return [...byDomain.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([domain, vols]) => ({
        domain,
        volumes: vols.sort(
          (a, b) => Number(b.hosted) - Number(a.hosted) || a.name.localeCompare(b.name),
        ),
      }));
  }, [volumes]);

  return { session, volumes, groups, query: spaces };
}
