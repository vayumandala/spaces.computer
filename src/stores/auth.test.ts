import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { applyStoredSessions, mergeStoredSessions, useAuthStore, watchStoredSessions } from "./auth";
import type { AuthSession } from "@/lib/auth/types";
import { AUTH_STORAGE_KEY } from "@/lib/auth/constants";
import { clearNotifyTokens, rememberNotifyTokens } from "@/lib/spaces/credential";

const s = (did: string) => ({ did, handle: `${did}.example` }) as unknown as AuthSession;

describe("mergeStoredSessions", () => {
  it("takes an account another tab added and keeps this tab's active one", () => {
    const out = mergeStoredSessions({ sessions: [s("a")], activeSessionDid: "a" }, { sessions: [s("a"), s("b")] });
    expect(out.sessions.map((x) => x.did)).toEqual(["a", "b"]);
    expect(out.activeSessionDid).toBe("a");
  });

  it("drops an account another tab signed out and falls back", () => {
    const out = mergeStoredSessions({ sessions: [s("a"), s("b")], activeSessionDid: "a" }, { sessions: [s("b")] });
    expect(out).toEqual({ sessions: [s("b")], activeSessionDid: "b" });
  });

  it("ignores a value that is not a list", () => {
    const cur = { sessions: [s("a")], activeSessionDid: "a" };
    expect(mergeStoredSessions(cur, {})).toBe(cur);
  });
});

it("keeps active queries on another sign-in and clears them when that account signs out elsewhere", async () => {
  const events = new EventTarget();
  let saved = JSON.stringify({ state: { sessions: [s("a")] } });
  const storage = { getItem: () => saved };
  vi.stubGlobal("window", Object.assign(events, { localStorage: storage }));
  const client = new QueryClient();
  const key = ["blob-text", "shared-space", "writer", "file"];
  useAuthStore.setState({ sessions: [s("a")], activeSessionDid: "a" });
  const registrations = { "shared-space": "registration-fixture" };
  clearNotifyTokens();
  expect(rememberNotifyTokens(registrations)).toEqual(["shared-space"]);
  client.setQueryData(key, "cached text");
  const stop = watchStoredSessions(client);
  const change = (...dids: string[]) => {
    saved = JSON.stringify({ state: { sessions: dids.map(s) } });
    events.dispatchEvent(Object.assign(new Event("storage"), { key: AUTH_STORAGE_KEY, storageArea: storage }));
  };
  try {
    change("a", "b");
    await vi.waitFor(() => expect(useAuthStore.getState().sessions).toHaveLength(2));
    expect(useAuthStore.getState().activeSessionDid).toBe("a");
    expect(client.getQueryData(key)).toBe("cached text");

    change("b");
    await vi.waitFor(() => expect(useAuthStore.getState().activeSessionDid).toBe("b"));
    expect(client.getQueryData(key)).toBeUndefined();
    expect(rememberNotifyTokens(registrations)).toEqual([]);

    client.setQueryData(key, "other account text");
    change();
    await vi.waitFor(() => expect(useAuthStore.getState().activeSessionDid).toBeNull());
    expect(client.getQueryData(key)).toBeUndefined();
    expect(rememberNotifyTokens(registrations)).toEqual(["shared-space"]);
  } finally {
    stop();
    clearNotifyTokens();
    client.clear();
    vi.unstubAllGlobals();
  }
});

describe("applyStoredSessions", () => {
  const stored = (...dids: string[]) => JSON.stringify({ state: { sessions: dids.map(s) } });

  it("cleans up the outgoing active account, then switches", () => {
    useAuthStore.setState({ sessions: [s("a"), s("b")], activeSessionDid: "a" });
    const left: string[] = [];
    applyStoredSessions(stored("b"), (did) => left.push(did));
    expect(left).toEqual(["a"]);
    expect(useAuthStore.getState().activeSessionDid).toBe("b");
  });

  it("applies the list it is given, so a newer sign-in here is not undone by a read made earlier", () => {
    useAuthStore.setState({ sessions: [s("a"), s("c")], activeSessionDid: "c" });
    const left: string[] = [];
    // The re-read list from the other tab also has the new account.
    applyStoredSessions(stored("a", "c"), (did) => left.push(did));
    expect(left).toEqual([]);
    expect(useAuthStore.getState().sessions.map((x) => x.did)).toEqual(["a", "c"]);
  });
});
