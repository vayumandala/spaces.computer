import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing__, callbackFailureMessage, isUnresolvedIdentity, sessionErrorOutcome } from "./oauth-client";

const { loginHandleResolver } = __testing__;

describe("callbackFailureMessage", () => {
  it("recognizes a provider's cancellation code independently of its description", () => {
    const params = new URLSearchParams({ error: "access_denied" });
    const error = Object.assign(new Error("The user rejected the request"), { params });
    expect(callbackFailureMessage(error)).toBe("Sign-in was cancelled.");
  });

  it("keeps an unknown callback session distinct from a provider denial", () => {
    const params = new URLSearchParams({ error: "access_denied" });
    const error = Object.assign(new Error("Unknown authorization session"), { params });
    expect(callbackFailureMessage(error)).toBe("Sign-in expired. Try again.");
  });
});

/** A fetch that hangs until its signal aborts, then rejects. */
function pendingFetch() {
  return vi.fn((_url: string, init?: RequestInit) => {
    return new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
}

describe("loginHandleResolver", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("propagates a caller abort while the first lookup is pending", async () => {
    const fetchMock = pendingFetch();
    vi.stubGlobal("fetch", fetchMock);
    const ctl = new AbortController();

    const pending = loginHandleResolver.resolve("abort.example.test", {
      signal: ctl.signal,
    });
    // Let the resolver send its first request, then abort the login.
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    ctl.abort(new DOMException("login abandoned", "AbortError"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    // No fallback resolver was tried after the abort.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats an ordinary lookup failure as unresolved, not as an abort", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 400 })),
    );
    await expect(
      loginHandleResolver.resolve("missing.example.test", {
        signal: new AbortController().signal,
      }),
    ).resolves.toBeNull();
  });
});

describe("isUnresolvedIdentity", () => {
  it("matches the message the installed oauth-client throws", () => {
    const src = readFileSync("node_modules/@atproto/oauth-resolver/dist/oauth-resolver.js", "utf8");
    expect(src).toContain("Failed to resolve identity");
    expect(isUnresolvedIdentity("Failed to resolve identity: x.test")).toBe(true);
    expect(isUnresolvedIdentity("Sign-in was cancelled")).toBe(false);
  });
});

describe("sessionErrorOutcome", () => {
  it("knows the library's errors by class, since they keep the name Error", async () => {
    // The browser package re-exports these same classes.
    const lib = await import("@atproto/oauth-client");
    const invalidGrant = new lib.TokenRefreshError("did:plc:me", "refresh failed", {
      cause: Object.assign(new Error("invalid_grant"), { status: 400, error: "invalid_grant" }),
    });
    expect(invalidGrant.name).toBe("Error");
    expect(sessionErrorOutcome(invalidGrant, lib)).toBe("revoked");
    expect(sessionErrorOutcome(new lib.AuthMethodUnsatisfiableError("key changed"), lib)).toBe("dropped");
    // A refresh that failed for another reason isn't a revocation.
    expect(sessionErrorOutcome(new lib.TokenRefreshError("did:plc:me", "No refresh token available"), lib)).toBe(
      "failed",
    );
    expect(sessionErrorOutcome(new TypeError("Failed to fetch"), lib)).toBe("failed");
    expect(sessionErrorOutcome(new lib.TokenRefreshError("did:plc:me", "The session was deleted by another process"), lib)).toBe(
      "revoked",
    );
  });
});
