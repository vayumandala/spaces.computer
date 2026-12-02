import { describe, expect, it } from "vitest";
import { PREFERENCES_UNREADABLE } from "@/lib/spaces/chat";
import { Refusal, XrpcError } from "@/lib/spaces/errors";
import { adoptLater } from "./use-adopt-chats";

describe("adoptLater", () => {
  it("tries again when the host gave no answer, failed or asked to slow down", () => {
    expect(adoptLater(new TypeError("Failed to fetch"))).toBe(true);
    expect(adoptLater(new DOMException("Timed out", "TimeoutError"))).toBe(true);
    expect(adoptLater(new XrpcError(502, "UpstreamFailure"))).toBe(true);
    expect(adoptLater(new XrpcError(429, "RateLimitExceeded"))).toBe(true);
    expect(adoptLater(new XrpcError(503, PREFERENCES_UNREADABLE))).toBe(true);
  });

  it("skips a chat the host refused", () => {
    expect(adoptLater(new XrpcError(403, "NotSpaceMember"))).toBe(false);
    expect(adoptLater(new XrpcError(404, "SpaceNotFound"))).toBe(false);
    expect(adoptLater(new Refusal("This chat has no other members."))).toBe(false);
  });
});
