import { describe, expect, it } from "vitest";
import { liveLabel } from "./live-status";

describe("the live status wording", () => {
  it("names each state of the stream", () => {
    expect(liveLabel("open", true)).toBe("live");
    expect(liveLabel("connecting", true)).toBe("connecting");
    expect(liveLabel("reconnecting", true)).toBe("reconnecting");
    expect(liveLabel("off", true)).toBe("not connected");
    expect(liveLabel("denied", true)).toBe("live updates off");
  });

  it("says live updates are off for a sign-in that has no stream, whatever the last stream left behind", () => {
    for (const state of ["off", "connecting", "open", "reconnecting", "denied"] as const) {
      expect(liveLabel(state, false)).toBe("live updates off");
    }
  });
});
