import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getSessionFetch = vi.fn<() => Promise<((path: string, init?: RequestInit) => Promise<Response>) | null>>();
const resolveIdentity = vi.fn<(actor: string) => Promise<{ pds: string | null } | null>>();
const startChat = vi.fn<(did: string, peer: string, opts?: { invite?: boolean }) => Promise<string>>();
const sendMessage = vi.fn<(did: string, space: string, text: string, opts?: unknown) => Promise<string>>();

vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: () => getSessionFetch() }));
vi.mock("@/lib/identity/resolve", () => ({
  resolveIdentity: (a: string) => resolveIdentity(a),
}));
const sendInvite = vi.fn<(did: string, to: string, space: string) => Promise<void>>(async () => {});
vi.mock("@/lib/spaces/live", () => ({
  sendInvite: (did: string, to: string, space: string) => sendInvite(did, to, space),
}));
vi.mock("@/lib/spaces/chat", () => ({
  MAX_ATTACHMENTS: 10,
  MAX_ATTACHMENT_BYTES: 10 * 1024 * 1024,
  startChat: (did: string, peer: string, opts?: { invite?: boolean }) => startChat(did, peer, opts),
  sendMessage: (did: string, space: string, text: string, opts?: unknown) =>
    sendMessage(did, space, text, opts),
}));
const putMember = vi.fn<(f: unknown, input: unknown) => Promise<void>>();
const listMembers = vi.fn<
  (
    f: unknown,
    params: unknown,
  ) => Promise<{ members: { did: string; read: boolean; write: boolean; flagsKnown: boolean }[]; cursor?: string }>
>(async () => ({ members: [] }));
const getBlob = vi.fn<(f: unknown, host: string | null, params: unknown, init?: { signal?: AbortSignal }) => Promise<Response>>();
const uploadBlob = vi.fn<(f: unknown, bytes: ArrayBuffer, mime: string, init?: { signal?: AbortSignal }) => Promise<unknown>>();
vi.mock("@/lib/spaces/client", () => ({
  putMember: (f: unknown, input: unknown) => putMember(f, input),
  listMembers: (f: unknown, params: unknown) => listMembers(f, params),
  getBlob: (f: unknown, host: string | null, params: unknown, init?: { signal?: AbortSignal }) =>
    getBlob(f, host, params, init),
  uploadBlob: (f: unknown, bytes: ArrayBuffer, mime: string, init?: { signal?: AbortSignal }) =>
    uploadBlob(f, bytes, mime, init),
}));
const credentialFetch = vi.fn();
const getSpaceCredential = vi.fn(async () => ({ fetch: credentialFetch }));
vi.mock("@/lib/spaces/credential", () => ({
  getSpaceCredential: () => getSpaceCredential(),
}));

const { MODERATION_DID } = await import("@/lib/site");
const {
  MODERATION_HANDLE,
  REPORT_REASONS,
  composeReport,
  copiesAllowed,
  copyFilesForReport,
  fitQuote,
  fitText,
  ATTACHMENT_LINE_MAX,
  boundedCids,
  boundedName,
  MESSAGE_CAP,
  QUOTE_MIN,
  REPORT_CAP,
  roomForQuote,
  fitGraphemes,
  hostContact,
  operatorMailto,
  report,
  reportToSpacesComputer,
  validMailbox,
} = await import("./moderation");
type ReportInput = import("./moderation").ReportInput;

const ME = "did:plc:me";
const THEM = "did:plc:them";
const CHAT = "at:space/did:plc:me/computer.spaces.chat/3lk2vqm4c7s2n";
const MESSAGE = `${CHAT}/${THEM}/computer.spaces.message/3lk2vqm4c7s2o`;
const INBOX = MODERATION_DID;
const REPORT_CHAT = "at:space/did:plc:me/computer.spaces.chat/3lk2vqm4c7s2p";

const withMessage: ReportInput = {
  reason: "harassment",
  note: "They keep sending this.",
  subject: { did: THEM, handle: "them.example" },
  message: { uri: MESSAGE, text: "the actual words, which must not be sent", blobCids: ["bafyone", "bafytwo"] },
  space: CHAT,
};

const wholeChat: ReportInput = {
  reason: "spam",
  note: "",
  subject: { did: THEM },
  space: CHAT,
};

describe("composeReport", () => {
  it("names the kind, the account, the chat, the message and its files, then the note", () => {
    expect(composeReport(withMessage)).toBe(
      [
        "Report: harassment",
        `Account: @them.example (${THEM})`,
        `Chat: ${CHAT}`,
        `Message: ${MESSAGE}`,
        "Attachments: bafyone, bafytwo",
        "Note: They keep sending this.",
      ].join("\n"),
    );
  });

  it("names the folder, the file and its blob for a file in a shared folder", () => {
    const folder = "at:space/did:plc:owner/computer.spaces.folder/3mabcdefghik2";
    const file = "at:space/did:plc:owner/computer.spaces.folder/3mabcdefghik2/did:plc:them/computer.spaces.file/3mfile";
    expect(
      composeReport({
        reason: "illegal",
        note: "",
        subject: { did: THEM },
        message: { uri: file, blobCids: ["bafyfile"] },
        space: folder,
        access: "reader",
      }),
    ).toBe(
      [
        "Report: illegal content",
        `Account: ${THEM}`,
        `Folder: ${folder}`,
        `File: ${file}`,
        "Blob: bafyfile",
        `Access: ${MODERATION_HANDLE} can read this folder`,
      ].join("\n"),
    );
  });

  it("never carries the message text unless it was chosen", () => {
    expect(composeReport(withMessage)).not.toContain("actual words");
    const quoted = composeReport({ ...withMessage, quoted: "the actual words" });
    expect(quoted.endsWith("Note: They keep sending this.\nQuoted:\nthe actual words")).toBe(true);
  });

  it("says when moderation was made a reader, before the note", () => {
    const lines = composeReport({ ...withMessage, access: "reader" }).split("\n");
    expect(lines.indexOf(`Access: ${MODERATION_HANDLE} can read this chat`)).toBe(
      lines.indexOf("Note: They keep sending this.") - 1,
    );
  });

  it("takes the quote as given, and a blank one as none", () => {
    const family = "👨‍👩‍👧‍👦".repeat(1500);
    // fitQuote sizes it, and composing doesn't cut it again by code units.
    expect(composeReport({ ...wholeChat, quoted: family }).endsWith(family)).toBe(true);
    expect(composeReport({ ...wholeChat, quoted: "  \n " })).not.toContain("Quoted");
  });

  it("leaves out what is not there: message, attachments, note", () => {
    expect(composeReport(wholeChat)).toBe(["Report: spam", `Account: ${THEM}`, `Chat: ${CHAT}`].join("\n"));
    const noFiles = composeReport({ ...withMessage, note: "  ", message: { uri: MESSAGE, blobCids: [] } });
    expect(noFiles).toContain(`Message: ${MESSAGE}`);
    expect(noFiles).not.toContain("Attachments");
    expect(noFiles).not.toContain("Note");
  });

  it("takes a handle with or without its @", () => {
    expect(composeReport({ ...wholeChat, subject: { did: THEM, handle: "@them.example" } })).toContain(
      `Account: @them.example (${THEM})`,
    );
  });
});

describe("fitQuote", () => {
  const rest = composeReport(wholeChat);
  it("keeps a short quote whole", () => {
    expect(fitQuote("  hello  ", rest, "start")).toBe("hello");
  });

  it("keeps the end of a whole chat and says what was cut, and the start of a message", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `[2026-10-14 10:${String(i % 60).padStart(2, "0")}] @a: message ${i}`);
    const text = lines.join("\n");
    // A chat of wide characters. The recent end survives composing.
    const wide = Array.from({ length: 120 }, (_, i) => `👨‍👩‍👧‍👦 message ${i}`).join("\n");
    const wideTail = fitQuote(wide, rest, "end");
    expect(wideTail.endsWith("message 119")).toBe(true);
    expect(composeReport({ ...wholeChat, quoted: wideTail }).endsWith("message 119")).toBe(true);
    const tail = fitQuote(text, rest, "end");
    expect(tail.startsWith("[cut: the earlier part]\n")).toBe(true);
    expect(tail.endsWith("message 199")).toBe(true);
    expect(tail).not.toContain("message 0\n");
    const head = fitQuote(text, rest, "start");
    expect(head.startsWith("[2026-10-14 10:00] @a: message 0")).toBe(true);
    expect(head.endsWith("\n[cut: the rest]")).toBe(true);
    // Together with the rest of the report, it stays under the cap.
    for (const q of [tail, head]) {
      expect(Array.from(composeReport({ ...wholeChat, quoted: q })).length).toBeLessThanOrEqual(REPORT_CAP.graphemes);
    }
  });
});

describe("fitText and boundedName", () => {
  it("keeps under both the grapheme and the byte cap, from either end", () => {
    const family = "👨‍👩‍👧‍👦"; // one grapheme, 25 bytes
    const text = family.repeat(100) + "end";
    const tail = fitText(text, { graphemes: 1000, bytes: 300 }, "end", "[cut]\n");
    expect(tail.endsWith("end")).toBe(true);
    expect(tail.startsWith("[cut]\n")).toBe(true);
    expect(new TextEncoder().encode(tail).byteLength).toBeLessThanOrEqual(300);
    // 11 graphemes of room: 6 for the marker, 5 kept.
    const head = fitText(text, { graphemes: 11, bytes: 100_000 }, "start", "\n[cut]");
    expect(head).toBe(`${family.repeat(5)}\n[cut]`);
    expect(fitText("short", { graphemes: 10, bytes: 10 }, "start", "x")).toBe("short");
  });

  it("keeps only attachment ids that look like CIDs, and no more than a message holds", () => {
    expect(boundedCids(["bafkreiabc123", " bafyoneabc ", "", "not a cid!", "x".repeat(300)])).toEqual([
      "bafkreiabc123",
      "bafyoneabc",
    ]);
    expect(boundedCids(Array.from({ length: 30 }, (_, i) => `bafy${String(i).padStart(6, "0")}`))).toHaveLength(10);
    // Ten max-length ids would fill the report, so the line stops at its limit.
    const wide = boundedCids(Array.from({ length: 10 }, (_, i) => `${String(i)}${"a".repeat(127)}`));
    expect(wide.length).toBeLessThan(10);
    expect(wide.join(", ").length).toBeLessThanOrEqual(ATTACHMENT_LINE_MAX);
    expect(boundedCids(["a".repeat(129)])).toEqual([]);
  });

  it("bounds a copied file name to what a name may be, and drops an empty one", () => {
    expect(boundedName(undefined)).toBeUndefined();
    expect(boundedName("   ")).toBeUndefined();
    expect(boundedName("photo.png")).toBe("photo.png");
    const long = boundedName("n".repeat(600))!;
    expect(long).toBe("n".repeat(128));
    const wide = boundedName("👨‍👩‍👧‍👦".repeat(60))!;
    expect(new TextEncoder().encode(wide).byteLength).toBeLessThanOrEqual(512);
    expect(Array.from(wide).length).toBeGreaterThan(0);
  });
});

describe("fitGraphemes", () => {
  it("counts graphemes, not code units, and ends a cut text with a marker", () => {
    const family = "👨‍👩‍👧‍👦";
    expect(fitGraphemes(family.repeat(3), 3)).toBe(family.repeat(3));
    // 11 graphemes into 9: 6 for the marker, 3 kept.
    expect(fitGraphemes(`${family.repeat(3)}abcdefgh`, 9)).toBe(`${family.repeat(3)}\n[cut]`);
    expect(fitGraphemes("short", 2000)).toBe("short");
  });
});

describe("reasons", () => {
  it("offers six, in this order", () => {
    expect(REPORT_REASONS.map((r) => r.key)).toEqual([
      "spam",
      "harassment",
      "sexual",
      "violence",
      "illegal",
      "other",
    ]);
    expect(REPORT_REASONS.map((r) => r.label)).toEqual([
      "spam",
      "harassment",
      "sexual content",
      "violence or threats",
      "illegal content",
      "something else",
    ]);
  });

  it("allows copies of files for every reason but sexual and illegal content", () => {
    expect(REPORT_REASONS.filter((r) => !copiesAllowed(r.key)).map((r) => r.key)).toEqual(["sexual", "illegal"]);
  });
});

describe("reportToSpacesComputer and report", () => {
  beforeEach(() => {
    startChat.mockReset();
    startChat.mockResolvedValue(REPORT_CHAT);
    sendMessage.mockReset();
    sendMessage.mockResolvedValue("3lk2vqm4c7s2q");
    getSessionFetch.mockReset();
  });

  it("sends the report text to the moderation account, with no attachments", async () => {
    const out = await reportToSpacesComputer(ME, withMessage);
    expect(out).toEqual({ space: REPORT_CHAT, peer: INBOX, told: true });
    // startChat skips its invite. The report sends one below.
    expect(startChat).toHaveBeenCalledWith(ME, INBOX, { invite: false });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [did, space, text, opts] = sendMessage.mock.calls[0];
    expect(did).toBe(ME);
    expect(space).toBe(REPORT_CHAT);
    expect(text).toBe(composeReport(withMessage));
    expect(opts).toBeUndefined();
    // The moderation account is invited every time. Repeats are harmless.
    expect(sendInvite).toHaveBeenCalledWith(ME, INBOX, REPORT_CHAT);
  });

  it("says the report was written but not announced when the invite could not be sent", async () => {
    sendInvite.mockRejectedValueOnce(new Error("no invite permission"));
    const out = await reportToSpacesComputer(ME, withMessage);
    expect(out).toEqual({ space: REPORT_CHAT, peer: INBOX, told: false, detail: "no invite permission" });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("gives the quote at least half of what the fixed lines leave, whatever the note", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    const out = await report(ME, { ...withMessage, note: "n".repeat(5000) }, undefined, {
      include: { text: "the actual words", files: [] },
    });
    expect(out.input.quoted).toBe("the actual words");
    expect(out.input.note.endsWith("\n[cut]")).toBe(true);
    const sent = sendMessage.mock.calls[0][2];
    expect(sent.endsWith("Quoted:\nthe actual words")).toBe(true);
    expect(Array.from(sent).length).toBeLessThanOrEqual(REPORT_CAP.graphemes);
    // A long note with a short quote keeps the whole note.
    const roomy = await report(ME, { ...withMessage, note: "n".repeat(1200) }, undefined, {
      include: { text: "a few words", files: [] },
    });
    expect(roomy.input.note).toBe("n".repeat(1200));
    expect(roomy.input.quoted).toBe("a few words");
    expect(Array.from(sendMessage.mock.calls[1][2]).length).toBeLessThanOrEqual(REPORT_CAP.graphemes);
    sendMessage.mockClear();
    // A long quote with a long note: both are kept, the quote gets more room.
    const again = await report(ME, { ...withMessage, note: "n".repeat(5000) }, undefined, {
      include: { text: "w".repeat(5000), files: [] },
    });
    expect(Array.from(again.input.note).length).toBeLessThanOrEqual(Array.from(again.input.quoted ?? "").length);
    expect(Array.from(again.input.quoted ?? "").length).toBeGreaterThan(500);
    expect(Array.from(sendMessage.mock.calls[0][2]).length).toBeLessThanOrEqual(REPORT_CAP.graphemes);
  });

  it("makes moderation a reader first when the owner asks, and says so in the report", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    putMember.mockReset();
    putMember.mockResolvedValue(undefined);
    const steps: string[] = [];
    const out = await report(ME, withMessage, (s) => steps.push(s), { grantAccess: true });
    expect(steps).toEqual(["giving moderation access to this chat", "reporting to spaces.computer"]);
    expect(putMember).toHaveBeenCalledWith(expect.anything(), { space: CHAT, did: INBOX, read: true, write: false });
    expect(out.access).toEqual({ ok: true, told: true });
    // The reported chat gets an invite too, or the new reader can't find it.
    expect(sendInvite).toHaveBeenCalledWith(ME, INBOX, CHAT);
    expect(sendInvite).toHaveBeenCalledWith(ME, INBOX, REPORT_CHAT);
    // The email link uses the text as sent, not as requested.
    expect(out.input.access).toBe("reader");
    const text = sendMessage.mock.calls[0][2];
    expect(text).toContain(`Access: ${MODERATION_HANDLE} can read this chat`);
    expect(text).not.toContain("actual words");
  });

  it("keeps a moderator who already writes in the chat as a writer, and skips the put for a reader", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    putMember.mockReset();
    putMember.mockResolvedValue(undefined);
    listMembers.mockResolvedValueOnce({ members: [{ did: INBOX, read: false, write: true, flagsKnown: true }] });
    await report(ME, withMessage, undefined, { grantAccess: true });
    expect(putMember).toHaveBeenCalledWith(expect.anything(), { space: CHAT, did: INBOX, read: true, write: true });
    putMember.mockClear();
    listMembers.mockResolvedValueOnce({ members: [{ did: INBOX, read: true, write: true, flagsKnown: true }] });
    const out = await report(ME, withMessage, undefined, { grantAccess: true });
    expect(putMember).not.toHaveBeenCalled();
    expect(out.access).toEqual({ ok: true, told: true });
    expect(out.input.access).toBe("reader");
  });

  it("does not touch the membership when the list runs past the page cap", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    putMember.mockReset();
    listMembers.mockImplementation(async () => ({ members: [{ did: "did:plc:other", read: true, write: true, flagsKnown: true }], cursor: "more" }));
    const out = await report(ME, withMessage, undefined, { grantAccess: true });
    listMembers.mockImplementation(async () => ({ members: [] }));
    expect(putMember).not.toHaveBeenCalled();
    expect(out.access).toEqual({ ok: false, detail: expect.stringMatching(/Too many members in this chat to check/) });
    expect(out.input.access).toBeUndefined();
  });

  it("refuses to rewrite a member whose flags the host did not report", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    putMember.mockReset();
    listMembers.mockResolvedValueOnce({ members: [{ did: INBOX, read: false, write: false, flagsKnown: false }] });
    const out = await report(ME, withMessage, undefined, { grantAccess: true });
    expect(putMember).not.toHaveBeenCalled();
    expect(out.access).toEqual({ ok: false, detail: expect.stringMatching(/Couldn't read the moderation account's access/) });
  });

  it("says when the reader was added but could not be told", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    putMember.mockReset();
    putMember.mockResolvedValue(undefined);
    sendInvite.mockImplementationOnce(async (_d, _to, space) => {
      if (space === CHAT) throw new Error("Invite failed (HTTP 502).");
    });
    const out = await report(ME, withMessage, undefined, { grantAccess: true });
    expect(out.access).toEqual({ ok: true, told: false, detail: "Invite failed (HTTP 502)." });
    expect(out.input.access).toBe("reader");
  });

  it("reports anyway when the host refuses to add the reader, without claiming access", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    putMember.mockReset();
    putMember.mockRejectedValue(new Error("NotAuthorized"));
    const out = await report(ME, withMessage, undefined, { grantAccess: true });
    expect(out.access).toEqual({ ok: false, detail: "NotAuthorized" });
    expect(out.input.access).toBeUndefined();
    expect(out.spacesComputer).toEqual({ ok: true, space: REPORT_CHAT, told: true });
    expect(sendMessage.mock.calls[0][2]).not.toContain("Access:");
  });

  it("sends the words and copies of the files along when asked, from the reporter's own host", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    // Each blob has its own bytes, and the fake host derives the copy's CID
    // from them, so a faithful copy has the reported CID.
    const blobs: Record<string, number[]> = { bafyone: [1, 2, 3], bafytwo: [4, 5, 6] };
    getBlob.mockReset();
    // A new Response per call, since a body can only be read once.
    getBlob.mockImplementation(
      async (_f, _h, params) => new Response(new Uint8Array(blobs[(params as { cid: string }).cid])),
    );
    uploadBlob.mockReset();
    uploadBlob.mockImplementation(async (_f, bytes, mime) => ({
      $type: "blob",
      ref: { $link: Object.keys(blobs).find((cid) => blobs[cid].join() === new Uint8Array(bytes).join()) },
      mimeType: mime,
      size: bytes.byteLength,
    }));
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 3 }, name: "one.png" },
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafytwo" }, mimeType: "image/png", size: 3 } },
    ];
    const steps: string[] = [];
    const out = await report(ME, withMessage, (s) => steps.push(s), {
      include: { text: "the actual words", files },
    });
    expect(steps[0]).toBe("copying 2 files");
    expect(getBlob).toHaveBeenCalledTimes(2);
    expect(getBlob.mock.calls[0][1]).toBe("https://pds.them.example");
    expect(getBlob.mock.calls[0][2]).toEqual({ space: CHAT, repo: THEM, cid: "bafyone" });
    // The reported host and the upload both get a time limit per file.
    expect(getBlob.mock.calls[0][3]?.signal).toBeInstanceOf(AbortSignal);
    expect(uploadBlob.mock.calls[0][3]?.signal).toBe(getBlob.mock.calls[0][3]?.signal);
    expect(uploadBlob.mock.calls[0][1].byteLength).toBe(3);
    expect(uploadBlob).toHaveBeenCalledTimes(2);
    expect(out.files).toEqual({ sent: 2, of: 2 });
    expect(out.input.quoted).toBe("the actual words");
    const [, , text, opts] = sendMessage.mock.calls[0];
    expect(text).toContain("Quoted:\nthe actual words");
    expect(out.input.quoted).toBe("the actual words");
    expect((opts as { attachments: { file: { ref: { $link: string } }; name?: string }[] }).attachments).toEqual([
      { file: { $type: "blob", ref: { $link: "bafyone" }, mimeType: "image/png", size: 3 }, name: "one.png" },
      { file: { $type: "blob", ref: { $link: "bafytwo" }, mimeType: "image/png", size: 3 } },
    ]);
  });

  it("makes no copy of a file for sexual or illegal content, and still sends the words", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    getBlob.mockReset();
    uploadBlob.mockReset();
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 } },
    ];
    for (const reason of ["sexual", "illegal"] as const) {
      const steps: string[] = [];
      const out = await report(ME, { ...withMessage, reason }, (s) => steps.push(s), {
        include: { text: "the actual words", files },
      });
      expect(out.files).toBeUndefined();
      expect(out.input.quoted).toBe("the actual words");
      expect(steps).toEqual(["reporting to spaces.computer"]);
    }
    expect(getBlob).not.toHaveBeenCalled();
    expect(uploadBlob).not.toHaveBeenCalled();
    expect(sendMessage.mock.calls.map((c) => c[3])).toEqual([undefined, undefined]);
  });

  it("uploads a copy typed as a picture, a video, a sound or a PDF, and anything else as plain bytes", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    getBlob.mockImplementation(async () => new Response(new Uint8Array([1])));
    uploadBlob.mockReset();
    uploadBlob.mockImplementation(async (_f, bytes, mime) => ({
      $type: "blob",
      ref: { $link: "bafyone" },
      mimeType: mime,
      size: bytes.byteLength,
    }));
    const typed = (mimeType: string) => ({
      author: THEM,
      file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType, size: 1 },
    });
    // A line break in the type would break the upload header.
    const out = await copyFilesForReport(ME, CHAT, [
      typed("image/png\r\ncontent-type: text/html"),
      typed("text/html"),
      typed("image/svg+xml"),
      typed("IMAGE/PNG; charset=binary"),
      typed("video/mp4"),
      typed(""),
    ]);
    expect(uploadBlob.mock.calls.map((c) => c[2])).toEqual([
      "application/octet-stream",
      "application/octet-stream",
      "application/octet-stream",
      "image/png",
      "video/mp4",
      "application/octet-stream",
    ]);
    expect(out.attachments).toHaveLength(6);
    expect(out.detail).toBeUndefined();
  });

  it("counts a copy whose CID is not the reported file's as not copied", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    // Their host serves bytes that don't match the reported CID.
    getBlob.mockImplementation(async () => new Response(new Uint8Array([9, 9])));
    uploadBlob.mockReset();
    uploadBlob.mockResolvedValue({ $type: "blob", ref: { $link: "bafyother" }, mimeType: "image/png", size: 2 });
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 } },
    ];
    const out = await report(ME, withMessage, undefined, { include: { text: "words", files } });
    expect(uploadBlob).toHaveBeenCalledTimes(1);
    expect(out.files).toEqual({ sent: 0, of: 1, detail: "The copy did not match the reported file." });
    expect(sendMessage.mock.calls[0][3]).toBeUndefined();
  });

  it("counts the files that could not be copied and sends the rest", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    getBlob
      .mockRejectedValueOnce(new Error("pds.them.example failed on com.atproto.space.getBlob: HTTP 500"))
      .mockResolvedValueOnce(new Response(new Uint8Array([1])));
    uploadBlob.mockReset();
    uploadBlob.mockResolvedValue({ $type: "blob", ref: { $link: "bafytwo" }, mimeType: "image/png", size: 1 });
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 } },
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafytwo" }, mimeType: "image/png", size: 1 } },
    ];
    const out = await report(ME, withMessage, undefined, { include: { text: "words", files } });
    expect(out.files).toEqual({ sent: 1, of: 2, detail: "pds.them.example failed on com.atproto.space.getBlob: HTTP 500" });
    expect((sendMessage.mock.calls[0][3] as { attachments: unknown[] }).attachments).toHaveLength(1);
  });

  it("sends the same text to the chat and the email", async () => {
    const out = await report(ME, { ...wholeChat, note: "n".repeat(4000) });
    const sent = sendMessage.mock.calls[0][2];
    expect(sent.endsWith("\n[cut]")).toBe(true);
    expect(Array.from(sent).length).toBeLessThanOrEqual(REPORT_CAP.graphemes);
    const mail = decodeURIComponent(operatorMailto("ops@example.com", out.input)!.split("&body=")[1]);
    expect(mail).toBe(sent);
  });

  it("keeps the recent end of a whole-chat transcript", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    const text = Array.from({ length: 300 }, (_, i) => `[2026-10-14 10:00] @a: line ${i}`).join("\n");
    const out = await report(ME, wholeChat, undefined, { include: { text, files: [], keep: "end" } });
    expect(out.input.quoted?.endsWith("line 299")).toBe(true);
    expect(out.input.quoted?.startsWith("[cut: the earlier part]")).toBe(true);
    const sent = sendMessage.mock.calls[0][2];
    expect(sent.endsWith("line 299")).toBe(true);
    expect(Array.from(sent).length).toBeLessThanOrEqual(REPORT_CAP.graphemes);
  });

  it("trims attachment ids before letting the fixed lines crowd a requested quote out", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    // Long enough that the identifiers and ten ids leave less than QUOTE_MIN.
    const longDid = `did:web:${"x".repeat(420)}.example`;
    const chat = `at:space/${longDid}/computer.spaces.chat/3lk2vqm4c7s2n`;
    const crowded: ReportInput = {
      reason: "spam",
      note: "n".repeat(500),
      subject: { did: longDid, handle: `${"h".repeat(240)}.example` },
      message: {
        uri: `${chat}/${longDid}/computer.spaces.message/3lk2vqm4c7s2o`,
        blobCids: Array.from({ length: 10 }, (_, i) => `${i}${"b".repeat(77)}`),
      },
      space: chat,
    };
    const quote = "q".repeat(3000);
    const out = await report(ME, crowded, undefined, { include: { text: quote, files: [] } });
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const count = (t: string) => Array.from(seg.segment(t)).length;
    expect(count(out.input.quoted ?? "")).toBeGreaterThanOrEqual(QUOTE_MIN.graphemes);
    expect(out.input.message!.blobCids.length).toBeLessThan(10);
    const sent = sendMessage.mock.calls[0][2];
    expect(sent.endsWith("[cut: the rest]")).toBe(true);
    expect(count(sent)).toBeLessThanOrEqual(REPORT_CAP.graphemes);
    // With enough room, nothing is trimmed.
    expect(roomForQuote(withMessage)).toEqual(withMessage);
  });

  it("keeps a whole-chat quote its room against identifiers as long as the grammar allows", async () => {
    const hugeDid = `did:web:${"x".repeat(1500)}.example`;
    const crowded: ReportInput = {
      reason: "spam",
      note: "",
      subject: { did: hugeDid, handle: `${"h".repeat(240)}.example` },
      space: `at:space/${hugeDid}/computer.spaces.chat/3lk2vqm4c7s2n`,
    };
    const out = await report(ME, crowded, undefined, { include: { text: "q".repeat(3000), files: [], keep: "end" } });
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const count = (t: string) => Array.from(seg.segment(t)).length;
    expect(count(out.input.quoted ?? "")).toBeGreaterThanOrEqual(QUOTE_MIN.graphemes);
    expect(out.input.subject.handle).toBeUndefined();
    expect(out.input.subject.did.endsWith("[cut]")).toBe(true);
    const sent = sendMessage.mock.calls[0][2];
    expect(sent.endsWith("q")).toBe(true);
    expect(count(sent)).toBeLessThanOrEqual(REPORT_CAP.graphemes);
  });

  it("copies files from the chat as given, however the text names it", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    getBlob.mockImplementation(async () => new Response(new Uint8Array([1])));
    uploadBlob.mockReset();
    uploadBlob.mockResolvedValue({ $type: "blob", ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 });
    const hugeDid = `did:web:${"y".repeat(1500)}.example`;
    const space = `at:space/${hugeDid}/computer.spaces.chat/3lk2vqm4c7s2n`;
    const file = { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 };
    const out = await report(
      ME,
      { reason: "spam", note: "", subject: { did: hugeDid }, space, message: { uri: `${space}/${THEM}/computer.spaces.message/3k`, blobCids: ["bafyone"] } },
      undefined,
      { include: { text: "w".repeat(2000), files: [{ author: THEM, file }] } },
    );
    expect((getBlob.mock.calls[0][2] as { space: string }).space).toBe(space);
    expect(out.input.space.endsWith("[cut]")).toBe(true);
    expect(out.files).toEqual({ sent: 1, of: 1 });
  });

  it("leaves the note its room when nothing is quoted, whatever the identifiers", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    const hugeDid = `did:web:${"z".repeat(1500)}.example`;
    const out = await report(ME, {
      reason: "spam",
      note: "the thing I want to say",
      subject: { did: hugeDid, handle: `${"h".repeat(240)}.example` },
      space: `at:space/${hugeDid}/computer.spaces.chat/3lk2vqm4c7s2n`,
    });
    const sent = sendMessage.mock.calls[0][2];
    expect(sent).toContain("Note: the thing I want to say");
    expect(sent.endsWith("Note: the thing I want to say")).toBe(true);
    expect(out.input.subject.did.endsWith("[cut]")).toBe(true);
  });

  it("counts a stalled sign-in against the phase", async () => {
    getSessionFetch.mockImplementationOnce(() => new Promise(() => {}));
    const file = { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 };
    const started = Date.now();
    await expect(copyFilesForReport(ME, CHAT, [{ author: THEM, file }], 30, 40)).rejects.toThrow(/Signing in took too long/);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("counts the files as sent when the message was written but the invite failed", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    getBlob.mockImplementation(async () => new Response(new Uint8Array([1])));
    uploadBlob.mockReset();
    uploadBlob.mockResolvedValue({ $type: "blob", ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 });
    sendInvite.mockRejectedValueOnce(new Error("Invite failed (HTTP 502)."));
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 } },
    ];
    const out = await report(ME, withMessage, undefined, { include: { text: "words", files } });
    expect(out.spacesComputer).toEqual({ ok: true, space: REPORT_CHAT, told: false, detail: "Invite failed (HTTP 502)." });
    expect(out.files).toEqual({ sent: 1, of: 1 });
  });

  it("counts no file as sent when the report message itself was not written", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    getBlob.mockImplementation(async () => new Response(new Uint8Array([1])));
    uploadBlob.mockReset();
    uploadBlob.mockResolvedValue({ $type: "blob", ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 });
    sendMessage.mockRejectedValueOnce(new Error("The host did not answer."));
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 } },
    ];
    const out = await report(ME, withMessage, undefined, { include: { text: "words", files } });
    expect(out.spacesComputer).toEqual({ ok: false, detail: "The host did not answer." });
    expect(out.files).toEqual({ sent: 0, of: 1 });
  });

  it("gives up on a file whose host never answers", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    getBlob.mockImplementation(
      (_f, _h, _p, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    uploadBlob.mockReset();
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 } },
    ];
    const out = await copyFilesForReport(ME, CHAT, files, 30);
    expect(uploadBlob).not.toHaveBeenCalled();
    expect(out).toEqual({ attachments: [], detail: "aborted" });
  });

  it("refuses a body past the attachment cap, declared or not", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    uploadBlob.mockReset();
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 } },
    ];
    // Declared too big, so nothing is read.
    getBlob.mockReset();
    getBlob.mockImplementation(
      async () => new Response(new Uint8Array([1]), { headers: { "content-length": String(11 * 1024 * 1024) } }),
    );
    let out = await copyFilesForReport(ME, CHAT, files);
    expect(out).toEqual({ attachments: [], detail: "The file is over 10 MB." });
    // No length and endless. Fails as soon as it passes the cap.
    let served = 0;
    const chunk = new Uint8Array(1024 * 1024);
    getBlob.mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              served += 1;
              controller.enqueue(chunk);
            },
          }),
        ),
    );
    out = await copyFilesForReport(ME, CHAT, files);
    expect(out).toEqual({ attachments: [], detail: "The file is over 10 MB." });
    expect(served).toBeLessThan(20);
    expect(uploadBlob).not.toHaveBeenCalled();
  });

  it("stops a stalled upload on the same clock", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    getBlob.mockImplementation(async () => new Response(new Uint8Array([1])));
    uploadBlob.mockReset();
    uploadBlob.mockImplementation(
      (_f, _b, _m, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("upload aborted")), { once: true });
        }),
    );
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 } },
    ];
    const out = await copyFilesForReport(ME, CHAT, files, 30);
    expect(out).toEqual({ attachments: [], detail: "upload aborted" });
  });

  it("bounds the whole copy phase, not only each file", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    getBlob.mockImplementation(
      (_f, _h, _p, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    uploadBlob.mockReset();
    const file = { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 };
    const files = [1, 2, 3, 4, 5].map(() => ({ author: THEM, file }));
    const started = Date.now();
    const out = await copyFilesForReport(ME, CHAT, files, 30, 45);
    // The first file uses 30 ms, the second the remaining 15, the rest get
    // none. Timer drift can shift this by one file, but never all five.
    expect(Date.now() - started).toBeLessThan(500);
    expect(out.attachments).toEqual([]);
    expect(getBlob.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("counts a slow credential against the phase, and gives up on it", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    getSpaceCredential.mockImplementationOnce(() => new Promise(() => {}));
    const file = { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 };
    const started = Date.now();
    await expect(copyFilesForReport(ME, CHAT, [{ author: THEM, file }], 30, 40)).rejects.toThrow(/took too long/);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("names the folder, not a chat, when a folder's credential is slow", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    getSpaceCredential
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(() => new Promise(() => {}));
    const file = { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 };
    const folder = "at:space/did:plc:owner/computer.spaces.folder/3mabcdefghik2";
    await expect(copyFilesForReport(ME, folder, [{ author: THEM, file }], 30, 40)).rejects.toThrow(
      "Getting access to the folder took too long.",
    );
    await expect(copyFilesForReport(ME, CHAT, [{ author: THEM, file }], 30, 40)).rejects.toThrow(
      "Getting access to the chat took too long.",
    );
  });

  it("counts a slow host lookup against the file's own time, and looks a writer up once", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockImplementation(() => new Promise(() => {}));
    const file = { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 };
    const started = Date.now();
    // 30 ms per file, 400 ms phase. The lookup gives up at 30.
    const out = await copyFilesForReport(ME, CHAT, [{ author: THEM, file }, { author: THEM, file }], 30, 400);
    expect(Date.now() - started).toBeLessThan(300);
    expect(out.attachments).toEqual([]);
    expect(out.detail).toBe("Finding their host took too long.");
    expect(resolveIdentity).toHaveBeenCalledTimes(1);
  });

  it("stops reading a body that never ends", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    resolveIdentity.mockReset();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.them.example" });
    getBlob.mockReset();
    // Headers arrive but the body never does.
    getBlob.mockImplementation(async () => ({ arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) }) as Response);
    uploadBlob.mockReset();
    const files = [
      { author: THEM, file: { $type: "blob" as const, ref: { $link: "bafyone" }, mimeType: "image/png", size: 1 } },
    ];
    const out = await copyFilesForReport(ME, CHAT, files, 30);
    expect(out).toEqual({ attachments: [], detail: "The file took too long to read." });
  });

  it("keeps the message copy under its byte cap for a wide-character quote", async () => {
    getSessionFetch.mockResolvedValue(async () => new Response());
    const wide = Array.from({ length: 400 }, (_, i) => `👨‍👩‍👧‍👦 line ${i}`).join("\n");
    const out = await report(ME, wholeChat, undefined, { include: { text: wide, files: [], keep: "end" } });
    const sent = sendMessage.mock.calls[0][2];
    expect(sent.endsWith("line 399")).toBe(true);
    expect(new TextEncoder().encode(sent).byteLength).toBeLessThanOrEqual(MESSAGE_CAP.bytes);
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    expect(Array.from(seg.segment(sent)).length).toBeLessThanOrEqual(REPORT_CAP.graphemes);
    expect(out.input.quoted?.startsWith("[cut: the earlier part]")).toBe(true);
  });

  it("reports to spaces.computer, and says what went wrong when it could not", async () => {
    const steps: string[] = [];
    const out = await report(ME, withMessage, (s) => steps.push(s));
    expect(steps).toEqual(["reporting to spaces.computer"]);
    expect(out.spacesComputer).toEqual({ ok: true, space: REPORT_CHAT, told: true });

    startChat.mockRejectedValueOnce(new Error("The host did not answer."));
    const again = await report(ME, withMessage);
    expect(again.spacesComputer).toEqual({ ok: false, detail: "The host did not answer." });
  });

  it("files nothing with the reporter's own host, whatever was chosen", async () => {
    const paths: string[] = [];
    getSessionFetch.mockResolvedValue(async (path: string) => {
      paths.push(path);
      return new Response();
    });
    putMember.mockReset();
    putMember.mockResolvedValue(undefined);
    await report(ME, withMessage);
    await report(ME, withMessage, undefined, { grantAccess: true });
    await report(ME, withMessage, undefined, { include: { text: "the actual words", files: [] } });
    expect(paths.filter((p) => p.includes("com.atproto.moderation"))).toEqual([]);
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(Object.keys(await report(ME, withMessage))).not.toContain("host");
  });
});

describe("hostContact", () => {
  const realFetch = globalThis.fetch;
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    resolveIdentity.mockReset();
    fetchMock.mockReset();
    globalThis.fetch = fetchMock as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("reads the contact email the host publishes", async () => {
    resolveIdentity.mockResolvedValue({ pds: "https://pds.one.example" });
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ availableUserDomains: [], contact: { email: "ops@one.example" } }), {
        status: 200,
      }),
    );
    expect(await hostContact("did:plc:one")).toEqual({ host: "pds.one.example", email: "ops@one.example" });
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://pds.one.example/xrpc/com.atproto.server.describeServer",
    );
  });

  it("is a host with no address when none is published", async () => {
    resolveIdentity.mockResolvedValue({ pds: "https://pds.two.example" });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ availableUserDomains: [] }), { status: 200 }));
    expect(await hostContact("did:plc:two")).toEqual({ host: "pds.two.example", email: null });
  });

  it("never throws: a failed request, a bad answer, or an account that does not resolve", async () => {
    resolveIdentity.mockResolvedValue({ pds: "https://pds.three.example" });
    fetchMock.mockRejectedValue(new Error("Failed to fetch"));
    expect(await hostContact("did:plc:three")).toEqual({ host: "pds.three.example", email: null });
    fetchMock.mockResolvedValue(new Response("", { status: 500 }));
    expect(await hostContact("did:plc:three")).toEqual({ host: "pds.three.example", email: null });
    resolveIdentity.mockResolvedValue(null);
    expect(await hostContact("did:plc:nobody")).toEqual({ host: "unknown", email: null });
    resolveIdentity.mockRejectedValue(new Error("plc down"));
    expect(await hostContact("did:plc:nobody")).toEqual({ host: "unknown", email: null });
  });

  it("asks only an https host, and follows no redirect", async () => {
    resolveIdentity.mockResolvedValue({ pds: "http://pds.five.example" });
    expect(await hostContact("did:plc:five")).toEqual({ host: "pds.five.example", email: null });
    expect(fetchMock).not.toHaveBeenCalled();
    resolveIdentity.mockResolvedValue({ pds: "https://pds.six.example" });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    await hostContact("did:plc:six");
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("error");
  });

  it("asks each host once per session", async () => {
    resolveIdentity.mockResolvedValue({ pds: "https://pds.four.example" });
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ contact: { email: "ops@four.example" } }), { status: 200 }),
    );
    await hostContact("did:plc:four-a");
    await hostContact("did:plc:four-b");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("operatorMailto", () => {
  it("carries the same cut text the moderation account got", () => {
    const long = { ...withMessage, note: "n".repeat(4000) };
    const url = operatorMailto("ops@example.com", long)!;
    const body = decodeURIComponent(url.split("&body=")[1]);
    expect(Array.from(body)).toHaveLength(REPORT_CAP.graphemes);
    expect(body.endsWith("\n[cut]")).toBe(true);
  });

  it("addresses the operator with the account in the subject and the report as the body", () => {
    const link = operatorMailto("ops@one.example", withMessage);
    expect(link).not.toBeNull();
    expect(link!.startsWith("mailto:ops@one.example?subject=")).toBe(true);
    const url = new URL(link!);
    expect(url.searchParams.get("subject")).toBe("Report about them.example");
    expect(url.searchParams.get("body")).toBe(composeReport(withMessage));
    expect(new URL(operatorMailto("ops@one.example", wholeChat)!).searchParams.get("subject")).toBe(
      `Report about ${THEM}`,
    );
  });
  it("refuses an address that could carry a second recipient or a header", () => {
    expect(operatorMailto("ops@one.example,other@two.example", withMessage)).toBeNull();
    expect(operatorMailto("ops@one.example?cc=x@y.example", withMessage)).toBeNull();
    expect(operatorMailto("not an address", withMessage)).toBeNull();
    expect(validMailbox(" ops@one.example ")).toBe("ops@one.example");
    expect(validMailbox("ops@one")).toBeNull();
    // % is valid in a local part. It is escaped in the link so a mail client
    // can't decode it into a different address.
    expect(validMailbox("ops%40evil@one.example")).toBe("ops%40evil@one.example");
    const escaped = operatorMailto("ops%40evil@one.example", withMessage);
    expect(escaped!.startsWith("mailto:ops%2540evil@one.example?")).toBe(true);
  });
});
