import { describe, expect, it } from "vitest";
import { audienceLabel, normalizeSpaceConfig } from "./config";

describe("normalizeSpaceConfig", () => {
  it("reads a memberspace's two sides", () => {
    const r = normalizeSpaceConfig({
      uri: "at://x",
      policy: { $type: "com.atproto.memberspace.policy", publicRead: true, publicWrite: false },
    });
    expect(r.kind).toBe("member");
    expect(r.policy).toBe("public");
    expect(r.writePolicy).toBe("member-list");
    expect(r.allowedApps).toBeUndefined();
  });

  it("treats missing memberspace flags as false, and keeps an allow list", () => {
    const r = normalizeSpaceConfig({
      uri: "at://x",
      policy: { $type: "com.atproto.memberspace.policy", allowedApps: ["https://a.example/c", 7] },
    });
    expect(r.policy).toBe("member-list");
    expect(r.writePolicy).toBe("member-list");
    expect(r.allowedApps).toEqual(["https://a.example/c"]);
  });

  it("reads a managedspace: the app decides both sides", () => {
    const r = normalizeSpaceConfig({
      uri: "at://x",
      policy: { $type: "com.atproto.managedspace.policy", managingApp: "did:web:app.example#svc" },
    });
    expect(r.kind).toBe("managed");
    expect(r.policy).toBe("managing-app");
    expect(r.writePolicy).toBe("managing-app");
    expect(r.managingApp).toBe("did:web:app.example#svc");
  });

  it("reads a personalspace as its owner's alone", () => {
    const r = normalizeSpaceConfig({ uri: "at://x", policy: { $type: "com.atproto.personalspace.policy" } });
    expect(r.kind).toBe("personal");
    expect(r.policy).toBe("only-me");
  });

  it("marks what it does not know as unknown, and keeps the policy as received", () => {
    const policy = { $type: "org.example.policy", odd: 1 };
    const r = normalizeSpaceConfig({ uri: "at://x", policy });
    expect(r.kind).toBe("unknown");
    expect(r.policy).toBe("unknown");
    expect(r.writePolicy).toBe("unknown");
    expect(r.raw).toBe(policy);
    expect(normalizeSpaceConfig(null).kind).toBe("unknown");
    expect(normalizeSpaceConfig({ readPolicy: {} }).raw).toBeNull();
  });
});

describe("audienceLabel", () => {
  it("counts people only under a member list", () => {
    expect(audienceLabel(1, "member-list")).toBe("Only you");
    expect(audienceLabel(3, "member-list")).toBe("3 people");
  });

  it("never shows a public or unknown space as only you", () => {
    expect(audienceLabel(1, "public")).toBe("you · anyone can read");
    expect(audienceLabel(2, "public")).toBe("2 people · anyone can read");
    expect(audienceLabel(1, "unknown")).toBe("1 listed");
    expect(audienceLabel(2, "managing-app")).toBe("2 listed");
  });
});
