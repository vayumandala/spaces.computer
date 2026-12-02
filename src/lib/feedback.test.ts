import { beforeEach, describe, expect, it, vi } from "vitest";
import { APP_VERSION } from "./version";

const startChat = vi.fn<(did: string, peer: string, opts?: { invite?: boolean }) => Promise<string>>();
const sendMessage = vi.fn<(did: string, space: string, text: string, opts?: unknown) => Promise<string>>();
const uploadAttachment = vi.fn<(did: string, file: File) => Promise<unknown>>();

const sendInvite = vi.fn<(did: string, to: string, space: string) => Promise<void>>();

vi.mock("@/lib/spaces/live", () => ({
  sendInvite: (did: string, to: string, space: string) => sendInvite(did, to, space),
}));
vi.mock("@/lib/spaces/chat", () => ({
  MAX_ATTACHMENTS: 10,
  startChat: (did: string, peer: string, opts?: { invite?: boolean }) => startChat(did, peer, opts),
  sendMessage: (did: string, space: string, text: string, opts?: unknown) =>
    sendMessage(did, space, text, opts),
  uploadAttachment: (did: string, file: File) => uploadAttachment(did, file),
}));

const { FEEDBACK_DID } = await import("@/lib/site");
const {
  FEEDBACK_HANDLE,
  browserLabel,
  collectDetails,
  composeFeedback,
  sendFeedback,
} = await import("./feedback");

const ME = "did:plc:me";
const INBOX = FEEDBACK_DID;
const CHAT = "at:space/did:plc:me/computer.spaces.chat/3lk2vqm4c7s2n";

const details = (over: Partial<Parameters<typeof collectDetails>[0]> = {}) =>
  collectDetails({
    session: { did: ME, handle: "me.example" },
    liveState: "open",
    liveDetail: null,
    windowKinds: ["chat", "calendar", "notes"],
    theme: "dark",
    ...over,
  });

describe("composeFeedback", () => {
  it("puts what happened first, then what was expected, then the details", () => {
    expect(
      composeFeedback({
        happened: "The window closed.",
        expected: "It should have stayed open.",
        details: "spaces.computer 0.1.0\nlive: open",
      }),
    ).toBe(
      "What happened:\nThe window closed.\n\nWhat I expected:\nIt should have stayed open.\n\nspaces.computer 0.1.0\nlive: open",
    );
  });

  it("leaves out an empty expectation and absent details", () => {
    expect(composeFeedback({ happened: "The window closed.", expected: "", details: null })).toBe(
      "What happened:\nThe window closed.",
    );
    expect(composeFeedback({ happened: "The window closed.", expected: "  \n", details: "  " })).toBe(
      "What happened:\nThe window closed.",
    );
  });

  it("trims what was typed", () => {
    expect(
      composeFeedback({ happened: "  It broke.\n\n", expected: "\n It should not. ", details: null }),
    ).toBe("What happened:\nIt broke.\n\nWhat I expected:\nIt should not.");
  });
});

describe("collectDetails", () => {
  it("starts with the version and names the theme", () => {
    const lines = details().split("\n");
    expect(lines[0]).toBe(`spaces.computer ${APP_VERSION}`);
    expect(lines.some((l) => /^viewport .*, dark$/.test(l))).toBe(true);
    expect(details({ theme: "system" })).toMatch(/^viewport .*, system$/m);
    expect(details({ theme: "light" })).toMatch(/^viewport .*, light$/m);
  });

  it("lists the open windows by kind, each once, sorted, without itself", () => {
    expect(details()).toMatch(/^windows: calendar, chat, notes$/m);
    expect(details({ windowKinds: ["chat", "feedback", "chat", "notes"] })).toMatch(
      /^windows: chat, notes$/m,
    );
    expect(details({ windowKinds: ["feedback"] })).toMatch(/^windows: none$/m);
  });

  it("says where the live stream stands, with the reason when there is one", () => {
    expect(details()).toMatch(/^live: open$/m);
    expect(details({ liveState: "reconnecting", liveDetail: "the syncer went away" })).toMatch(
      /^live: reconnecting \(the syncer went away\)$/m,
    );
  });

  it("never carries the sender's identity", () => {
    const text = details({ session: { did: ME, handle: "me.example" } });
    expect(text).not.toContain(ME);
    expect(text).not.toContain("me.example");
    expect(text).not.toContain("did:");
    expect(details({ session: null })).toBe(details());
  });

  it("is one fact per line, no blank lines", () => {
    for (const line of details().split("\n")) expect(line.trim()).not.toBe("");
  });
});

describe("browserLabel", () => {
  it("shortens the user agents it knows", () => {
    expect(
      browserLabel(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome 129 on macOS");
    expect(
      browserLabel(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
      ),
    ).toBe("Safari 17 on macOS");
    expect(
      browserLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0"),
    ).toBe("Firefox 130 on Windows");
    expect(
      browserLabel(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 Edg/128.0.0.0",
      ),
    ).toBe("Edge 128 on Windows");
    expect(
      browserLabel(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/129.0.0.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Chrome 129 on iOS");
    expect(
      browserLabel(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe("Chrome 129 on Android");
  });

  it("hands back the raw string when unsure, and names an empty one", () => {
    expect(browserLabel("Node.js/22")).toBe("Node.js/22");
    expect(browserLabel("")).toBe("unknown browser");
  });
});

describe("sendFeedback", () => {
  beforeEach(() => {
    startChat.mockReset();
    startChat.mockResolvedValue(CHAT);
    sendMessage.mockReset();
    sendMessage.mockResolvedValue("3lk2vqm4c7s2o");
    sendInvite.mockReset();
    sendInvite.mockResolvedValue(undefined);
    uploadAttachment.mockReset();
    uploadAttachment.mockImplementation(async (_did, file) => ({
      file: { $type: "blob", ref: { $link: `cid-${file.name}` }, mimeType: file.type, size: file.size },
      name: file.name,
    }));
  });

  it("starts the chat, uploads each file, sends the composed text, reports each step", async () => {
    const steps: string[] = [];
    const files = [
      new File(["a"], "one.png", { type: "image/png" }),
      new File(["b"], "two.png", { type: "image/png" }),
    ];
    const out = await sendFeedback(
      ME,
      { happened: "It broke.", expected: "It should not.", details: "spaces.computer 0.1.0", files },
      (s) => steps.push(s),
    );
    expect(out).toEqual({ space: CHAT, peer: INBOX });
    // startChat skips its invite. sendFeedback sends one itself, below.
    expect(startChat).toHaveBeenCalledWith(ME, INBOX, { invite: false });
    expect(steps).toEqual([
      "starting the chat",
      "uploading 1 of 2",
      "uploading 2 of 2",
      "sending",
      "notifying the inbox",
    ]);
    // Every send notifies the inbox, since a reused chat sends no invite of
    // its own. The syncer dedupes repeats.
    expect(sendInvite).toHaveBeenCalledWith(ME, INBOX, CHAT);
    expect(sendInvite).toHaveBeenCalledTimes(1);
    expect(uploadAttachment).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [did, space, text, opts] = sendMessage.mock.calls[0];
    expect(did).toBe(ME);
    expect(space).toBe(CHAT);
    expect(text).toBe("What happened:\nIt broke.\n\nWhat I expected:\nIt should not.\n\nspaces.computer 0.1.0");
    expect((opts as { attachments: { name: string }[] }).attachments.map((a) => a.name)).toEqual([
      "one.png",
      "two.png",
    ]);
  });

  it("sends with no attachments when there are no files", async () => {
    const steps: string[] = [];
    await sendFeedback(ME, { happened: "It broke.", expected: "", details: null, files: [] }, (s) =>
      steps.push(s),
    );
    expect(steps).toEqual(["starting the chat", "sending", "notifying the inbox"]);
    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(sendMessage.mock.calls[0][3]).toEqual({ attachments: [] });
  });

  it("lets a failed upload through with its own message, and sends nothing", async () => {
    uploadAttachment.mockRejectedValueOnce(new Error("big.png is over 10 MB."));
    await expect(
      sendFeedback(ME, {
        happened: "It broke.",
        expected: "",
        details: null,
        files: [new File(["x"], "big.png", { type: "image/png" })],
      }),
    ).rejects.toThrow("big.png is over 10 MB.");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("still returns the chat when the inbox could not be told", async () => {
    sendInvite.mockRejectedValueOnce(new Error("Invite failed (HTTP 502)."));
    const out = await sendFeedback(ME, { happened: "It broke.", expected: "", details: null, files: [] });
    expect(out).toEqual({ space: CHAT, peer: INBOX });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
