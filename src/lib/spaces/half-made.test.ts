/**
 * Deleting a partly created space: a failed delete is retried twice, and
 * stops early once the host reports the space gone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionFetch } from "./credential";
import { XrpcError } from "./errors";

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return { ...actual, deleteSpace: vi.fn() };
});
vi.mock("./credential", () => ({ getSpaceCredential: vi.fn() }));

import { deleteSpace } from "./client";
import { getSpaceCredential } from "./credential";
import { deleteHalfMade } from "./half-made";

const OWNER = "did:plc:abc123";
const SPACE = `at:space/${OWNER}/computer.spaces.calendar/3mabcdefghik2`;
const sessionFetch: SessionFetch = async () => new Response();
const fellOver = new XrpcError(500, "UpstreamFailure", "The host fell over");

/** Run to completion, including the waits between retries. */
async function run(): Promise<boolean> {
  const gone = deleteHalfMade(OWNER, sessionFetch, SPACE);
  await vi.runAllTimersAsync();
  return gone;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.mocked(deleteSpace).mockResolvedValue(undefined);
  vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("deleteHalfMade", () => {
  it("deletes it once when the host takes the delete", async () => {
    expect(await run()).toBe(true);
    expect(deleteSpace).toHaveBeenCalledTimes(1);
    expect(deleteSpace).toHaveBeenCalledWith(sessionFetch, SPACE);
    expect(getSpaceCredential).not.toHaveBeenCalled();
  });

  it("tries again while the space is still there, asking its host afresh", async () => {
    vi.mocked(deleteSpace).mockRejectedValueOnce(fellOver);
    expect(await run()).toBe(true);
    expect(deleteSpace).toHaveBeenCalledTimes(2);
    expect(getSpaceCredential).toHaveBeenCalledWith(OWNER, sessionFetch, SPACE, { maxAgeMs: 0 });
  });

  it("stops when the host says the space is gone (the delete landed, its answer lost)", async () => {
    vi.mocked(deleteSpace).mockRejectedValue(fellOver);
    vi.mocked(getSpaceCredential).mockRejectedValue(new XrpcError(404, "SpaceNotFound", "No such space"));
    expect(await run()).toBe(true);
    expect(deleteSpace).toHaveBeenCalledTimes(1);
  });

  it("gives up after three tries while the space is still there", async () => {
    vi.mocked(deleteSpace).mockRejectedValue(fellOver);
    expect(await run()).toBe(false);
    expect(deleteSpace).toHaveBeenCalledTimes(3);
  });

  it("gives up after three tries when the host cannot say", async () => {
    vi.mocked(deleteSpace).mockRejectedValue(fellOver);
    vi.mocked(getSpaceCredential).mockRejectedValue(new XrpcError(502, "UpstreamFailure", "no answer"));
    expect(await run()).toBe(false);
    expect(deleteSpace).toHaveBeenCalledTimes(3);
  });
});
