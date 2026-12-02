import { beforeEach, describe, expect, it, vi } from "vitest";
import { XrpcError } from "./errors";

vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn(async () => vi.fn()) }));
vi.mock("./credential", () => ({ getSpaceCredential: vi.fn(), forgetSpaceCredential: vi.fn() }));
vi.mock("./client", () => ({
  createSpace: vi.fn(),
  getRecord: vi.fn(),
  readRepoRecords: vi.fn(),
  interpretMintFailure: vi.fn(() => "absent"),
}));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn() }));
vi.mock("@/lib/hooks/use-spaces", () => ({ wasRead: vi.fn() }));

import { getSpaceCredential } from "./credential";
import { createSpace } from "./client";
import { ensureHomeSpace } from "./home";

const ME = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

beforeEach(() => {
  vi.mocked(getSpaceCredential).mockReset().mockRejectedValue(new XrpcError(404, "SpaceNotFound", "no"));
  vi.mocked(createSpace).mockReset();
});

describe("ensureHomeSpace", () => {
  it("creates the home once for two first saves at the same moment", async () => {
    let done!: () => void;
    vi.mocked(createSpace).mockReturnValue(new Promise((r) => (done = () => r({ uri: "x" }))) as never);
    const both = Promise.all([ensureHomeSpace(ME), ensureHomeSpace(ME)]);
    await vi.waitFor(() => expect(createSpace).toHaveBeenCalled());
    done();
    await expect(both).resolves.toHaveLength(2);
    expect(createSpace).toHaveBeenCalledTimes(1);
  });

  it("takes a home another device made first", async () => {
    vi.mocked(createSpace).mockRejectedValue(new XrpcError(409, "SpaceAlreadyExists", "exists"));
    await expect(ensureHomeSpace(ME)).resolves.toMatchObject({ space: expect.stringContaining(ME) });
  });

  it("fails on any other refusal", async () => {
    vi.mocked(createSpace).mockRejectedValue(new XrpcError(400, "InvalidRequest", "no"));
    await expect(ensureHomeSpace(ME)).rejects.toThrow("no");
  });
});
