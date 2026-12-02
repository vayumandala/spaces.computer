import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn() }));
vi.mock("@/lib/spaces/credential", () => ({
  getSpaceCredential: vi.fn(),
  forgetSpaceCredential: vi.fn(),
  rememberNotifyTokens: vi.fn(() => []),
}));

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { forgetSpaceCredential, getSpaceCredential, rememberNotifyTokens } from "./credential";
import { READONLY_SCOPES, STOCK_PDS_SCOPES, SYNCER_LXM_INVITE, SYNCER_LXM_MEMBER_REMOVED, SYNCER_SERVICE_AUD } from "./scopes";
import {
  __testing__,
  ackInvite,
  dropPendingRemoval,
  memberRemovalFailed,
  notifyMemberRemoved,
  queueMemberRemoval,
  retryPendingRemovals,
  sendInvite,
  sendRoster,
  subscribeLive,
  SYNCER_ENDPOINT,
  SYNCER_CREDENTIAL_AUDIENCE,
} from "./live";
import { useAuthStore } from "@/stores/auth";
import { useLiveStatus } from "@/stores/live-status";
import { XrpcError } from "./errors";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const SPACE = `at:space/${DID}/computer.spaces.chat/room1`;
const HOST = "https://host.example";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("member removal notice", () => {
  const MEMBER = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const globalFetch = vi.fn();
  const tokens = vi.fn(async () => json(200, { token: "svc-token" }));

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.stubGlobal("fetch", globalFetch);
    vi.mocked(getSessionFetch).mockResolvedValue(async (pathname: string) => {
      // The host lists no one, so retries may send.
      if (pathname.includes("listMembers")) return json(200, { members: [] });
      expect(pathname).toContain(`lxm=${encodeURIComponent(SYNCER_LXM_MEMBER_REMOVED)}`);
      return tokens();
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("posts the space and member to /space/member-removed with the invite token and a revision", async () => {
    globalFetch.mockResolvedValue(json(200, {}));
    await expect(notifyMemberRemoved(DID, SPACE, MEMBER)).resolves.toBe(true);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    const [url, init] = globalFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${SYNCER_ENDPOINT}/space/member-removed`);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer svc-token");
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({ space: SPACE, member: MEMBER, rev: expect.any(Number) });
    expect(Number.isSafeInteger(body.rev)).toBe(true);
  });

  it("tells the syncer nothing about a space that is not a chat", async () => {
    const folder = `at:space/${DID}/computer.spaces.folder/f1`;
    await expect(notifyMemberRemoved(DID, folder, MEMBER)).resolves.toBe(true);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("sends the same revision on a retry", async () => {
    globalFetch.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(json(200, {}));
    await expect(notifyMemberRemoved(DID, SPACE, MEMBER)).resolves.toBe(true);
    const revs = globalFetch.mock.calls.map((c) => JSON.parse(String((c as [string, RequestInit])[1].body)).rev);
    expect(revs).toHaveLength(2);
    expect(revs[0]).toBe(revs[1]);
  });

  it("retries once with a fresh token, and never throws", async () => {
    globalFetch.mockRejectedValue(new Error("offline"));
    await expect(notifyMemberRemoved(DID, SPACE, MEMBER)).resolves.toBe(false);
    expect(globalFetch).toHaveBeenCalledTimes(2);
    expect(tokens).toHaveBeenCalledTimes(2);
  });

  it("does not retry a refusal", async () => {
    globalFetch.mockResolvedValue(json(403, { error: "NotSpaceAuthority" }));
    await expect(notifyMemberRemoved(DID, SPACE, MEMBER)).resolves.toBe(false);
    expect(globalFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a removal the syncer did not take, and sends it again until it does", async () => {
    globalFetch.mockRejectedValue(new Error("offline"));
    await expect(notifyMemberRemoved(DID, SPACE, MEMBER)).resolves.toBe(false);
    const first = JSON.parse(String((globalFetch.mock.calls[0] as [string, RequestInit])[1].body)).rev;
    globalFetch.mockReset().mockResolvedValue(json(200, {}));
    await retryPendingRemovals(DID);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((globalFetch.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body).toEqual({ space: SPACE, member: MEMBER, rev: first });
    // Accepted, so not sent again.
    await retryPendingRemovals(DID);
    expect(globalFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps no removal that was refused, or whose member was added back", async () => {
    globalFetch.mockResolvedValue(json(403, { error: "NotSpaceAuthority" }));
    await notifyMemberRemoved(DID, SPACE, MEMBER);
    globalFetch.mockReset().mockRejectedValue(new Error("offline"));
    await notifyMemberRemoved(DID, `${SPACE}2`, MEMBER);
    dropPendingRemoval(DID, `${SPACE}2`, MEMBER);
    globalFetch.mockReset();
    await retryPendingRemovals(DID);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("keeps no removal whose member was added back while it was being sent", async () => {
    let fail!: () => void;
    globalFetch.mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error("offline")))));
    globalFetch.mockRejectedValue(new Error("offline"));
    const sending = notifyMemberRemoved(DID, SPACE, MEMBER);
    await vi.waitFor(() => expect(globalFetch).toHaveBeenCalled());
    dropPendingRemoval(DID, SPACE, MEMBER);
    fail();
    await expect(sending).resolves.toBe(false);
    globalFetch.mockReset();
    await retryPendingRemovals(DID);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("settles only the revision the syncer took, and keeps a newer one", async () => {
    globalFetch.mockRejectedValue(new Error("offline"));
    await notifyMemberRemoved(DID, SPACE, MEMBER);
    let answer!: () => void;
    globalFetch.mockReset().mockImplementationOnce(() => new Promise((r) => (answer = () => r(json(200, {})))));
    const retrying = retryPendingRemovals(DID);
    await vi.waitFor(() => expect(globalFetch).toHaveBeenCalled());
    // Re-added, then removed again while the syncer is still down.
    dropPendingRemoval(DID, SPACE, MEMBER);
    globalFetch.mockRejectedValue(new Error("offline"));
    await notifyMemberRemoved(DID, SPACE, MEMBER);
    const newer = JSON.parse(String((globalFetch.mock.calls.at(-1) as [string, RequestInit])[1].body)).rev;
    answer();
    await retrying;
    globalFetch.mockReset().mockResolvedValue(json(200, {}));
    await retryPendingRemovals(DID);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((globalFetch.mock.calls[0] as [string, RequestInit])[1].body)).rev).toBe(newer);
  });

  it("does not send a kept removal once they are back on the member list", async () => {
    globalFetch.mockRejectedValue(new Error("offline"));
    await notifyMemberRemoved(DID, SPACE, MEMBER);
    // Re-added on another device, so the host lists them again.
    vi.mocked(getSessionFetch).mockResolvedValue(async (pathname: string) =>
      pathname.includes("listMembers") ? json(200, { members: [{ did: MEMBER, read: true, write: true }] }) : tokens(),
    );
    globalFetch.mockReset().mockResolvedValue(json(200, {}));
    await retryPendingRemovals(DID);
    await retryPendingRemovals(DID);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  const queued = () => JSON.parse(localStorage.getItem(`os-removal-pending:${DID}`) ?? "[]") as { rev: number }[];

  it("queues the notice before the removal, so a tab closed mid-removal keeps it", async () => {
    const rev = queueMemberRemoval(DID, SPACE, MEMBER);
    expect(rev).toEqual(expect.any(Number));
    expect(queued()).toEqual([{ space: SPACE, member: MEMBER, rev, at: expect.any(Number), lease: expect.any(Number) }]);
    // The tab closes before anything is sent. Another tab leaves it alone
    // while the removal could still be running.
    vi.resetModules();
    const other = await import("./live");
    globalFetch.mockResolvedValue(json(200, {}));
    await other.retryPendingRemovals(DID);
    expect(globalFetch).not.toHaveBeenCalled();
    // Once the lease is over, it sends it.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3 * 60_000);
    await other.retryPendingRemovals(DID);
    vi.mocked(Date.now).mockRestore();
    expect(globalFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((globalFetch.mock.calls[0] as [string, RequestInit])[1].body)).rev).toBe(rev);
    expect(queued()).toEqual([]);
  });

  it("does not send a queued removal while the member list can't be read", async () => {
    globalFetch.mockRejectedValue(new Error("offline"));
    await notifyMemberRemoved(DID, SPACE, MEMBER);
    vi.mocked(getSessionFetch).mockResolvedValue(async (pathname: string) =>
      pathname.includes("listMembers") ? json(502, { error: "UpstreamFailure" }) : tokens(),
    );
    globalFetch.mockReset().mockResolvedValue(json(200, {}));
    await retryPendingRemovals(DID);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(queued()).toHaveLength(1);
  });

  it("clears the queued notice once the syncer takes it", async () => {
    globalFetch.mockResolvedValue(json(200, {}));
    const rev = queueMemberRemoval(DID, SPACE, MEMBER);
    expect(queued()).toHaveLength(1);
    await expect(notifyMemberRemoved(DID, SPACE, MEMBER, rev)).resolves.toBe(true);
    expect(queued()).toEqual([]);
  });

  it("drops the queued notice when the host refused the removal, and keeps it after a network failure", async () => {
    const refused = queueMemberRemoval(DID, SPACE, MEMBER);
    memberRemovalFailed(DID, SPACE, MEMBER, refused, new XrpcError(403, "Forbidden"));
    expect(queued()).toEqual([]);
    const lost = queueMemberRemoval(DID, SPACE, MEMBER);
    memberRemovalFailed(DID, SPACE, MEMBER, lost, new TypeError("Failed to fetch"));
    expect(queued()).toEqual([expect.objectContaining({ rev: lost })]);
    // No longer in flight, so the retry sends it.
    globalFetch.mockResolvedValue(json(200, {}));
    await retryPendingRemovals(DID);
    expect(globalFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the notice for retry when the syncer can't look up the issuer for now", async () => {
    globalFetch.mockResolvedValue(json(503, { error: "IssuerUnavailable" }));
    await expect(notifyMemberRemoved(DID, SPACE, MEMBER)).resolves.toBe(false);
    expect(globalFetch).toHaveBeenCalledTimes(2);
    expect(queued()).toHaveLength(1);
  });

  it("leaves a newer removal's entry alone when an older notice fails", async () => {
    let fail!: () => void;
    globalFetch.mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error("offline")))));
    globalFetch.mockRejectedValue(new Error("offline"));
    const older = notifyMemberRemoved(DID, SPACE, MEMBER);
    await vi.waitFor(() => expect(globalFetch).toHaveBeenCalled());
    // Re-added and removed again in another tab meanwhile.
    const newer = queueMemberRemoval(DID, SPACE, MEMBER);
    fail();
    await older;
    expect(queued()).toEqual([expect.objectContaining({ rev: newer, lease: expect.any(Number) })]);
  });

  it("clears the queued notice when the member is added back", () => {
    queueMemberRemoval(DID, SPACE, MEMBER);
    dropPendingRemoval(DID, SPACE, MEMBER);
    expect(queued()).toEqual([]);
  });

  it("gives up quietly when no token can be had", async () => {
    vi.mocked(getSessionFetch).mockResolvedValue(async () => json(400, { error: "InvalidRequest" }));
    await expect(notifyMemberRemoved(DID, SPACE, MEMBER)).resolves.toBe(false);
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

describe("chat roster", () => {
  const A = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const B = "did:plc:cccccccccccccccccccccccc";
  const globalFetch = vi.fn();
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("fetch", globalFetch);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.mocked(getSessionFetch).mockResolvedValue(async () => json(200, { token: "svc-token" }));
    globalFetch.mockResolvedValue(json(200, {}));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("posts the members, sorted and without me, to /space/members with the invite token", async () => {
    await expect(sendRoster(DID, SPACE, [B, DID, A, B])).resolves.toBe(true);
    const [url, init] = globalFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${SYNCER_ENDPOINT}/space/members`);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer svc-token");
    expect(JSON.parse(String(init.body))).toEqual({ space: SPACE, members: [A, B], rev: expect.any(Number) });
  });

  const sent = () => globalFetch.mock.calls.map((c) => JSON.parse(String((c as [string, RequestInit])[1].body)));

  it("gives every roster and removal for a chat a strictly greater revision", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    await sendRoster(DID, SPACE, [A]);
    await notifyMemberRemoved(DID, SPACE, A);
    await sendRoster(DID, SPACE, [B]);
    const revs = sent().map((b) => b.rev);
    expect(revs[0]).toBeGreaterThanOrEqual(Date.now());
    expect(revs[1]).toBeGreaterThan(revs[0]);
    expect(revs[2]).toBeGreaterThan(revs[1]);
  });

  it("sends the same roster again after a removal", async () => {
    globalFetch.mockResolvedValue(json(200, { applied: true }));
    await sendRoster(DID, SPACE, [A, B]);
    await sendRoster(DID, SPACE, [A, B]);
    expect(sent().filter((b) => b.members)).toHaveLength(1);
    // A late removal may have removed B there, so the list is sent again.
    await notifyMemberRemoved(DID, SPACE, B);
    await sendRoster(DID, SPACE, [A, B]);
    expect(sent().filter((b) => b.members)).toHaveLength(2);
  });

  it("does not remember a roster whose answer came after a removal", async () => {
    let release = null as (() => void) | null;
    globalFetch.mockImplementation(async (url: string) =>
      url.endsWith("/space/members")
        ? new Promise<Response>((resolve) => (release = () => resolve(json(200, { applied: true }))))
        : json(200, {}),
    );
    const roster = sendRoster(DID, SPACE, [A, B]);
    await vi.waitFor(() => expect(release).not.toBeNull());
    await notifyMemberRemoved(DID, SPACE, B);
    release!();
    await roster;
    globalFetch.mockResolvedValue(json(200, { applied: true }));
    await sendRoster(DID, SPACE, [A, B]);
    expect(sent().filter((b) => b.members)).toHaveLength(2);
  });

  it("does not remember a roster another tab's removal made stale", async () => {
    globalFetch.mockResolvedValue(json(200, { applied: true }));
    const roster = sendRoster(DID, SPACE, [A, B]);
    // Meanwhile another tab's removal writes to shared storage.
    store.set(`os-roster:${DID}:${SPACE}`, JSON.stringify({ forgot: Date.now() }));
    await roster;
    await sendRoster(DID, SPACE, [A, B]);
    expect(sent().filter((b) => b.members)).toHaveLength(2);
  });

  it("keeps another tab's removal mark when a newer roster is remembered over it", async () => {
    let release: (() => void) | null = null as (() => void) | null;
    globalFetch.mockImplementation(async (url: string) =>
      url.endsWith("/space/members") && !release
        ? new Promise<Response>((resolve) => (release = () => resolve(json(200, { applied: true }))))
        : json(200, { applied: true }),
    );
    const key = `os-roster:${DID}:${SPACE}`;
    // This tab is sending [A, B] when another tab removes B and sends [A].
    const slow = sendRoster(DID, SPACE, [A, B]);
    await vi.waitFor(() => expect(release).not.toBeNull());
    const forgot = Date.now();
    store.set(key, JSON.stringify({ h: "other-tab-hash-of-A", at: forgot, forgot }));
    release!();
    await slow;
    expect(JSON.parse(store.get(key)!).h).toBe("other-tab-hash-of-A");
  });

  /** A /space/members fetch that waits until released. The token fetch is separate. */
  function heldPosts() {
    const releases: Array<() => void> = [];
    globalFetch.mockImplementation(
      () => new Promise<Response>((resolve) => releases.push(() => resolve(json(200, { applied: true })))),
    );
    return {
      releases,
      async next() {
        for (let i = 0; i < 50 && !releases.length; i += 1) await new Promise((r) => setTimeout(r, 0));
        releases.shift()?.();
      },
    };
  }

  it("sends one roster at a time, and of those waiting only the newest", async () => {
    const posts = heldPosts();
    const first = sendRoster(DID, SPACE, [A]);
    await vi.waitFor(() => expect(globalFetch).toHaveBeenCalledTimes(1));
    const second = sendRoster(DID, SPACE, [A, B]);
    const third = sendRoster(DID, SPACE, [B]);
    // Nothing else is sent while the first is pending.
    await new Promise((r) => setTimeout(r, 10));
    expect(globalFetch).toHaveBeenCalledTimes(1);
    await posts.next();
    await expect(first).resolves.toBe(true);
    await vi.waitFor(() => expect(globalFetch).toHaveBeenCalledTimes(2));
    await posts.next();
    await expect(second).resolves.toBe(true);
    await expect(third).resolves.toBe(true);
    expect(globalFetch).toHaveBeenCalledTimes(2);
    const [one, two] = sent();
    expect(one.members).toEqual([A]);
    expect(two.members).toEqual([B]);
    expect(two.rev).toBeGreaterThan(one.rev);
  });

  it("does not skip a roster that matches the last one taken while a newer one is pending", async () => {
    await sendRoster(DID, SPACE, [A]);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    const posts = heldPosts();
    const added = sendRoster(DID, SPACE, [A, B]);
    await vi.waitFor(() => expect(globalFetch).toHaveBeenCalledTimes(2));
    // B is removed again before the syncer responds, so [A] must still be sent.
    const removed = sendRoster(DID, SPACE, [A]);
    await posts.next();
    await added;
    await vi.waitFor(() => expect(globalFetch).toHaveBeenCalledTimes(3));
    await posts.next();
    await removed;
    expect(sent().map((b) => b.members)).toEqual([[A], [A, B], [A]]);
    // The newest accepted roster is cached.
    globalFetch.mockResolvedValue(json(200, { applied: true }));
    await sendRoster(DID, SPACE, [A]);
    expect(globalFetch).toHaveBeenCalledTimes(3);
  });

  it("sends again a roster the syncer answered as older than what it held", async () => {
    globalFetch.mockResolvedValueOnce(json(200, { applied: false }));
    await expect(sendRoster(DID, SPACE, [A])).resolves.toBe(true);
    await sendRoster(DID, SPACE, [A]);
    expect(globalFetch).toHaveBeenCalledTimes(2);
  });

  it("does not send the same roster twice, but sends a changed one", async () => {
    await sendRoster(DID, SPACE, [A, B]);
    await sendRoster(DID, SPACE, [B, A]);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    await sendRoster(DID, SPACE, [A]);
    expect(globalFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String((globalFetch.mock.calls[1] as [string, RequestInit])[1].body)).members).toEqual([A]);
  });

  it("sends the same roster again a week on", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    await sendRoster(DID, SPACE, [A]);
    vi.setSystemTime(new Date("2026-11-07T00:00:00Z"));
    await sendRoster(DID, SPACE, [A]);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-11-08T00:00:01Z"));
    await sendRoster(DID, SPACE, [A]);
    expect(globalFetch).toHaveBeenCalledTimes(2);
  });

  it("sends one that was refused again next time", async () => {
    globalFetch.mockResolvedValueOnce(json(403, { error: "NotSpaceAuthority" }));
    await expect(sendRoster(DID, SPACE, [A])).resolves.toBe(false);
    await expect(sendRoster(DID, SPACE, [A])).resolves.toBe(true);
    expect(globalFetch).toHaveBeenCalledTimes(2);
  });

  it("sends every time without storage", async () => {
    vi.stubGlobal("localStorage", undefined);
    await sendRoster(DID, SPACE, [A]);
    await sendRoster(DID, SPACE, [A]);
    expect(globalFetch).toHaveBeenCalledTimes(2);
  });

  it("does not send a roster past the syncer's cap", async () => {
    const many = Array.from({ length: 1001 }, (_, i) => `did:plc:${String(i).padStart(24, "a")}`);
    await expect(sendRoster(DID, SPACE, many)).resolves.toBe(false);
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

describe("invites", () => {
  const TO = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const globalFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", globalFetch);
    // The user's host returns a service-auth token for the invite method.
    vi.mocked(getSessionFetch).mockResolvedValue(async (pathname: string) => {
      expect(pathname).toContain(`lxm=${encodeURIComponent(SYNCER_LXM_INVITE)}`);
      expect(pathname).toContain(`aud=${encodeURIComponent(SYNCER_SERVICE_AUD)}`);
      return json(200, { token: "svc-token" });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("sendInvite posts to /invite with the bearer token", async () => {
    globalFetch.mockResolvedValue(json(200, {}));
    await sendInvite(DID, TO, SPACE);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    const [url, init] = globalFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${SYNCER_ENDPOINT}/invite`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer svc-token");
    expect(JSON.parse(String(init.body))).toEqual({ to: TO, space: SPACE });
  });

  it("sendInvite names a space opened by handle by its owner's DID", async () => {
    globalFetch.mockResolvedValue(json(200, {}));
    vi.mocked(resolveIdentity).mockResolvedValue({ did: "did:plc:owner" } as never);
    await sendInvite(DID, TO, "at:space/owner.example.com/com.example.board/self");
    const [, init] = globalFetch.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ to: TO, space: "at:space/did:plc:owner/com.example.board/self" });
  });

  it("sendInvite surfaces the syncer's message on failure", async () => {
    globalFetch.mockResolvedValue(
      json(403, {
        error: "NotSpaceAuthority",
        message: "Only the owner can invite people.",
      }),
    );
    await expect(sendInvite(DID, TO, SPACE)).rejects.toThrow(
      "Only the owner can invite people.",
    );
  });

  it("sendInvite falls back to the status when the body has no message", async () => {
    globalFetch.mockResolvedValue(new Response("nope", { status: 502 }));
    await expect(sendInvite(DID, TO, SPACE)).rejects.toThrow("HTTP 502");
  });

  it("sendInvite explains a sign-in that cannot mint the token", async () => {
    vi.mocked(getSessionFetch).mockResolvedValue(null);
    await expect(sendInvite(DID, TO, SPACE)).rejects.toThrow(/Sign out and sign in again/);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("ackInvite deletes /invite/:id with the bearer token", async () => {
    globalFetch.mockResolvedValue(json(200, {}));
    await ackInvite(DID, "id with/slash");
    const [url, init] = globalFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${SYNCER_ENDPOINT}/invite/${encodeURIComponent("id with/slash")}`);
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer svc-token");
  });

  it("mints a fresh token for every acknowledgement, since the syncer refuses a replayed one", async () => {
    globalFetch.mockResolvedValue(json(200, {}));
    const mints = vi.fn(async () => json(200, { token: "svc-token" }));
    vi.mocked(getSessionFetch).mockResolvedValue(mints);
    await Promise.all([ackInvite(DID, "a"), ackInvite(DID, "b"), ackInvite(DID, "c")]);
    expect(mints).toHaveBeenCalledTimes(3);
    expect(globalFetch).toHaveBeenCalledTimes(3);
  });
});

describe("stream revision checkpoints", () => {
  const write = (spaceRev: string, prevSpaceRev: string | null, repoRev = "repo-rev") => ({
    kind: "write" as const, space: SPACE, repo: DID, repoRev, data: { $bytes: "YWJj" }, spaceRev, prevSpaceRev,
  });
  it("forwards both revision domains without treating repoRev as sequence", () => {
    const receive = vi.fn();
    const deliver = __testing__.sequenceEvents(receive);
    deliver(write("001", null, "z"));
    deliver(write("002", "001", "a"));
    expect(receive.mock.calls.map(([event]) => event)).toEqual([write("001", null, "z"), write("002", "001", "a")]);
  });
  it("passes every notice on, and asks for a refetch on a gap", () => {
    const receive = vi.fn();
    const deliver = __testing__.sequenceEvents(receive);
    deliver(write("002", "001"));
    deliver(write("002", "001"));
    deliver(write("005", "004"));
    const resync = { kind: "resync", space: SPACE };
    expect(receive.mock.calls.map(([event]) => event)).toEqual([
      write("002", "001"), write("002", "001"), resync, write("005", "004"),
    ]);
  });
  it("is not silenced by a notice with a revision from the future", () => {
    const receive = vi.fn();
    const deliver = __testing__.sequenceEvents(receive);
    deliver(write("002", "001"));
    deliver(write("7zzzzzzzzzzzz", "002"));
    deliver(write("003", "002"));
    expect(receive).toHaveBeenLastCalledWith(write("003", "002"));
  });
  it("keeps sequence state across hello and resets it after deletion", () => {
    const receive = vi.fn();
    const deliver = __testing__.sequenceEvents(receive);
    deliver(write("002", "001"));
    deliver({ kind: "hello", spaces: [SPACE] });
    deliver(write("004", "003"));
    deliver({ kind: "deleted", space: SPACE });
    deliver(write("001", null));
    expect(receive.mock.calls.filter(([e]) => e.kind === "resync")).toHaveLength(1);
    expect(receive).toHaveBeenLastCalledWith(write("001", null));
  });
  it("counts a removal from the writer set in the revision chain", () => {
    const receive = vi.fn();
    const deliver = __testing__.sequenceEvents(receive);
    const removed = { kind: "removed" as const, space: SPACE, repo: DID, spaceRev: "003", prevSpaceRev: "002" };
    deliver(write("002", "001"));
    deliver(removed);
    deliver(write("004", "003"));
    expect(receive.mock.calls.map(([event]) => event)).toEqual([write("002", "001"), removed, write("004", "003")]);
  });
  it("does not advance a checkpoint from an incomplete old-format notice", () => {
    const receive = vi.fn();
    const deliver = __testing__.sequenceEvents(receive);
    deliver({ kind: "write", space: SPACE, repo: DID });
    deliver(write("002", "001"));
    expect(receive).toHaveBeenCalledTimes(1);
  });
});

describe("live credential proofs", () => {
  let stop: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(getSessionFetch).mockResolvedValue(async () => json(200, { token: "service-token" }));
  });
  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  /** A stream that sends one hello, then pings until aborted. */
  const streaming = (hello: Record<string, unknown>) => vi.fn<typeof fetch>(async (_input, init) => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(hello)}\n\n`));
        const ping = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), 25_000);
        init?.signal?.addEventListener("abort", () => {
          clearInterval(ping);
          controller.error(new DOMException("aborted", "AbortError"));
        }, { once: true });
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });

  it("asks again at once for a space whose syncer token is new, so its credential registers the syncer", async () => {
    const proofFor = vi.fn(async () => ({ credential: "c", headers: {}, expiresAt: Date.now() + 600_000 }));
    vi.mocked(getSpaceCredential).mockResolvedValue({ proofFor } as never);
    vi.mocked(rememberNotifyTokens).mockReturnValueOnce([SPACE]).mockReturnValue([]);
    const transport = streaming({ kind: "hello", spaces: [SPACE], tokens: { [SPACE]: "tok" } });
    vi.stubGlobal("fetch", transport);
    stop = subscribeLive(DID, [SPACE], vi.fn());
    await vi.advanceTimersByTimeAsync(1);
    expect(rememberNotifyTokens).toHaveBeenCalledWith({ [SPACE]: "tok" });
    expect(forgetSpaceCredential).toHaveBeenCalledWith(DID, SPACE);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("asks again at once for a space whose registration lapsed", async () => {
    const proofFor = vi.fn(async () => ({ credential: "c", headers: {}, expiresAt: Date.now() + 600_000 }));
    vi.mocked(getSpaceCredential).mockResolvedValue({ proofFor } as never);
    const transport = vi.fn<typeof fetch>(async (_input, init) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ kind: "hello", spaces: [SPACE] })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ kind: "resync", space: SPACE })}\n\n`));
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    vi.stubGlobal("fetch", transport);
    const received = vi.fn();
    stop = subscribeLive(DID, [SPACE], received);
    await vi.advanceTimersByTimeAsync(1);
    expect(forgetSpaceCredential).toHaveBeenCalledWith(DID, SPACE);
    expect(received).toHaveBeenCalledWith({ kind: "resync", space: SPACE });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(transport.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  const proofOf = (space: string) => ({
    proofFor: async () => ({ credential: `c-${space}`, headers: {}, expiresAt: Date.now() + 600_000 }),
  });
  const spaceN = (n: number) => `at:space/did:plc:owner${n}/computer.spaces.chat/room`;
  const bodySpaces = (transport: ReturnType<typeof streaming>, call: number) =>
    (JSON.parse(String(transport.mock.calls[call][1]?.body)) as { spaces: { space: string }[] }).spaces.map((x) => x.space);

  it("proves at most six spaces at once and opens the stream with all of them", async () => {
    let inFlight = 0;
    let peak = 0;
    vi.mocked(getSpaceCredential).mockImplementation((async (_did: string, _f: unknown, space: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 100));
      inFlight--;
      return proofOf(space);
    }) as never);
    const transport = streaming({ kind: "hello" });
    vi.stubGlobal("fetch", transport);
    const spaces = Array.from({ length: 20 }, (_, i) => spaceN(i));
    stop = subscribeLive(DID, spaces, vi.fn());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(peak).toBe(6);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(bodySpaces(transport, 0)).toEqual(spaces);
  });

  it("stops waiting for a space after ten seconds and opens with the rest, then asks again", async () => {
    const stalled = new Set([spaceN(0), spaceN(1), spaceN(2)]);
    vi.mocked(getSpaceCredential).mockImplementation(((_did: string, _f: unknown, space: string, opts?: { signal?: AbortSignal }) =>
      stalled.has(space)
        ? new Promise((_resolve, reject) => opts?.signal?.addEventListener("abort", () => reject(new DOMException("slow", "AbortError"))))
        : Promise.resolve(proofOf(space))) as never);
    const transport = streaming({ kind: "hello" });
    vi.stubGlobal("fetch", transport);
    const spaces = Array.from({ length: 10 }, (_, i) => spaceN(i));
    stop = subscribeLive(DID, spaces, vi.fn());
    await vi.advanceTimersByTimeAsync(9_000);
    expect(transport).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(bodySpaces(transport, 0)).toEqual(spaces.slice(3));
    // A missing space is retried on the normal schedule.
    stalled.clear();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(bodySpaces(transport, 1).sort()).toEqual([...spaces].sort());
  });

  it("also stops waiting for a proof that never comes", async () => {
    vi.mocked(getSpaceCredential).mockImplementation(((_did: string, _f: unknown, space: string) =>
      Promise.resolve(space === spaceN(0) ? { proofFor: () => new Promise(() => {}) } : proofOf(space))) as never);
    const transport = streaming({ kind: "hello" });
    vi.stubGlobal("fetch", transport);
    stop = subscribeLive(DID, [spaceN(0), spaceN(1)], vi.fn());
    await vi.advanceTimersByTimeAsync(10_100);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(bodySpaces(transport, 0)).toEqual([spaceN(1)]);
  });

  it("opens after the round's own limit when many hosts stall, and tries the unreached ones first next time", async () => {
    const stalled = new Set(Array.from({ length: 40 }, (_, i) => spaceN(i)));
    const asked: string[] = [];
    vi.mocked(getSpaceCredential).mockImplementation(((_did: string, _f: unknown, space: string, opts?: { signal?: AbortSignal }) => {
      asked.push(space);
      return stalled.has(space)
        ? new Promise((_resolve, reject) => opts?.signal?.addEventListener("abort", () => reject(new DOMException("slow", "AbortError"))))
        : Promise.resolve(proofOf(space));
    }) as never);
    const transport = streaming({ kind: "hello" });
    vi.stubGlobal("fetch", transport);
    const spaces = [...stalled, spaceN(99)];
    stop = subscribeLive(DID, spaces, vi.fn());
    await vi.advanceTimersByTimeAsync(25_100);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(bodySpaces(transport, 0)).toEqual([]);
    // 25 seconds at six per ten seconds covers 18 of the 41.
    expect(asked.length).toBe(18);
    asked.length = 0;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(asked[0]).toBe(spaceN(18));
  });

  it("backs off between failed connections, doubling to a cap, and starts over after a healthy stream", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    let calls = 0;
    const encoder = new TextEncoder();
    const transport = vi.fn<typeof fetch>(async () => {
      calls++;
      if (calls !== 6) return json(503, {});
      // The sixth stays open 25 seconds, then the syncer closes it.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ kind: "hello", spaces: [] })}\n\n`));
          setTimeout(() => controller.close(), 25_000);
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    vi.stubGlobal("fetch", transport);
    stop = subscribeLive(DID, [], vi.fn());
    const t0 = Date.now();
    // Attempts at 0, 1, 3, 7 and 15 seconds, then 31.
    for (const [at, count] of [[0.5, 1], [1.5, 2], [3.5, 3], [7.5, 4], [15.5, 5], [30.5, 5], [31.5, 6]] as const) {
      await vi.advanceTimersByTimeAsync(at * 1_000 - (Date.now() - t0));
      expect(calls, `at ${at}s`).toBe(count);
    }
    // The stream closes at 56 seconds and the next attempt is a second later.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(calls).toBe(6);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(7);
  });

  it("never waits longer than a minute between failed connections", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const transport = vi.fn<typeof fetch>(async () => json(503, {}));
    vi.stubGlobal("fetch", transport);
    stop = subscribeLive(DID, [], vi.fn());
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const before = transport.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(transport.mock.calls.length - before).toBeGreaterThanOrEqual(10);
    expect(transport.mock.calls.length - before).toBeLessThanOrEqual(11);
  });

  it("waits the full minute after a rate limit, whatever the jitter", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const transport = vi.fn<typeof fetch>(async () => json(429, {}));
    vi.stubGlobal("fetch", transport);
    stop = subscribeLive(DID, [], vi.fn());
    await vi.advanceTimersByTimeAsync(59_000);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("does not reconnect without a pause when credentials keep lapsing at once", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    // Each proof is already due for renewal, so the stream is cut after a second.
    vi.mocked(getSpaceCredential).mockResolvedValue({
      proofFor: async () => ({ credential: "c", headers: {}, expiresAt: Date.now() + 61_000 }),
    } as never);
    const transport = streaming({ kind: "hello" });
    vi.stubGlobal("fetch", transport);
    stop = subscribeLive(DID, [SPACE], vi.fn());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it("sends signed inner proofs, preserves outer Bearer auth and renews before expiry", async () => {
    const headers = {
      authorization: "Atproto-Space-Credential credential-token",
      "atproto-space-audience": SYNCER_CREDENTIAL_AUDIENCE,
      "signature-input": 'atproto-space-credential=("authorization" "atproto-space-audience");tag="atproto-space-credential"',
      signature: "atproto-space-credential=:signature:",
    };
    const proofFor = vi.fn(async () => ({ credential: "credential-token", headers, expiresAt: Date.now() + 600_000 }));
    vi.mocked(getSpaceCredential).mockResolvedValue({ proofFor } as never);
    const transport = vi.fn<typeof fetch>(async (_input, init) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ kind: "hello", spaces: [SPACE] })}\n\n`));
          const ping = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), 25_000);
          init?.signal?.addEventListener("abort", () => {
            clearInterval(ping);
            controller.error(new DOMException("aborted", "AbortError"));
          }, { once: true });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    vi.stubGlobal("fetch", transport);
    stop = subscribeLive(DID, [SPACE], vi.fn());
    await vi.advanceTimersByTimeAsync(1);
    expect(proofFor).toHaveBeenCalledWith(SYNCER_CREDENTIAL_AUDIENCE);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(url).toBe(`${SYNCER_ENDPOINT}/events`);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer service-token");
    expect(JSON.parse(String(init?.body))).toEqual({ spaces: [{ space: SPACE, credential: "credential-token", headers }] });
    await vi.advanceTimersByTimeAsync(540_000);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(proofFor).toHaveBeenCalledTimes(2);
  });
});

describe("a refused live connection", () => {
  let stop: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    useLiveStatus.getState().set("off");
    useLiveStatus.getState().refuse(null);
  });
  afterEach(() => {
    stop?.();
    stop = undefined;
    useAuthStore.setState({ sessions: [], activeSessionDid: null });
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const missing = "Missing required scope \"rpc:computer.spaces.events?aud=did:web:syncer.spaces.computer%23atproto_space_syncer\"";

  it("names the account whose sign-in lacks the grant, and does not ask again on its own", async () => {
    const host = vi.fn(async () => json(403, { error: "ScopeMissingError", message: missing }));
    vi.mocked(getSessionFetch).mockResolvedValue(host);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>());
    stop = subscribeLive(DID, [], vi.fn());
    await vi.advanceTimersByTimeAsync(1);
    const live = useLiveStatus.getState();
    expect(live.state).toBe("denied");
    expect(live.refusedDid).toBe(DID);
    expect(live.detail).toContain("ScopeMissingError");
    // The same sign-in gets the same refusal, so it asks only once.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(host).toHaveBeenCalledTimes(1);
  });

  it("never asks the host for a sign-in that holds no grant for the syncer", async () => {
    const host = vi.fn(async () => json(403, { error: "ScopeMissingError", message: missing }));
    vi.mocked(getSessionFetch).mockResolvedValue(host);
    const transport = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", transport);
    const signIns = [
      // Read only.
      { mode: "read-only", grantedScopes: READONLY_SCOPES, spacesCapable: true },
      // A host without spaces.
      { mode: "explorer", grantedScopes: STOCK_PDS_SCOPES, spacesCapable: false },
    ] as const;
    for (const signIn of signIns) {
      useAuthStore.setState({
        sessions: [{ did: DID, handle: "reader.example", createdAt: 0, ...signIn, grantedScopes: [...signIn.grantedScopes] }],
        activeSessionDid: DID,
      });
      stop = subscribeLive(DID, [SPACE], vi.fn());
      await vi.advanceTimersByTimeAsync(120_000);
      stop();
      expect(getSessionFetch).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      expect(useLiveStatus.getState()).toMatchObject({ state: "off", detail: null, refusedDid: null });
    }
  });

  it("stops asking once the host is found to have no spaces", async () => {
    // Not known yet whether the host has spaces, and it is failing for now.
    const host = vi.fn(async () => json(503, {}));
    vi.mocked(getSessionFetch).mockResolvedValue(host);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>());
    const signIn = { did: DID, handle: "new.example", createdAt: 0, mode: "explorer" as const, grantedScopes: [...STOCK_PDS_SCOPES] };
    useAuthStore.setState({ sessions: [{ ...signIn, spacesCapable: null }], activeSessionDid: DID });
    stop = subscribeLive(DID, [], vi.fn());
    await vi.advanceTimersByTimeAsync(5_000);
    const asked = host.mock.calls.length;
    expect(asked).toBeGreaterThan(1);
    expect(useLiveStatus.getState().state).toBe("reconnecting");
    useAuthStore.setState({ sessions: [{ ...signIn, spacesCapable: false }] });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(host).toHaveBeenCalledTimes(asked);
    expect(useLiveStatus.getState()).toMatchObject({ state: "off", detail: null });
  });

  it("still asks for a full sign-in, which is refused when its grant is missing", async () => {
    const host = vi.fn(async () => json(403, { error: "ScopeMissingError", message: missing }));
    vi.mocked(getSessionFetch).mockResolvedValue(host);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>());
    useAuthStore.setState({
      sessions: [{ did: DID, handle: "full.example", createdAt: 0, mode: "explorer", grantedScopes: [], spacesCapable: true }],
      activeSessionDid: DID,
    });
    stop = subscribeLive(DID, [], vi.fn());
    await vi.advanceTimersByTimeAsync(1);
    expect(host).toHaveBeenCalledTimes(1);
    expect(useLiveStatus.getState()).toMatchObject({ state: "denied", refusedDid: DID });
  });

  it("keeps the refusal through a fresh subscription until a token is had", async () => {
    let grant = false;
    vi.mocked(getSessionFetch).mockResolvedValue(async () =>
      grant ? json(200, { token: "service-token" }) : json(403, { error: "ScopeMissingError", message: missing }),
    );
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => json(503, {})));
    stop = subscribeLive(DID, [], vi.fn());
    await vi.advanceTimersByTimeAsync(1);
    stop();
    // A window opened or closed, so the stream resubscribes.
    expect(useLiveStatus.getState().state).toBe("off");
    expect(useLiveStatus.getState().refusedDid).toBe(DID);
    grant = true;
    stop = subscribeLive(DID, [], vi.fn());
    expect(useLiveStatus.getState().refusedDid).toBe(DID);
    await vi.advanceTimersByTimeAsync(1);
    expect(useLiveStatus.getState().refusedDid).toBeNull();
  });

  it("counts a refusal once, however often a fresh subscription is refused again", () => {
    const start = useLiveStatus.getState().refusal;
    useLiveStatus.getState().refuse(DID);
    useLiveStatus.getState().refuse(DID);
    expect(useLiveStatus.getState().refusal).toBe(start + 1);
    useLiveStatus.getState().refuse(null);
    useLiveStatus.getState().refuse(DID);
    expect(useLiveStatus.getState().refusal).toBe(start + 3);
  });

  it("does not name the account when the syncer itself refused", async () => {
    vi.mocked(getSessionFetch).mockResolvedValue(async () => json(200, { token: "service-token" }));
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => json(403, { error: "Denied" })));
    stop = subscribeLive(DID, [], vi.fn());
    await vi.advanceTimersByTimeAsync(1);
    const live = useLiveStatus.getState();
    expect(live.state).toBe("denied");
    expect(live.refusedDid).toBeNull();
  });
});
