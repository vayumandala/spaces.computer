import { describe, expect, it } from "vitest";
import { managingAppInfo } from "./managing-app";

describe("managingAppInfo", () => {
  it("shows a did:web host and path", () => {
    const r = managingAppInfo("did:web:app.example:svc:one#appname");
    expect(r.did).toBe("did:web:app.example:svc:one");
    expect(r.label).toBe("app.example/svc/one");
    expect(r.url).toBe("https://app.example/svc/one");
  });

  it("does not throw on a malformed percent escape", () => {
    const r = managingAppInfo("did:web:ex%ample#svc");
    expect(r.label).toBe("ex%ample");
  });

  it("leaves other methods as the DID itself", () => {
    const r = managingAppInfo("did:plc:abc#svc");
    expect(r.label).toBe("did:plc:abc");
    expect(r.url).toBeNull();
  });
});
