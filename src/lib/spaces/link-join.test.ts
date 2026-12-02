import { beforeEach, describe, expect, it, vi } from "vitest";
import { SCOPE_SPACE_READ, SCOPE_SPACE_WRITE } from "./scopes";
import { DEFAULT_PREFERENCES, type Preferences } from "./preferences";

const auth = vi.fn<() => { activeSessionDid: string | null; sessions: { did: string; mode: string; grantedScopes: string[] }[] }>();
vi.mock("@/stores/auth", () => ({ useAuthStore: { getState: () => auth() } }));

const readPreferences = vi.fn<(did: string) => Promise<Preferences>>();
const listedSpaces = vi.fn<(did: string) => Promise<Set<string>>>();
const listContacts = vi.fn<(did: string) => Promise<{ subject: string }[]>>();
const resolveIdentity = vi.fn<(id: string) => Promise<{ did?: string } | null>>();
const resolveHandle = vi.fn<(handle: string, signal?: AbortSignal, fresh?: boolean) => Promise<string | null>>();

vi.mock("./preferences", async (orig) => ({
  ...(await orig<typeof import("./preferences")>()),
  readPreferences: (did: string) => readPreferences(did),
}));
vi.mock("@/lib/hooks/use-invites", () => ({ listedSpaces: (did: string) => listedSpaces(did) }));
vi.mock("./contacts", () => ({ listContacts: (did: string) => listContacts(did) }));
vi.mock("@/lib/identity/resolve", () => ({
  resolveIdentity: (id: string) => resolveIdentity(id),
  resolveHandle: (handle: string, signal?: AbortSignal, fresh?: boolean) => resolveHandle(handle, signal, fresh),
}));

const { checkLinkJoin, linkJoinVerdict, permittedLinkKind, composePrefillAllowed, prefillTarget } = await import("./link-join");

const ME = "did:plc:me";
const THEM = "did:plc:them";
const CHAT = `at:space/${THEM}/computer.spaces.chat/abc`;
const prefs = (p: Partial<Preferences>): Preferences => ({ ...DEFAULT_PREFERENCES, ...p });

beforeEach(() => {
  vi.resetAllMocks();
  readPreferences.mockResolvedValue(DEFAULT_PREFERENCES);
  listedSpaces.mockResolvedValue(new Set());
  listContacts.mockResolvedValue([]);
});

describe("permittedLinkKind", () => {
  it.each(["chat", "shared"] as const)("asks before browsing an unlisted %s link with read-only access", async (kind) => {
    readPreferences.mockResolvedValue(prefs({ inviteReach: "anyone" }));
    const uri = kind === "chat" ? CHAT : `at:space/${THEM}/computer.spaces.calendar/abc`;
    expect((await checkLinkJoin(ME, uri)).verdict).toBe("ask");
    for (const session of [
      { did: ME, mode: "read-only", grantedScopes: [SCOPE_SPACE_WRITE] },
      { did: ME, mode: "explorer", grantedScopes: [SCOPE_SPACE_READ] },
    ]) {
      auth.mockReturnValue({ activeSessionDid: ME, sessions: [session] });
      expect(permittedLinkKind(kind, ME)).toBe("open");
    }
    const session = { did: ME, mode: "explorer", grantedScopes: [SCOPE_SPACE_WRITE] };
    auth.mockReturnValue({ activeSessionDid: ME, sessions: [session] });
    expect(permittedLinkKind(kind, ME)).toBe(kind);
    expect(permittedLinkKind("open", ME)).toBe("open");
    auth.mockReturnValue({ activeSessionDid: THEM, sessions: [session] });
    expect(permittedLinkKind(kind, ME)).toBeNull();
  });
});

describe("linkJoinVerdict", () => {
  it("opens your own and listed spaces without asking", () => {
    const base = { did: ME, uri: CHAT, prefs: prefs({ inviteReach: "nobody" }), isContact: false };
    expect(linkJoinVerdict({ ...base, owner: ME, listed: false }).verdict).toBe("open");
    expect(linkJoinVerdict({ ...base, owner: THEM, listed: true }).verdict).toBe("open");
  });

  it("blocks a blocked owner and a closed reach", () => {
    const base = { did: ME, owner: THEM, uri: CHAT, listed: false, isContact: true };
    expect(linkJoinVerdict({ ...base, prefs: prefs({ ignored: [THEM] }) }).verdict).toBe("blocked");
    expect(linkJoinVerdict({ ...base, prefs: prefs({ inviteReach: "nobody" }) }).verdict).toBe("blocked");
  });

  it("asks for anyone else, and for strangers only when reach allows", () => {
    const base = { did: ME, owner: THEM, uri: CHAT, listed: false };
    expect(linkJoinVerdict({ ...base, prefs: prefs({}), isContact: false })).toEqual({ verdict: "ask", owner: THEM, uri: CHAT });
    const contactsOnly = prefs({ inviteReach: "contacts" });
    expect(linkJoinVerdict({ ...base, prefs: contactsOnly, isContact: false }).verdict).toBe("blocked");
    expect(linkJoinVerdict({ ...base, prefs: contactsOnly, isContact: true }).verdict).toBe("ask");
  });
});

describe("checkLinkJoin", () => {
  it("asks for a reachable stranger", async () => {
    expect(await checkLinkJoin(ME, CHAT)).toEqual({ verdict: "ask", owner: THEM, uri: CHAT });
  });

  it("reads the block list fresh and blocks a blocked owner", async () => {
    readPreferences.mockResolvedValue(prefs({ ignored: [THEM] }));
    expect((await checkLinkJoin(ME, CHAT)).verdict).toBe("blocked");
  });

  it("opens a space already in the list without asking", async () => {
    listedSpaces.mockResolvedValue(new Set([CHAT]));
    expect((await checkLinkJoin(ME, CHAT)).verdict).toBe("open");
  });

  it("opens a listed handle link by its DID-form uri", async () => {
    resolveHandle.mockResolvedValue(THEM);
    listedSpaces.mockResolvedValue(new Set([CHAT]));
    expect(await checkLinkJoin(ME, "at:space/them.example/computer.spaces.chat/abc")).toEqual({
      verdict: "open",
      uri: CHAT,
    });
  });

  it("opens a listed space even when preferences cannot be read", async () => {
    listedSpaces.mockResolvedValue(new Set([CHAT]));
    readPreferences.mockRejectedValue(new Error("offline"));
    expect((await checkLinkJoin(ME, CHAT)).verdict).toBe("open");
  });

  it("joins the DID form of a handle link", async () => {
    resolveHandle.mockResolvedValue(THEM);
    expect(await checkLinkJoin(ME, "at:space/them.example/computer.spaces.chat/abc")).toEqual({
      verdict: "ask",
      owner: THEM,
      uri: CHAT,
    });
  });

  it("resolves a handle owner before comparing", async () => {
    resolveHandle.mockResolvedValue(THEM);
    readPreferences.mockResolvedValue(prefs({ ignored: [THEM] }));
    expect((await checkLinkJoin(ME, "at:space/them.example/computer.spaces.chat/abc")).verdict).toBe("blocked");
  });

  it("resolves a handle link's owner without fetching their DID document", async () => {
    resolveHandle.mockResolvedValue("did:web:them.example");
    const join = await checkLinkJoin(ME, "at:space/them.example/computer.spaces.chat/abc");
    expect(join).toEqual({ verdict: "ask", owner: "did:web:them.example", uri: "at:space/did:web:them.example/computer.spaces.chat/abc" });
    expect(resolveHandle).toHaveBeenCalledWith("them.example", undefined, true);
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it("blocks a handle that does not resolve", async () => {
    resolveHandle.mockResolvedValue(null);
    expect((await checkLinkJoin(ME, "at:space/who.example/computer.spaces.chat/abc")).verdict).toBe("blocked");
  });

  it("blocks when the preferences cannot be read", async () => {
    readPreferences.mockRejectedValue(new Error("offline"));
    expect((await checkLinkJoin(ME, CHAT)).verdict).toBe("blocked");
  });

  it("blocks when contacts-only and the contacts cannot be read", async () => {
    readPreferences.mockResolvedValue(prefs({ inviteReach: "contacts" }));
    listContacts.mockRejectedValue(new Error("offline"));
    expect((await checkLinkJoin(ME, CHAT)).verdict).toBe("blocked");
  });
});

describe("compose intent prefill", () => {
  it("never for your own spaces, your home space included", () => {
    expect(composePrefillAllowed(ME, ME)).toBe(false);
    expect(composePrefillAllowed(ME, THEM)).toBe(true);
    expect(composePrefillAllowed(null, THEM)).toBe(false);
  });

  it("resolves a handle that names you", async () => {
    resolveIdentity.mockResolvedValue({ did: ME });
    expect(await prefillTarget(ME, "at:space/me.example/computer.spaces.home/self")).toBeNull();
    expect(await prefillTarget(ME, `at:space/${ME}/computer.spaces.home/self`)).toBeNull();
    expect(await prefillTarget(ME, CHAT)).toBe(CHAT);
    resolveIdentity.mockResolvedValue({ did: THEM });
    expect(await prefillTarget(ME, "at:space/them.example/computer.spaces.chat/abc")).toBe(CHAT);
  });

  it("not when the owner cannot be resolved", async () => {
    resolveIdentity.mockResolvedValue(null);
    expect(await prefillTarget(ME, "at:space/who.example/computer.spaces.chat/abc")).toBeNull();
  });
});
