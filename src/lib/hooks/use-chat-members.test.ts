import { afterEach, describe, expect, it, vi } from "vitest";
import * as oauth from "@/lib/auth/oauth-client";
import * as live from "@/lib/spaces/live";
import { SCOPE_SERVICE_AUTH, SCOPE_SPACE_MANAGE, SCOPE_SPACE_WRITE, SYNCER_LXM_MEMBERS, SYNCER_SERVICE_AUD } from "@/lib/spaces/scopes";
import { useAuthStore } from "@/stores/auth";
import { addVerdict, isChat, readOwnerMembers, rosterOf } from "./use-chat-members";

describe("reading the owner's member list", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ["read-only", [SCOPE_SERVICE_AUTH, SCOPE_SPACE_MANAGE, SCOPE_SPACE_WRITE], false],
    ["explorer", [SCOPE_SPACE_WRITE], false],
    ["explorer", [SCOPE_SPACE_MANAGE], false],
    ["explorer", [`rpc:${SYNCER_LXM_MEMBERS}?aud=did:web:elsewhere.example.test`], false],
    ["explorer", [`rpc:${SYNCER_LXM_MEMBERS}?aud=${encodeURIComponent(SYNCER_SERVICE_AUD)}`], true],
    ["explorer", [SCOPE_SERVICE_AUTH], true],
  ] as const)("reads in mode %s with %j and sends the roster only with its RPC grant", async (mode, scopes, publish) => {
    const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
    const peer = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
    const space = `at:space/${did}/computer.spaces.chat/test`;
    vi.spyOn(useAuthStore, "getState").mockReturnValue({
      ...useAuthStore.getState(), activeSessionDid: did,
      sessions: [{ did, handle: "owner.example.test", mode, grantedScopes: [...scopes], spacesCapable: true, createdAt: 0 }],
    });
    vi.spyOn(oauth, "getSessionFetch").mockResolvedValue(async () => Response.json({ members: [peer] }));
    const roster = vi.spyOn(live, "sendRoster").mockResolvedValue(true);
    expect(await readOwnerMembers(did, space)).toEqual([{ did: peer, read: true, write: true, flagsKnown: true }]);
    if (publish) expect(roster).toHaveBeenCalledWith(did, space, [peer]);
    else expect(roster).not.toHaveBeenCalled();
  });
});

describe("addVerdict", () => {
  it("refuses without the member list, loading or failed", () => {
    expect(addVerdict(undefined, "did:plc:a")).toBe("no-list");
  });

  it("reports someone already listed, whatever their flags, and never overwrites them", () => {
    expect(addVerdict([{ did: "did:plc:a" }], "did:plc:a")).toBe("already");
  });

  it("allows someone the complete list does not have", () => {
    expect(addVerdict([{ did: "did:plc:a" }], "did:plc:b")).toBe("add");
    expect(addVerdict([], "did:plc:b")).toBe("add");
  });
});

describe("rosterOf", () => {
  it("names everyone who may read, silenced or not, and nobody who may not", () => {
    expect(
      rosterOf([
        { did: "did:plc:a", read: true },
        { did: "did:plc:b", read: false },
        { did: "did:plc:c", read: true },
      ]),
    ).toEqual(["did:plc:a", "did:plc:c"]);
  });
});

describe("isChat", () => {
  it("is a chat space, and not home or a shared space", () => {
    expect(isChat("at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/computer.spaces.chat/3lmine0000000")).toBe(true);
    expect(isChat("at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/computer.spaces.home/self")).toBe(false);
    expect(isChat("at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/computer.spaces.folder/3lfold0000000")).toBe(false);
  });
});
