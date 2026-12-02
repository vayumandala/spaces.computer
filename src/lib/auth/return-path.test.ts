import { afterEach, describe, expect, it, vi } from "vitest";
import { currentReturnPath, sanitizeReturnPath } from "./return-path";

function at(href: string) {
  const url = new URL(href, "https://spaces.computer");
  vi.stubGlobal("window", { location: { pathname: url.pathname, search: url.search, hash: url.hash } });
}

describe("currentReturnPath", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("comes back to a shared link with its query and hash", () => {
    at("/uri/at:space/did:plc:abc/computer.spaces.chat/k");
    expect(currentReturnPath()).toBe("/uri/at:space/did:plc:abc/computer.spaces.chat/k");
    // A link to a space carries its address after the #, and that comes back too.
    at("/#at:space/did:plc:abc/computer.spaces.chat/k");
    expect(currentReturnPath()).toBe("/#at:space/did:plc:abc/computer.spaces.chat/k");
    at("/?space=at:space/did:plc:abc/x.y/k&collection=x.y.z#record=b64:e30");
    expect(currentReturnPath()).toBe("/?space=at:space/did:plc:abc/x.y/k&collection=x.y.z#record=b64:e30");
  });

  it("never comes back to the callback page", () => {
    at("/auth/callback?code=1&state=2");
    expect(currentReturnPath()).toBe("/");
  });
});

describe("sanitizeReturnPath", () => {
  it("takes same-origin paths only", () => {
    expect(sanitizeReturnPath("/uri/at://x")).toBe("/uri/at://x");
    expect(sanitizeReturnPath("//evil.example/")).toBeNull();
    expect(sanitizeReturnPath("https://evil.example/")).toBeNull();
    expect(sanitizeReturnPath("/\\evil.example")).toBeNull();
  });
});
