import { describe, expect, it } from "vitest";
import { afterSaved } from "./quick-line";

describe("afterSaved", () => {
  it("clears the line when nothing was typed since the submit", () => {
    expect(afterSaved("buy milk", 3, 3)).toBe("");
  });

  it("keeps an entry typed while the save was pending", () => {
    expect(afterSaved("call mom", 5, 3)).toBe("call mom");
  });

  it("keeps the same text typed again while the save was pending", () => {
    expect(afterSaved("buy milk", 11, 3)).toBe("buy milk");
  });
});
