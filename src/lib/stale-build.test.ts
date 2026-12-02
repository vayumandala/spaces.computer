import { describe, expect, it } from "vitest";
import { isMissingScript, STALE_RELOAD_KEY, staleGuardScript, staleReloadDue } from "./stale-build";

describe("a script that failed to load", () => {
  it("is recognized in the bundler's wording and each browser's", () => {
    const chunk = new Error("Failed to load chunk /_next/static/chunks/3h-la2ni_6cli.js from module 64893");
    chunk.name = "ChunkLoadError";
    expect(isMissingScript(chunk)).toBe(true);
    for (const message of [
      "Failed to load chunk /_next/static/chunks/abc.js from module 1",
      "Loading chunk 482 failed.",
      "Loading CSS chunk app/layout failed.",
      "Failed to fetch dynamically imported module: https://example.com/_next/static/chunks/abc.js",
      "error loading dynamically imported module: https://example.com/_next/static/chunks/abc.js",
      "Importing a module script failed.",
    ]) {
      expect(isMissingScript(new Error(message)), message).toBe(true);
    }
  });

  it("is not confused with other failures", () => {
    expect(isMissingScript(new Error("Cannot read properties of undefined (reading 'rkey')"))).toBe(false);
    expect(isMissingScript(new TypeError("Failed to fetch"))).toBe(false);
    expect(isMissingScript("Failed to load chunk")).toBe(false);
    expect(isMissingScript(null)).toBe(false);
  });
});

describe("the automatic reload", () => {
  const now = 1_800_000_000_000;

  it("happens when the tab has not reloaded itself before", () => {
    expect(staleReloadDue(null, now)).toBe(true);
    expect(staleReloadDue("", now)).toBe(true);
    expect(staleReloadDue("not a time", now)).toBe(true);
  });

  it("does not repeat within a minute, so a page that keeps failing stops reloading", () => {
    expect(staleReloadDue(String(now - 1), now)).toBe(false);
    expect(staleReloadDue(String(now - 59_999), now)).toBe(false);
    expect(staleReloadDue(String(now - 60_000), now)).toBe(true);
  });

  it("is not held back by a time in the future", () => {
    expect(staleReloadDue(String(now + 5_000), now)).toBe(true);
  });
});

describe("the guard that runs before the page's scripts", () => {
  /** Runs the guard as the page would, and returns a way to fail a script and what happened. */
  const install = (opts: { started?: boolean; stored?: string | null; storageFails?: boolean; now?: number } = {}) => {
    const now = opts.now ?? 1_800_000_000_000;
    const store = new Map<string, string>();
    if (opts.stored != null) store.set(STALE_RELOAD_KEY, opts.stored);
    let reloads = 0;
    let handler: ((e: { target: unknown }) => void) | null = null;
    let capture: unknown;
    const dataset: Record<string, string> = opts.started ? { started: "1" } : {};
    new Function("addEventListener", "document", "sessionStorage", "location", "Date", staleGuardScript)(
      (type: string, fn: (e: { target: unknown }) => void, useCapture: unknown) => {
        if (type === "error") {
          handler = fn;
          capture = useCapture;
        }
      },
      { documentElement: { dataset } },
      {
        getItem: (k: string) => {
          if (opts.storageFails) throw new Error("no storage");
          return store.get(k) ?? null;
        },
        setItem: (k: string, v: string) => void store.set(k, v),
      },
      { reload: () => void reloads++ },
      { now: () => now },
    );
    const fail = (target: unknown) => handler!({ target });
    const script = (src: string | null) => ({ tagName: "SCRIPT", getAttribute: () => src });
    return { fail, script, dataset, capture: () => capture, reloads: () => reloads, stored: () => store.get(STALE_RELOAD_KEY) ?? null, now };
  };

  it("listens in the capture phase, since a script's load failure does not bubble", () => {
    expect(install().capture()).toBe(true);
  });

  it("reloads once when one of the page's scripts fails before the desktop has started", () => {
    const page = install();
    page.fail(page.script("/_next/static/chunks/1868kqzyobzss.js"));
    expect(page.reloads()).toBe(1);
    expect(page.stored()).toBe(String(page.now));
    // The fresh page fails the same way within the minute: it is left alone.
    const again = install({ stored: page.stored() });
    again.fail(again.script("https://example.com/_next/static/chunks/1868kqzyobzss.js"));
    expect(again.reloads()).toBe(0);
  });

  it("agrees with staleReloadDue about when a reload is allowed", () => {
    const now = 1_800_000_000_000;
    for (const stored of [null, "", "not a time", String(now - 1), String(now - 59_999), String(now - 60_000), String(now + 5_000)]) {
      const page = install({ stored, now });
      page.fail(page.script("/_next/static/chunks/a.js"));
      expect(page.reloads() === 1, `stored ${JSON.stringify(stored)}`).toBe(staleReloadDue(stored, now));
    }
  });

  it("leaves a failure to the app once the desktop has started", () => {
    const page = install({ started: true });
    page.fail(page.script("/_next/static/chunks/a.js"));
    expect(page.reloads()).toBe(0);
    expect(page.stored()).toBeNull();
  });

  it("ignores everything that is not one of the page's own scripts", () => {
    const page = install();
    page.fail(page.script("https://elsewhere.example/widget.js"));
    page.fail(page.script(null));
    page.fail({ tagName: "IMG", getAttribute: () => "/_next/static/media/a.png" });
    page.fail(null);
    expect(page.reloads()).toBe(0);
  });

  it("does not reload when it cannot record that it did", () => {
    const page = install({ storageFails: true });
    page.fail(page.script("/_next/static/chunks/a.js"));
    expect(page.reloads()).toBe(0);
  });
});
