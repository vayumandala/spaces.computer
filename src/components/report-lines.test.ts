import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));

import type { ReportOutcome } from "@/lib/moderation";
import { optionLines, resultLines } from "./report-lines";

const input = { reason: "spam", note: "", subject: { did: "did:plc:them" }, space: "at:space/did:plc:me/computer.spaces.chat/k" } as const;
const sent = (spacesComputer: ReportOutcome["spacesComputer"], more: Partial<ReportOutcome> = {}): ReportOutcome => ({
  input: { ...input, subject: { ...input.subject } },
  spacesComputer,
  ...more,
});

describe("resultLines", () => {
  it("says the report went to spaces.computer", () => {
    expect(resultLines(sent({ ok: true, space: "at://x", told: true }))).toEqual({
      text: "Reported to spaces.computer.",
      failures: [],
    });
  });

  it("says when the moderation account could not be told, and how to tell it again", () => {
    const out = resultLines(sent({ ok: true, space: "at://x", told: false, detail: "Invite failed (HTTP 502)." }));
    expect(out.text).toBe("Reported to spaces.computer.");
    expect(out.failures).toEqual([
      {
        text: "Couldn't notify the moderation account. Open your chat with moderation.spaces.computer to resend the invite.",
        detail: "Invite failed (HTTP 502).",
      },
    ]);
  });

  it("says once, with what went wrong, when the report did not go through", () => {
    expect(resultLines(sent({ ok: false, detail: "The host did not answer." }))).toEqual({
      text: null,
      failures: [{ text: "Couldn't send the report.", detail: "The host did not answer." }],
    });
  });

  it("names no host as a place the report went", () => {
    for (const o of [
      sent({ ok: true, space: "at://x", told: true }),
      sent({ ok: true, space: "at://x", told: false }),
      sent({ ok: false, detail: "x" }),
    ]) {
      const { text, failures } = resultLines(o);
      expect([text ?? "", ...failures.map((f) => f.text)].join(" ")).not.toMatch(/host/i);
    }
  });
});

describe("optionLines", () => {
  it("says what the access and the copies came to", () => {
    const o = sent({ ok: true, space: "at://x", told: true }, { access: { ok: true, told: true }, files: { sent: 1, of: 1 } });
    expect(optionLines(o, true, "folder").map((l) => l.text)).toEqual([
      "moderation.spaces.computer can now read this folder.",
      "File copied.",
    ]);
  });
});
