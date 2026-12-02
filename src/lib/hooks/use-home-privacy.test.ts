import { describe, expect, it } from "vitest";
import { homePrivacyFrom, memberListPrivacy } from "./use-home-privacy";

const ME = "did:plc:me";
const member = (did: string, read: boolean, flagsKnown = true) => ({ did, read, flagsKnown });

describe("memberListPrivacy", () => {
  it("is private with no one else, or no one else who reads", () => {
    expect(memberListPrivacy([member(ME, true)], ME)).toEqual({ label: "Private", kind: "private" });
    expect(memberListPrivacy([member(ME, true), member("did:plc:a", false)], ME).label).toBe("Private");
  });

  it("counts the people who read", () => {
    expect(memberListPrivacy([member("did:plc:a", true)], ME).label).toBe("Shared with 1 person");
    expect(memberListPrivacy([member("did:plc:a", true), member("did:plc:b", true)], ME).label).toBe(
      "Shared with 2 people",
    );
  });

  it("does not call it private while a member's flags are unknown", () => {
    expect(memberListPrivacy([member("did:plc:a", false, false)], ME)).toEqual({
      label: "Readers unknown",
      kind: "shared",
    });
    expect(memberListPrivacy([member("did:plc:a", true), member("did:plc:b", false, false)], ME).label).toBe(
      "Readers unknown",
    );
  });
});

describe("homePrivacyFrom", () => {
  it("names a known policy without waiting for members", () => {
    expect(homePrivacyFrom({ policy: "public", members: null }, ME)?.label).toBe("Public");
    expect(homePrivacyFrom({ policy: "public", members: "failed" }, ME)?.label).toBe("Public");
    expect(homePrivacyFrom({ policy: "only-me", members: "failed" }, ME)?.label).toBe("Private");
    expect(homePrivacyFrom({ policy: "managing-app", members: "failed" }, ME)?.label).toBe("Readers set by an app");
  });

  it("waits for a policy or member list that is still loading", () => {
    expect(homePrivacyFrom({ policy: null, members: null }, ME)).toBeNull();
    expect(homePrivacyFrom({ policy: "member-list", members: null }, ME)).toBeNull();
  });

  it("is unknown, never private, when a lookup fails or the policy is unfamiliar", () => {
    const unknown = { label: "Readers unknown", kind: "shared" };
    expect(homePrivacyFrom({ policy: "failed", members: null }, ME)).toEqual(unknown);
    expect(homePrivacyFrom({ policy: "member-list", members: "failed" }, ME)).toEqual(unknown);
    expect(homePrivacyFrom({ policy: "unknown", members: [] }, ME)).toEqual(unknown);
  });

  it("counts readers on a member list", () => {
    expect(homePrivacyFrom({ policy: "member-list", members: [member("did:plc:a", true)] }, ME)?.label).toBe(
      "Shared with 1 person",
    );
  });
});
