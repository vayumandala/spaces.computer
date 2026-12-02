import { describe, expect, it } from "vitest";
import { nextInCycle } from "./focus-cycle";

describe("nextInCycle", () => {
  it("moves forward and wraps at the end", () => {
    expect(nextInCycle(3, 0, false)).toBe(1);
    expect(nextInCycle(3, 2, false)).toBe(0);
  });

  it("moves back and wraps at the start", () => {
    expect(nextInCycle(3, 2, true)).toBe(1);
    expect(nextInCycle(3, 0, true)).toBe(2);
  });

  it("enters from outside at the matching end", () => {
    expect(nextInCycle(3, -1, false)).toBe(0);
    expect(nextInCycle(3, -1, true)).toBe(2);
  });

  it("has nowhere to go with no items", () => {
    expect(nextInCycle(0, -1, false)).toBe(-1);
  });
});
