import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

type Listener = (event: Record<string, unknown>) => void;

/** Runs public/sw.js against a stub of the worker's global scope. */
function load(clients: { url: string; visibilityState: string; focused: boolean; focus?: () => Promise<void>; navigate?: (u: string) => Promise<void> }[]) {
  const listeners = new Map<string, Listener>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const openWindow = vi.fn(async () => {});
  const self = {
    location: { origin: "https://spaces.test" },
    addEventListener: (type: string, fn: Listener) => void listeners.set(type, fn),
    skipWaiting: () => {},
    clients: { claim: async () => {}, matchAll: async () => clients, openWindow },
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => void shown.push({ title, options }) },
  };
  new Function("self", readFileSync("public/sw.js", "utf8"))(self);
  const run = async (type: string, event: Record<string, unknown>) => {
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => void (pending = p) });
    await pending;
  };
  return { run, shown, openWindow };
}

const push = (payload: unknown) => ({ data: { json: () => payload } });
const SPACE = "at:space/did:plc:abc/computer.spaces.chat/room";

describe("service worker", () => {
  it("shows a chat notification that replaces the last one for the same space", async () => {
    const sw = load([]);
    await sw.run("push", push({ kind: "chat", space: SPACE }));
    expect(sw.shown).toHaveLength(1);
    expect(sw.shown[0].title).toBe("spaces.computer");
    expect(sw.shown[0].options).toMatchObject({
      body: "New activity",
      tag: SPACE,
      // After the #, so opening it does not send the chat's address to the server.
      data: { url: "/#at:space/did:plc:abc/computer.spaces.chat/room" },
    });
  });

  it("shows an invite notification that opens the Invites window", async () => {
    const sw = load([]);
    await sw.run("push", push({ kind: "invite" }));
    expect(sw.shown[0].options).toMatchObject({ body: "New invite", tag: "invites", data: { url: "/?open=invites" } });
  });

  it("shows every push, even with a window in view", async () => {
    const sw = load([
      { url: "https://spaces.test/", visibilityState: "hidden", focused: false },
      { url: "https://spaces.test/", visibilityState: "visible", focused: true },
    ]);
    await sw.run("push", push({ kind: "invite" }));
    expect(sw.shown).toHaveLength(1);
  });

  it("ignores payloads it does not know", async () => {
    const sw = load([]);
    await sw.run("push", push({ kind: "other" }));
    await sw.run("push", push({ kind: "chat", space: "https://evil.test/" }));
    await sw.run("push", { data: { json: () => { throw new Error("bad"); } } });
    await sw.run("push", { data: null });
    expect(sw.shown).toHaveLength(0);
  });

  it("focuses and navigates an open window on click, else opens one", async () => {
    const focus = vi.fn(async () => {});
    const navigate = vi.fn(async () => {});
    const withWindow = load([{ url: "https://spaces.test/", visibilityState: "hidden", focused: false, focus, navigate }]);
    await withWindow.run("notificationclick", { notification: { close: () => {}, data: { url: "/?open=invites" } } });
    expect(focus).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith("/?open=invites");
    expect(withWindow.openWindow).not.toHaveBeenCalled();

    const none = load([]);
    await none.run("notificationclick", { notification: { close: () => {}, data: { url: "/?open=invites" } } });
    expect(none.openWindow).toHaveBeenCalledWith("/?open=invites");
  });
});
