import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  sender: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  effects: [] as Array<() => unknown>,
  events: [] as string[],
  prefs: { inviteReach: "anyone", ignored: [] as string[], mutedChats: [], hiddenMessages: [] },
  contacts: [] as { subject: string }[],
  contactReads: 0,
  mint: "ok" as "ok" | "present" | "unknown",
  state: null as any,
  credential: vi.fn(),
  remember: vi.fn(),
  openChat: vi.fn(),
}));
vi.mock("react", () => ({
  useRef: (current: unknown) => ({ current }),
  useEffect: (fn: () => unknown) => h.effects.push(fn),
  useLayoutEffect: (fn: () => unknown) => h.effects.push(fn),
  useState: (initial: unknown) => [initial, () => {}],
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: async () => vi.fn() }));
vi.mock("@/lib/spaces/chat", () => ({
  listConversations: async () => [],
  onConversationForgotten: () => () => {},
  rememberConversation: h.remember,
  useConversations: () => ({ conversations: [], isLoading: false }),
}));
vi.mock("@/lib/spaces/invitations", () => ({
  dropInvitation: vi.fn(),
  holdersKnown: () => true,
  registrableReady: async () => {},
  invitationKindOf: () => "chat",
  invitesOverCap: () => [],
  inviteToShed: () => null,
  opensOnItsOwn: (_kind: string, reach: string, known: boolean) => reach === "open" || known,
  saveInvitation: async () => {
    h.events.push("saved");
    return "savedkey";
  },
  useInvitations: () => ({ invitations: [], isLoading: false, complete: true, refresh: vi.fn() }),
}));
vi.mock("@/lib/spaces/shared", () => ({
  acceptShared: vi.fn(),
  listMounts: async () => [],
  useMounts: () => ({ mounts: [], isLoading: false }),
}));
vi.mock("@/lib/spaces/contacts", () => ({
  listContacts: async () => {
    h.contactReads += 1;
    return h.contacts;
  },
}));
vi.mock("@/lib/spaces/client", () => ({ interpretMintFailure: () => h.mint }));
vi.mock("@/lib/spaces/credential", () => ({ getSpaceCredential: h.credential }));
vi.mock("@/lib/spaces/home", () => ({ homeSpaceUri: () => "unused" }));
vi.mock("@/lib/spaces/live", () => ({
  ackInvite: async () => {
    h.events.push("acked");
  },
}));
vi.mock("@/lib/spaces/preferences", () => ({
  isIgnored: (prefs: typeof h.prefs, did: string) => prefs.ignored.includes(did),
  mayReach: () => true,
  readPreferences: async () => h.prefs,
  usePreferences: () => ({ prefs: h.prefs, isLoading: false }),
}));
vi.mock("@/stores/auth", () => ({ useAuthStore: { getState: () => ({ activeSessionDid: h.did }) } }));
vi.mock("@/stores/invites", () => ({
  useInvites: Object.assign((select: (s: any) => unknown) => select(h.state), { getState: () => h.state }),
}));
vi.mock("@/stores/windows", () => ({ useWindows: { getState: () => ({ openChat: h.openChat }) } }));

import { acceptInvite, useInviteHandler } from "./use-invites";

const space = () => `at:space/${h.sender}/computer.spaces.chat/test`;

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h.effects = [];
  h.events = [];
  h.prefs = { inviteReach: "anyone", ignored: [], mutedChats: [], hiddenMessages: [] };
  h.contacts = [];
  h.contactReads = 0;
  h.mint = "ok";
  h.credential.mockReset().mockImplementation(async () => {
    h.events.push("host");
    if (h.mint !== "ok") throw new Error("refused");
    return {};
  });
  h.remember.mockReset().mockImplementation(async () => {
    h.events.push("written");
  });
  h.openChat.mockReset();
  h.state = {
    pending: [{ id: "invite1", from: h.sender, space: space(), at: Date.now() }],
    requests: [],
    stuck: {},
    remove: (id: string) => {
      h.state.pending = h.state.pending.filter((i: any) => i.id !== id);
    },
    request: (invite: unknown) => {
      h.events.push("shown");
      h.state.requests.push(invite);
    },
    resolve: (id: string) => {
      h.events.push("resolved");
      h.state.requests = h.state.requests.filter((i: any) => i.id !== id);
    },
    clear: vi.fn(),
    note: vi.fn(),
    stick: vi.fn(),
    dismiss: vi.fn(),
  };
});

async function mountOnce() {
  useInviteHandler(h.did);
  for (const effect of h.effects) effect();
  await new Promise((resolve) => setImmediate(resolve));
}

it("keeps a stranger's invite as a request without asking the sender's host", async () => {
  await mountOnce();
  expect(h.credential).not.toHaveBeenCalled();
  expect(h.events).toEqual(["saved", "shown", "acked"]);
  expect(h.state.requests).toHaveLength(1);
  expect(h.remember).not.toHaveBeenCalled();
});

it.each(["nobody", "contacts"])("drops a stranger's invite with reach %s, silently", async (reach) => {
  h.prefs.inviteReach = reach;
  await mountOnce();
  expect(h.credential).not.toHaveBeenCalled();
  expect(h.state.requests).toHaveLength(0);
  expect(h.events).toEqual(["acked"]);
});

it("drops a blocked sender's invite, silently", async () => {
  h.prefs.ignored = [h.sender];
  await mountOnce();
  expect(h.credential).not.toHaveBeenCalled();
  expect(h.events).toEqual(["acked"]);
});

it("reads your contacts once for a batch of invites", async () => {
  h.state.pending = Array.from({ length: 5 }, (_, i) => ({
    id: `invite${i}`,
    from: h.sender,
    space: `at:space/${h.sender}/computer.spaces.chat/test${i}`,
    at: Date.now(),
  }));
  await mountOnce();
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.state.requests).toHaveLength(5);
  expect(h.contactReads).toBe(1);
});

it("checks a contact's chat with the host before opening it", async () => {
  h.contacts = [{ subject: h.sender }];
  await mountOnce();
  expect(h.events.slice(0, 3)).toEqual(["host", "host", "written"]);
  expect(h.openChat).toHaveBeenCalledOnce();
});

it("drops a contact's chat the host turns away, writing nothing", async () => {
  h.contacts = [{ subject: h.sender }];
  h.mint = "present";
  await mountOnce();
  expect(h.remember).not.toHaveBeenCalled();
  expect(h.events).toEqual(["host", "acked"]);
});

const request = () => ({ id: "saved:k", from: h.sender, space: space(), at: Date.now() });
const queryClient = { invalidateQueries: vi.fn() } as any;

it("accepting asks the host before writing anything", async () => {
  await acceptInvite(h.did, request(), queryClient);
  expect(h.events[0]).toBe("host");
  expect(h.credential).toHaveBeenCalledWith(h.did, expect.anything(), space(), { maxAgeMs: 0 });
  expect(h.events).toContain("written");
  expect(h.openChat).toHaveBeenCalledOnce();
});

it("accepting an invite the host turns away writes nothing and lets it go", async () => {
  h.mint = "present";
  h.state.requests = [request()];
  await expect(acceptInvite(h.did, request(), queryClient)).rejects.toThrow("This invite is no longer valid.");
  expect(h.remember).not.toHaveBeenCalled();
  expect(h.state.requests).toHaveLength(0);
});

it("accepting while the host does not answer writes nothing and keeps the request", async () => {
  h.mint = "unknown";
  h.state.requests = [request()];
  await expect(acceptInvite(h.did, request(), queryClient)).rejects.toThrow("The space host didn't respond.");
  expect(h.remember).not.toHaveBeenCalled();
  expect(h.state.requests).toHaveLength(1);
});
