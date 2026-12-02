import { describe, expect, it, vi } from "vitest";
import { XrpcError } from "@/lib/spaces/errors";

vi.mock("@/stores/auth", () => ({ useActiveSession: () => null }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("@/lib/spaces/credential", () => ({ getSpaceCredential: vi.fn() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn() }));
vi.mock("@/lib/spaces/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/spaces/client")>()),
  describeSpace: vi.fn(),
  listWriters: vi.fn(),
  readRepoRecords: vi.fn(),
}));

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { describeSpace, listWriters, readRepoRecords } from "@/lib/spaces/client";
import { getSpaceCredential } from "@/lib/spaces/credential";
import { againOnHostFailure, assertReadable, spaceAccessQueryOptions, spaceContentsQueryOptions, retainedContents, type SpaceAccessState } from "./use-spaces";

const ME = "did:plc:me";
const THEM = "did:plc:them";
const session = vi.fn() as never;
const credentialFetch = vi.fn() as never;

async function open(space: string) {
  const options = spaceAccessQueryOptions(ME, space);
  return (options.queryFn as () => Promise<unknown>)();
}

function ready(authority: string) {
  vi.mocked(getSessionFetch).mockResolvedValue(session);
  vi.mocked(getSpaceCredential).mockResolvedValue({ fetch: credentialFetch } as never);
  vi.mocked(resolveIdentity).mockResolvedValue({ did: authority, spaceHost: "https://host.example" } as never);
  vi.mocked(listWriters).mockResolvedValue({ repos: [], entries: 0 });
  vi.mocked(describeSpace).mockResolvedValue({ config: { kind: "member" } as never });
}

describe("opening a space", () => {
  it("reads the policy of my own space with my sign-in, not the credential", async () => {
    ready(ME);
    const out = await open(`at:space/${ME}/a.b.c/self`);
    expect(describeSpace).toHaveBeenLastCalledWith(session, null, `at:space/${ME}/a.b.c/self`);
    expect(out).toMatchObject({ state: "ready", config: { kind: "member" } });
  });

  it("does not ask for another person's policy: only the owner may read it", async () => {
    ready(THEM);
    vi.mocked(describeSpace).mockClear();
    const out = await open(`at:space/${THEM}/a.b.c/self`);
    expect(describeSpace).not.toHaveBeenCalled();
    expect(out).toMatchObject({ state: "ready", config: null });
  });

  it("takes SpaceNotFound from another authority as closed to me, and SpaceDeleted as gone", async () => {
    ready(THEM);
    vi.mocked(getSpaceCredential).mockRejectedValueOnce(new XrpcError(400, "SpaceNotFound", "no"));
    expect(await open(`at:space/${THEM}/a.b.c/self`)).toMatchObject({ state: "denied" });
    vi.mocked(getSpaceCredential).mockRejectedValueOnce(new XrpcError(400, "SpaceDeleted", "gone"));
    expect(await open(`at:space/${THEM}/a.b.c/self`)).toMatchObject({ state: "absent" });
    vi.mocked(getSpaceCredential).mockRejectedValueOnce(new XrpcError(400, "SpaceNotFound", "no"));
    expect(await open(`at:space/${ME}/a.b.c/self`)).toMatchObject({ state: "absent" });
    // My own space, named by my handle.
    ready(ME);
    vi.mocked(getSpaceCredential).mockRejectedValueOnce(new XrpcError(400, "SpaceNotFound", "no"));
    expect(await open("at:space/me.example/a.b.c/self")).toMatchObject({ state: "absent" });
    // A handle that doesn't resolve, so the owner is unknown.
    vi.mocked(resolveIdentity).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(getSpaceCredential).mockRejectedValueOnce(new XrpcError(400, "SpaceNotFound", "no"));
    expect(await open("at:space/me.example/a.b.c/self")).toMatchObject({ state: "error" });
  });
});

describe("againOnHostFailure", () => {
  it("asks again after a server error and returns the answer that comes", async () => {
    const run = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new XrpcError(500, "InternalServerError", "Internal Server Error"))
      .mockResolvedValueOnce("ok");
    await expect(againOnHostFailure(run, [0, 0])).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("gives up after the last wait with the host's error", async () => {
    const failure = new XrpcError(503, "ServiceUnavailable", "down");
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(failure);
    await expect(againOnHostFailure(run, [0, 0])).rejects.toBe(failure);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("does not ask again for anything that is not a server error", async () => {
    const denied = new XrpcError(403, "NotAuthorized", "no");
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(denied);
    await expect(againOnHostFailure(run, [0, 0])).rejects.toBe(denied);
    expect(run).toHaveBeenCalledTimes(1);
    const plain = vi.fn<() => Promise<string>>().mockRejectedValue(new Error("offline"));
    await expect(againOnHostFailure(plain, [0, 0])).rejects.toThrow("offline");
    expect(plain).toHaveBeenCalledTimes(1);
  });
});

describe("reading a space's contents", () => {
  const SPACE = "at:space/did:plc:me/computer.spaces.home/self";
  const access = {
    state: "ready",
    credential: { token: "t".repeat(20), fetch: credentialFetch },
    config: null,
    spaceHost: "https://host.example",
    repos: [
      { did: ME, repoRev: "b", data: null, spaceRev: "1" },
      { did: THEM, repoRev: "a", data: null, spaceRev: "1" },
    ],
    authorityDid: ME,
    viewerDid: ME,
  } as unknown as SpaceAccessState;
  const read = () => (spaceContentsQueryOptions(SPACE, access).queryFn as () => Promise<import("./use-spaces").SpaceContents>)();
  const rec = (rkey: string, value: unknown = { text: "hi" }) => ({ collection: "c", rkey, cid: null, value, rev: "" });

  it("throws when my own repo cannot be read, so the last contents stay", async () => {
    vi.mocked(resolveIdentity).mockResolvedValue({ did: ME, pds: "https://pds.example" } as never);
    vi.mocked(readRepoRecords).mockImplementation(async (_f, _h, p) => {
      if (p.repo === ME) throw new Error("offline");
      return { records: [rec("1")], source: "listRecords" };
    });
    await expect(read()).rejects.toThrow("offline");
  });

  it("throws when every repo fails", () => {
    expect(() => assertReadable(ME, [THEM], [{ did: THEM, message: "down" }])).toThrow("down");
  });

  it("keeps the rest, with the failure listed, when another member's repo fails", async () => {
    vi.mocked(resolveIdentity).mockResolvedValue({ did: ME, pds: "https://pds.example" } as never);
    vi.mocked(readRepoRecords).mockImplementation(async (_f, _h, p) => {
      if (p.repo === THEM) throw new Error("hung");
      return { records: [rec("1")], source: "listRecords" };
    });
    const out = await read();
    expect(out.records).toHaveLength(1);
    expect(out.failures).toEqual([{ did: THEM, message: "hung" }]);
  });

  it("refuses a record over the size cap and says so", async () => {
    vi.mocked(resolveIdentity).mockResolvedValue({ did: ME, pds: "https://pds.example" } as never);
    vi.mocked(readRepoRecords).mockResolvedValue({
      records: [rec("big", { text: "x".repeat(101 * 1024) }), rec("small")],
      source: "listRecords",
    });
    const out = await read();
    expect(out.records.map((r) => r.rkey)).toEqual(["small", "small"]);
    expect(out.refused).toHaveLength(2);
    expect(out.refused[0].rkey).toBe("big");
  });
});

describe("retainedContents", () => {
  const contents = (authors: string[]) =>
    ({ records: authors.map((author) => ({ author, rkey: author })), refused: [] }) as never;
  const open = { state: "ready", repos: [{ did: ME }] } as never;
  it("drops a writer taken out since the kept read", () => {
    const kept = contents([ME, THEM]);
    expect(retainedContents(kept, undefined, open)!.records.map((r) => r.author)).toEqual([ME]);
  });
  it("returns a fresh read as it is", () => {
    const fresh = contents([ME, THEM]);
    expect(retainedContents(fresh, fresh, open)).toBe(fresh);
  });
  it("keeps nothing once the space is gone", () => {
    expect(retainedContents(contents([ME]), undefined, { state: "absent" } as never)).toBeUndefined();
  });
  it("keeps what was read while a read fails and the space is still there", () => {
    const kept = contents([ME]);
    expect(retainedContents(kept, undefined, { state: "error" } as never)).toBe(kept);
  });
});
