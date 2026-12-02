import { describe, expect, it } from "vitest";
import { draftChanged } from "./compose-template";

const base = JSON.stringify({ $type: "x.y.z", text: "hello" }, null, 2);

describe("draftChanged", () => {
  it("is clean before the template loads and while untouched", () => {
    expect(draftChanged(null, null, null)).toBe(false);
    expect(draftChanged(base, base, null)).toBe(false);
  });

  it("is dirty after the JSON is edited", () => {
    expect(draftChanged(base, base.replace("hello", "bye"), null)).toBe(true);
  });

  it("compares what text mode would submit", () => {
    expect(draftChanged(base, base, { key: "text", value: "hello" })).toBe(false);
    expect(draftChanged(base, base, { key: "text", value: "hello there" })).toBe(true);
  });

  it("is dirty when text mode clears a prefilled field", () => {
    expect(draftChanged(base, base, { key: "text", value: "" })).toBe(true);
  });

  it("is dirty when the JSON no longer parses", () => {
    expect(draftChanged(base, "{", { key: "text", value: "hello" })).toBe(true);
  });
});
