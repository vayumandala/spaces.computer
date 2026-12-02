import { describe, expect, it } from "vitest";
import {
  canManageSpaces,
  canWriteSpaces,
  EXPLORER_SCOPES,
  grantedSpaceScopes,
  READONLY_SCOPES,
  SCOPE_SPACE_MANAGE,
  SCOPE_SPACE_READ,
  SCOPE_SPACE_READ_SELF,
  SCOPE_SPACE_WRITE,
  rpcScopeAllows,
  SCOPE_SERVICE_AUTH,
  sessionAsksForSyncer,
  sessionCanCallSyncer,
  sessionCanManage,
  sessionCanWrite,
  STOCK_PDS_SCOPES,
  SYNCER_LXM_EVENTS,
  SYNCER_LXM_INVITE,
  SYNCER_LXM_INVITE_HANDLED,
  SYNCER_LXM_MEMBER_REMOVED,
  SYNCER_LXM_MEMBERS,
  SYNCER_SERVICE_AUD,
} from "./scopes";

describe("scope predicates", () => {
  it("detects write and manage grants", () => {
    expect(canWriteSpaces([SCOPE_SPACE_WRITE])).toBe(true);
    expect(canWriteSpaces([SCOPE_SPACE_READ])).toBe(false);
    expect(canManageSpaces([SCOPE_SPACE_MANAGE])).toBe(true);
    expect(canManageSpaces([SCOPE_SPACE_WRITE])).toBe(false);
  });

  it("filters granted space scopes", () => {
    expect(grantedSpaceScopes(["atproto", SCOPE_SPACE_READ])).toEqual([
      SCOPE_SPACE_READ,
    ]);
  });

  it("explorer scope set encodes the three grammar traps", () => {
    // Default 1: each scope sets authority itself, not just one later in
    // the joined string.
    for (const scope of EXPLORER_SCOPES) {
      expect(scope).not.toMatch(/space:\*\?(?!.*authority=)/);
    }
    // Default 2: the write scope sets collection=*
    expect(SCOPE_SPACE_WRITE).toContain("collection=*");
    // Default 3: the manage scope sets action=read_self
    expect(SCOPE_SPACE_MANAGE).toContain("action=read_self");
  });
});

describe("syncer service-auth scope", () => {
  it("is a valid rpc scope covering every syncer route", async () => {
    const { RpcPermission } = await import("@atproto/oauth-scopes");
    const { SCOPE_SERVICE_AUTH, SYNCER_SERVICE_AUD } = await import("./scopes");
    const p = RpcPermission.fromString(SCOPE_SERVICE_AUTH);
    expect(p).not.toBeNull();
    // Canonical form, so the granted scope compares equal to the requested one.
    expect(String(p)).toBe(SCOPE_SERVICE_AUTH);
    for (const lxm of ["events", "invite", "inviteHandled", "members", "memberRemoved"]) {
      expect(p!.matches({ aud: SYNCER_SERVICE_AUD, lxm: `computer.spaces.syncer.${lxm}` })).toBe(true);
    }
  });

  it.skipIf(!!process.env.NEXT_PUBLIC_SYNCER_HOST)("is byte-identical to the published scope for the default host", async () => {
    const { SCOPE_SERVICE_AUTH } = await import("./scopes");
    expect(SCOPE_SERVICE_AUTH).toBe(
      "rpc?lxm=computer.spaces.syncer.events&lxm=computer.spaces.syncer.invite&lxm=computer.spaces.syncer.inviteHandled&lxm=computer.spaces.syncer.memberRemoved&lxm=computer.spaces.syncer.members&aud=did:web:syncer.spaces.computer%23atproto_space_syncer",
    );
  });

  it("keeps the client metadata scope equal to the requested scopes", async () => {
    const { readFileSync } = await import("node:fs");
    const { scopeString } = await import("./scopes");
    const meta = JSON.parse(readFileSync("public/oauth-client-metadata.json", "utf8"));
    expect(meta.scope).toBe(scopeString(EXPLORER_SCOPES));
  });
});

describe("rpc scope matching", () => {
  const aud = encodeURIComponent(SYNCER_SERVICE_AUD);
  const elsewhere = encodeURIComponent("did:web:elsewhere.example.test#atproto_space_syncer");

  it("agrees with the scope library on the forms a host can send back", async () => {
    const { RpcPermission } = await import("@atproto/oauth-scopes");
    const scopes = [
      SCOPE_SERVICE_AUTH,
      `rpc:${SYNCER_LXM_MEMBERS}?aud=${aud}`,
      // The audience first, fully encoded, with a raw fragment, and with a lowercase escape.
      `rpc?aud=${aud}&lxm=${SYNCER_LXM_MEMBERS}&lxm=${SYNCER_LXM_INVITE}`,
      `rpc:${SYNCER_LXM_INVITE}?aud=${SYNCER_SERVICE_AUD}`,
      `rpc:${SYNCER_LXM_INVITE}?aud=${SYNCER_SERVICE_AUD.replace("#", "%23")}`,
      `rpc:${SYNCER_LXM_INVITE}?aud=${aud.toLowerCase()}`,
      // Wildcards. Both at once is not a scope.
      `rpc:*?aud=${aud}`,
      `rpc?lxm=*&lxm=${SYNCER_LXM_INVITE}&aud=${aud}`,
      `rpc:${SYNCER_LXM_MEMBERS}?aud=*`,
      "rpc:*?aud=*",
      // Another service, a DID with no service, and no audience.
      `rpc:${SYNCER_LXM_MEMBERS}?aud=${elsewhere}`,
      `rpc:${SYNCER_LXM_MEMBERS}?aud=${encodeURIComponent(SYNCER_SERVICE_AUD.split("#")[0])}`,
      `rpc:${SYNCER_LXM_MEMBERS}`,
      // Malformed: the method in both places, two audiences, an unknown parameter.
      `rpc:${SYNCER_LXM_MEMBERS}?lxm=${SYNCER_LXM_INVITE}&aud=${aud}`,
      `rpc:${SYNCER_LXM_MEMBERS}?aud=${aud}&aud=${elsewhere}`,
      `rpc:${SYNCER_LXM_MEMBERS}?aud=${aud}&extra=1`,
      "rpc",
      `rpcs:${SYNCER_LXM_MEMBERS}?aud=${aud}`,
      "atproto",
      SCOPE_SPACE_WRITE,
    ];
    for (const scope of scopes) {
      for (const lxm of [SYNCER_LXM_MEMBERS, SYNCER_LXM_INVITE]) {
        const library = !!RpcPermission.fromString(scope)?.matches({ aud: SYNCER_SERVICE_AUD, lxm });
        expect({ scope, lxm, allows: rpcScopeAllows(scope, SYNCER_SERVICE_AUD, lxm) }).toEqual({ scope, lxm, allows: library });
      }
    }
  });

  it("reads bad percent-encoding as no grant", () => {
    expect(rpcScopeAllows("rpc:%E0%A4%A?aud=*", SYNCER_SERVICE_AUD, SYNCER_LXM_MEMBERS)).toBe(false);
  });

  it("lets a full sign-in call every syncer route, and a read-only sign-in none", () => {
    const routes = [SYNCER_LXM_EVENTS, SYNCER_LXM_INVITE, SYNCER_LXM_INVITE_HANDLED, SYNCER_LXM_MEMBER_REMOVED, SYNCER_LXM_MEMBERS];
    for (const lxm of routes) {
      expect(sessionCanCallSyncer({ mode: "explorer", grantedScopes: EXPLORER_SCOPES }, lxm)).toBe(true);
      expect(sessionCanCallSyncer({ mode: "read-only", grantedScopes: EXPLORER_SCOPES }, lxm)).toBe(false);
      expect(sessionCanCallSyncer({ mode: "explorer", grantedScopes: [SCOPE_SPACE_WRITE] }, lxm)).toBe(false);
    }
    expect(sessionCanCallSyncer(null, SYNCER_LXM_MEMBERS)).toBe(false);
  });
});

describe("session grants", () => {
  it("lets a full sign-in write and create spaces", () => {
    const full = { mode: "explorer", grantedScopes: EXPLORER_SCOPES };
    expect(sessionCanWrite(full)).toBe(true);
    expect(sessionCanManage(full)).toBe(true);
  });

  it("never lets a read-only sign-in write, whatever it was granted", () => {
    const reader = { mode: "read-only", grantedScopes: EXPLORER_SCOPES };
    expect(sessionCanWrite(reader)).toBe(false);
    expect(sessionCanManage(reader)).toBe(false);
  });

  it("follows the granted scopes", () => {
    const partial = { mode: "explorer", grantedScopes: [SCOPE_SPACE_READ, SCOPE_SPACE_WRITE] };
    expect(sessionCanWrite(partial)).toBe(true);
    expect(sessionCanManage(partial)).toBe(false);
    expect(sessionCanWrite(null)).toBe(false);
  });

  it("asks for the syncer grant only in a full sign-in on a host with spaces", () => {
    expect(sessionAsksForSyncer({ mode: "explorer", grantedScopes: EXPLORER_SCOPES, spacesCapable: true })).toBe(true);
    // Whether the host has spaces is not known yet.
    expect(sessionAsksForSyncer({ mode: "explorer", grantedScopes: EXPLORER_SCOPES, spacesCapable: null })).toBe(true);
    // A full sign-in from before a route was added lacks the grant. It asks, is refused, and is offered a new sign-in.
    expect(sessionAsksForSyncer({ mode: "explorer", grantedScopes: [SCOPE_SPACE_WRITE], spacesCapable: true })).toBe(true);
    expect(sessionAsksForSyncer({ mode: "read-only", grantedScopes: READONLY_SCOPES, spacesCapable: true })).toBe(false);
    expect(sessionAsksForSyncer({ mode: "explorer", grantedScopes: STOCK_PDS_SCOPES, spacesCapable: false })).toBe(false);
    expect(sessionAsksForSyncer(null)).toBe(false);
  });
});
