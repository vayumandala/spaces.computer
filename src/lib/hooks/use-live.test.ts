import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/spaces/live", () => ({ subscribeLive: vi.fn() }));
vi.mock("@/stores/invites", () => ({ useInvites: { getState: vi.fn() } }));
vi.mock("@/stores/auth", () => ({ useAuthStore: { getState: vi.fn() } }));

import { createNoticeGate, watchedKey } from "./use-live";

const A = "at:space/did:plc:a/computer.spaces.chat/one";
const B = "at:space/did:plc:b/computer.spaces.chat/two";

describe("notice gate", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A refetch that stays in flight until released. */
  const slowRefetch = () => {
    const releases: (() => void)[] = [];
    const refetch = vi.fn(() => new Promise<void>((resolve) => { releases.push(resolve); }));
    return { refetch, release: async () => { releases.shift()?.(); await vi.advanceTimersByTimeAsync(0); } };
  };

  it("refetches the first notice of a quiet space at once", () => {
    const refetch = vi.fn();
    const gate = createNoticeGate(refetch, vi.fn());
    gate.refetch(A);
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith(A);
  });

  it("turns a burst into one refetch now and one more after the gap", async () => {
    const refetch = vi.fn();
    const gate = createNoticeGate(refetch, vi.fn());
    for (let i = 0; i < 600; i++) gate.refetch(A);
    await vi.advanceTimersByTimeAsync(0);
    expect(refetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(refetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(refetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("keeps one refetch in flight and one queued behind it", async () => {
    const { refetch, release } = slowRefetch();
    const gate = createNoticeGate(refetch, vi.fn());
    gate.refetch(A);
    await vi.advanceTimersByTimeAsync(5_000);
    for (let i = 0; i < 50; i++) gate.refetch(A);
    expect(refetch).toHaveBeenCalledTimes(1);
    await release();
    expect(refetch).toHaveBeenCalledTimes(2);
    await release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("does not wait for another space's refetch", () => {
    const refetch = vi.fn();
    const gate = createNoticeGate(refetch, vi.fn());
    gate.refetch(A);
    gate.refetch(B);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("starts again after a failed refetch", async () => {
    const refetch = vi.fn(async () => { throw new Error("offline"); });
    const gate = createNoticeGate(refetch, vi.fn());
    gate.refetch(A);
    await vi.advanceTimersByTimeAsync(2_000);
    gate.refetch(A);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("signals the first write of a space and not again within the window", () => {
    const signal = vi.fn();
    const gate = createNoticeGate(vi.fn(), signal);
    gate.signal(A, "did:plc:x", "r1");
    gate.signal(A, "did:plc:x", "r2");
    gate.signal(B, "did:plc:x", "r1");
    expect(signal).toHaveBeenCalledTimes(2);
    expect(signal).toHaveBeenNthCalledWith(1, A, "did:plc:x", "r1");
    vi.advanceTimersByTime(5_000);
    gate.signal(A, "did:plc:x", "r3");
    expect(signal).toHaveBeenCalledTimes(3);
  });

  it("drops pending work when let go", async () => {
    const refetch = vi.fn();
    const gate = createNoticeGate(refetch, vi.fn());
    gate.refetch(A);
    gate.refetch(A);
    gate.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

describe("watchedKey", () => {
  it("keeps the settled set for the same account", () => {
    expect(watchedKey({ did: "did:plc:a", key: A }, "did:plc:a", `${A}\n${B}`)).toBe(A);
  });

  it("drops another account's settled set at once", () => {
    expect(watchedKey({ did: "did:plc:a", key: A }, "did:plc:b", B)).toBe(B);
  });
});
