"use client";

/**
 * Reporting from Chat. A report lists the account, the chat, the message URI
 * and attachment ids. It goes to the moderation account as a chat message.
 * If the sender's host publishes a contact address, the reporter is offered
 * an email to that host's operator. It is not sent with createReport on the
 * reporter's host.
 */

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { blobUrlType } from "@/lib/spaces/blobs";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, sendMessage, startChat, type Attachment } from "@/lib/spaces/chat";
import { getBlob, listMembers, putMember, uploadBlob, type UploadedBlobRef } from "@/lib/spaces/client";
import { getSpaceCredential } from "@/lib/spaces/credential";
import { sendInvite } from "@/lib/spaces/live";
import { sharedSpaceOf } from "@/lib/spaces/shared";
import { MODERATION_DID, MODERATION_HANDLE, SITE_NAME } from "@/lib/site";

// Reports go to MODERATION_HANDLE (site.ts), a separate account from
// feedback, so the two streams stay apart.
export { MODERATION_HANDLE };

// ---- reasons ---------------------------------------------------------------

export type ReportReason = "spam" | "harassment" | "sexual" | "violence" | "illegal" | "other";

/** Report reasons, in display order. */
export const REPORT_REASONS: readonly { key: ReportReason; label: string }[] = [
  { key: "spam", label: "spam" },
  { key: "harassment", label: "harassment" },
  { key: "sexual", label: "sexual content" },
  { key: "violence", label: "violence or threats" },
  { key: "illegal", label: "illegal content" },
  { key: "other", label: "something else" },
];

export function reasonLabel(reason: ReportReason): string {
  return REPORT_REASONS.find((r) => r.key === reason)?.label ?? "something else";
}

/**
 * Whether file copies may be sent for this reason. Not for illegal or sexual
 * content: a copy would re-upload the material to the reporter's host and to
 * moderation. It should stay with the host that has to preserve, report and
 * remove it.
 */
export function copiesAllowed(reason: ReportReason): boolean {
  return reason !== "illegal" && reason !== "sexual";
}

// ---- the report text -------------------------------------------------------

export interface ReportInput {
  reason: ReportReason;
  /** Optional note from the reporter. */
  note: string;
  /** The reported account. The handle is included when known. */
  subject: { did: string; handle?: string };
  /** The selected message, if any. Its text is only sent via `quoted`. */
  message?: { uri: string; text?: string; blobCids: string[] };
  /** The chat space the report is about. */
  space: string;
  /** Set after the moderation account is added as a reader of the chat. */
  access?: "reader";
  /** Text the reporter chose to include (the message or the whole chat). */
  quoted?: string;
}

/** Extras the reporter chose to include. */
export interface ReportOptions {
  /** Make the moderation account a reader of the chat first. Owners only. */
  grantAccess?: boolean;
  /**
   * Include this text and copies of these files. If the text must be cut,
   * the start is kept by default, or the end when `keep` is "end". A whole
   * chat is oldest first, so the reported part is at the end.
   */
  include?: { text: string; files: ReportedFile[]; keep?: "start" | "end" };
}

/** A file attached to a chat message. */
export interface ReportedFile {
  /** The message author, whose repo holds the file. */
  author: string;
  file: UploadedBlobRef;
  name?: string;
}


/** "@handle (did)" when the handle is known, else the DID. */
function accountLine(subject: { did: string; handle?: string }): string {
  const handle = subject.handle?.trim().replace(/^@/, "");
  return handle && handle !== subject.did ? `@${handle} (${subject.did})` : subject.did;
}

/** Whether the report is about a shared folder or a chat. */
export function reportPlace(space: string): "chat" | "folder" {
  return sharedSpaceOf(space)?.kind === "folder" ? "folder" : "chat";
}

/**
 * The report as plain text, one field per line: reason, account, chat,
 * message, files, moderation access and note. Quoted text comes last, only
 * when the reporter chose to include it.
 */
export function composeReport(input: ReportInput): string {
  const folder = reportPlace(input.space) === "folder";
  const lines = [
    `Report: ${reasonLabel(input.reason)}`,
    `Account: ${accountLine(input.subject)}`,
    `${folder ? "Folder" : "Chat"}: ${input.space}`,
  ];
  if (input.message) {
    lines.push(`${folder ? "File" : "Message"}: ${input.message.uri}`);
    const cids = input.message.blobCids.map((c) => c.trim()).filter(Boolean);
    if (cids.length > 0) lines.push(`${folder ? "Blob" : "Attachments"}: ${cids.join(", ")}`);
  }
  if (input.access === "reader") lines.push(`Access: ${MODERATION_HANDLE} can read this ${reportPlace(input.space)}`);
  const note = input.note.trim();
  if (note) lines.push(`Note: ${note}`);
  // fitQuote already cut this from the right end. Cutting again by code
  // units here would drop the recent end of a chat.
  const quoted = input.quoted?.trim();
  if (quoted) lines.push(`Quoted:\n${quoted}`);
  return lines.join("\n");
}

/** A text limit in graphemes and UTF-8 bytes, as lexicons define them. */
export interface TextCap {
  graphemes: number;
  bytes: number;
}

/** Text limit for computer.spaces.message. */
export const MESSAGE_CAP: TextCap = { graphemes: 3000, bytes: 10_000 };
/** Limit for every report. It is sent as a message, and the email uses the same text. */
export const REPORT_CAP: TextCap = MESSAGE_CAP;

const utf8 = new TextEncoder();

/** Text size as lexicons count it. */
export function measure(text: string): TextCap {
  return { graphemes: graphemes(text).length, bytes: utf8.encode(text).byteLength };
}

const fits = (size: TextCap, cap: TextCap) => size.graphemes <= cap.graphemes && size.bytes <= cap.bytes;

/**
 * Cut text to fit a cap, keeping the chosen end and adding a marker. Both
 * graphemes and bytes are checked, since joined emoji are few graphemes but
 * many bytes, and the message rejects going over either.
 */
export function fitText(text: string, cap: TextCap, keep: "start" | "end", marker: string): string {
  if (fits(measure(text), cap)) return text;
  const units = graphemes(text);
  const cost = measure(marker);
  const room = { graphemes: Math.max(0, cap.graphemes - cost.graphemes), bytes: Math.max(0, cap.bytes - cost.bytes) };
  const kept: string[] = [];
  let bytes = 0;
  const order = keep === "end" ? [...units].reverse() : units;
  for (const u of order) {
    const b = utf8.encode(u).byteLength;
    if (kept.length + 1 > room.graphemes || bytes + b > room.bytes) break;
    kept.push(u);
    bytes += b;
  }
  if (keep === "end") kept.reverse();
  return keep === "end" ? marker + kept.join("") : kept.join("") + marker;
}

/**
 * Cut text to a grapheme cap (and optional byte cap), ending with a
 * "[cut]" line.
 */
export function fitGraphemes(text: string, max: number, maxBytes = Infinity): string {
  return fitText(text, { graphemes: max, bytes: maxBytes }, "start", "\n[cut]");
}

/**
 * Fit a composed report to REPORT_CAP. The note and quote are sized before
 * composing, so this is a fallback. The chat message and email both use it.
 */
export function fitReport(text: string): string {
  return fitGraphemes(text, REPORT_CAP.graphemes, REPORT_CAP.bytes);
}

/** Minimum room for a requested quote, regardless of the fixed lines. */
export const QUOTE_MIN: TextCap = { graphemes: 300, bytes: 1200 };

/**
 * Shorten the fixed lines until a requested quote gets at least QUOTE_MIN
 * plus a few words of note. Attachment ids are dropped first, since the
 * Message line already identifies the record and opening it shows every
 * file.
 */
export function roomForQuote(input: ReportInput): ReportInput {
  return roomForText(input, { graphemes: QUOTE_MIN.graphemes + 40, bytes: QUOTE_MIN.bytes + 160 });
}

/** Minimum room for the note when nothing is quoted. */
const NOTE_MIN: TextCap = { graphemes: 40, bytes: 160 };

/**
 * Shorten the fixed lines until `need` of the cap is left for the
 * reporter's text. Drops attachment ids first, then the handle, then cuts
 * the identifiers.
 */
export function roomForText(input: ReportInput, need: TextCap): ReportInput {
  const free = (candidate: ReportInput) => {
    const fixed = measure(`${composeReport({ ...candidate, note: "", quoted: undefined })}\nNote: \nQuoted:\n`);
    return { graphemes: REPORT_CAP.graphemes - fixed.graphemes, bytes: REPORT_CAP.bytes - fixed.bytes };
  };
  const enough = (c: ReportInput) => {
    const f = free(c);
    return f.graphemes >= need.graphemes && f.bytes >= need.bytes;
  };
  let candidate = input;
  // Drop ids one at a time from the end.
  while (!enough(candidate) && candidate.message && candidate.message.blobCids.length > 0) {
    candidate = {
      ...candidate,
      message: { ...candidate.message, blobCids: candidate.message.blobCids.slice(0, -1) },
    };
  }
  // Then the handle. The DID still identifies the account.
  if (!enough(candidate) && candidate.subject.handle) {
    candidate = { ...candidate, subject: { did: candidate.subject.did } };
  }
  // Last, cut the identifiers. A DID can be up to 2,048 characters.
  if (!enough(candidate)) {
    const cutId = (id: string) => fitText(id, FIELD_CAP, "start", "[cut]");
    candidate = {
      ...candidate,
      subject: { ...candidate.subject, did: cutId(candidate.subject.did) },
      space: cutId(candidate.space),
      ...(candidate.message ? { message: { ...candidate.message, uri: cutId(candidate.message.uri) } } : {}),
    };
  }
  return candidate;
}

/** Max length of an identifier when the fixed lines would crowd out the quote. */
const FIELD_CAP: TextCap = { graphemes: 300, bytes: 1200 };

/**
 * How much room the note gets in a report with a quote. It gets what the
 * quote leaves, and at least half the free room, so neither crowds out the
 * other. There is a small floor so the note survives even when the fixed
 * lines fill the cap.
 */
export function noteAllowance(input: ReportInput, quote: string): TextCap {
  const fixed = measure(`${composeReport({ ...input, note: "", quoted: undefined })}\nNote: \nQuoted:\n`);
  const q = measure(quote.trim());
  // The quote gets what it needs, up to half the room (or its minimum, if
  // larger). The note gets the rest.
  const share = (free: number, wanted: number, min: number, floor: number) =>
    Math.max(floor, free - Math.min(wanted, Math.max(Math.floor(free / 2), min)));
  return {
    graphemes: share(REPORT_CAP.graphemes - fixed.graphemes, q.graphemes, QUOTE_MIN.graphemes, 40),
    bytes: share(REPORT_CAP.bytes - fixed.bytes, q.bytes, QUOTE_MIN.bytes, 160),
  };
}

/**
 * Cut the quote to fit alongside the rest of the report, keeping the chosen
 * end and marking the cut. `rest` is measured as sent, so nothing is cut
 * again later.
 */
export function fitQuote(text: string, rest: string, keep: "start" | "end"): string {
  const taken = measure(`${rest}\nQuoted:\n`);
  const budget = {
    graphemes: Math.max(0, REPORT_CAP.graphemes - taken.graphemes),
    bytes: Math.max(0, REPORT_CAP.bytes - taken.bytes),
  };
  const marker = keep === "end" ? "[cut: the earlier part]\n" : "\n[cut: the rest]";
  return fitText(text.trim(), budget, keep, marker);
}

function graphemes(text: string): string[] {
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (!Segmenter) return Array.from(text);
  return Array.from(new Segmenter(undefined, { granularity: "grapheme" }).segment(text), (s) => s.segment);
}

// ---- to spaces.computer ----------------------------------------------------

/**
 * Post the report in a chat with the moderation account, then send an
 * invite. The invite is sent on every report (duplicates are harmless).
 * Posting and inviting are reported separately: a report posted without an
 * invite still exists on the reporter's host with its files.
 */
export async function reportToSpacesComputer(
  did: string,
  input: ReportInput,
  attachments: Attachment[] = [],
  /** Pre-composed message text, if the caller already built it. */
  text: string = fitReport(composeReport(input)),
): Promise<{ space: string; peer: string; told: boolean; detail?: string }> {
  const peer = MODERATION_DID;
  // Send the invite below, once, whether the chat is new or reused.
  const space = await startChat(did, peer, { invite: false });
  await sendMessage(did, space, text, attachments.length > 0 ? { attachments } : undefined);
  try {
    await sendInvite(did, peer, space);
    return { space, peer, told: true };
  } catch (e) {
    return { space, peer, told: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

// ---- both ------------------------------------------------------------------

export interface ReportOutcome {
  /** Posted to the moderation chat. `told` is whether the invite was sent. */
  spacesComputer: { ok: true; space: string; told: boolean; detail?: string } | { ok: false; detail: string };
  /**
   * The report as sent, including the access line and quote, with
   * identifiers shortened if needed. The email uses the same text. Protocol
   * calls used the original identifiers.
   */
  input: ReportInput;
  /**
   * If requested, whether the moderation account was added as a reader and
   * whether it was invited. Without an invite it can't find the chat, since
   * there is no way to list spaces you were added to.
   */
  access?: { ok: true; told: boolean; detail?: string } | { ok: false; detail: string };
  /** How many requested files were sent, if any were requested. */
  files?: { sent: number; of: number; detail?: string };
}

/**
 * Give the moderation account read access to a chat the reporter owns, then
 * invite it. An existing member keeps its write flag. Throws if membership
 * fails. Returns whether the invite was sent.
 */
export async function grantModerationAccess(
  did: string,
  space: string,
): Promise<{ told: boolean; detail?: string }> {
  const peer = MODERATION_DID;
  const f = await getSessionFetch(did);
  if (!f) throw new Error("Sign in again.");
  const existing = await findMember(f, space, peer);
  if (existing === "unlisted") {
    throw new Error(`Too many members in this ${reportPlace(space)} to check. Add the reader from People.`);
  }
  if (existing && !existing.flagsKnown) {
    // The host listed them without flags. A put would overwrite flags we
    // never saw, which People and Sharing also refuse to do.
    throw new Error("Couldn't read the moderation account's access. Check People.");
  }
  if (!existing?.read) {
    await putMember(f, { space, did: peer, read: true, write: existing?.write ?? false });
  }
  try {
    await sendInvite(did, peer, space);
    return { told: true };
  } catch (e) {
    return { told: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Look up a member of a chat I own. Returns their flags, null if the full
 * list was read without them, or "unlisted" if the page cap was hit first.
 * "unlisted" is not "absent": a put could silently remove a write flag.
 */
async function findMember(
  f: NonNullable<Awaited<ReturnType<typeof getSessionFetch>>>,
  space: string,
  who: string,
): Promise<{ read: boolean; write: boolean; flagsKnown: boolean } | null | "unlisted"> {
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const out = await listMembers(f, { space, limit: 100, cursor });
    const m = out.members.find((x) => x.did === who);
    if (m) return { read: m.read, write: m.write, flagsKnown: m.flagsKnown };
    if (!out.cursor) return null;
    cursor = out.cursor;
  }
  return "unlisted";
}

/** Time limit per file copy, covering read and upload. */
export const COPY_TIMEOUT_MS = 20_000;
/** Time limit for all file copies together. */
export const COPY_PHASE_MS = 60_000;

/**
 * Copy files from the chat or folder to the reporter's host so the report
 * can include them. Each file is read with the reporter's space credential,
 * uploaded as their blob, and kept only if the CID matches the reported one.
 * Files that fail are skipped and counted. The reported host gets a fixed
 * time per file so a host that never responds can't block the report.
 */
export async function copyFilesForReport(
  did: string,
  space: string,
  files: ReportedFile[],
  timeoutMs: number = COPY_TIMEOUT_MS,
  phaseMs: number = COPY_PHASE_MS,
): Promise<{ attachments: Attachment[]; detail?: string }> {
  const attachments: Attachment[] = [];
  const wanted = files.slice(0, MAX_ATTACHMENTS);
  if (wanted.length === 0) return { attachments };
  // Start the clock here, since minting the space credential can be slow
  // and counts toward the phase.
  const deadline = Date.now() + phaseMs;
  const timeLeft = () => deadline - Date.now();
  const f = await untilAbort(getSessionFetch(did), AbortSignal.timeout(timeLeft()), "Signing in took too long.");
  if (!f) throw new Error("Sign in again.");
  const credential = await untilAbort(
    getSpaceCredential(did, f, space),
    AbortSignal.timeout(Math.max(1, timeLeft())),
    `Getting access to the ${reportPlace(space)} took too long.`,
  );
  const failures: string[] = [];
  /** Each writer's host, looked up once. */
  const hosts = new Map<string, Promise<string>>();
  const hostOf = (author: string) =>
    hosts.get(author) ??
    (() => {
      const p = resolveIdentity(author).then((identity) => {
        if (!identity?.pds) throw new Error(`No host found for ${author}.`);
        return identity.pds;
      });
      hosts.set(author, p);
      return p;
    })();
  for (const item of wanted) {
    if (timeLeft() <= 0) {
      failures.push("No time left for the remaining files.");
      continue;
    }
    try {
      // One deadline per file for lookup, download and upload, capped by
      // the overall deadline.
      const fileDeadline = Math.min(Date.now() + timeoutMs, deadline);
      const fileLeft = () => fileDeadline - Date.now();
      const host = await untilAbort(
        hostOf(item.author),
        AbortSignal.timeout(Math.max(1, fileLeft())),
        "Finding their host took too long.",
      );
      const left = fileLeft();
      if (left <= 0) throw new Error("The file took too long to read.");
      const signal = AbortSignal.timeout(left);
      const res = await getBlob(
        credential.fetch,
        host,
        { space, repo: item.author, cid: item.file.ref.$link },
        { signal },
      );
      // Read the body under the same deadline, and only up to the
      // attachment limit, since the other host controls the bytes.
      const bytes = await readBounded(res, MAX_ATTACHMENT_BYTES, signal);
      // The MIME type comes from the other writer's record. Sanitize it
      // like an object URL type so a bad value can't fail the upload.
      const mimeType = blobUrlType(item.file.mimeType || "");
      // Same deadline for the upload to our own host.
      const copy = await uploadBlob(f, bytes, mimeType, { signal });
      // Same bytes give the same CID. A different CID means the other host
      // served a different file.
      if (copy.ref?.$link !== item.file.ref.$link) throw new Error("The copy did not match the reported file.");
      const name = boundedName(item.name);
      attachments.push({ file: copy, ...(name ? { name } : {}) });
    } catch (e) {
      failures.push(e instanceof Error ? e.message : String(e));
    }
  }
  return failures.length > 0 ? { attachments, detail: failures[0] } : { attachments };
}

/**
 * Filter attachment ids from another writer's record to valid-looking CIDs,
 * up to MAX_ATTACHMENTS and ATTACHMENT_LINE_MAX. The record can contain
 * anything, and the Attachments line must leave room for the quote.
 */
const CID_RE = /^[a-z0-9]{8,128}$/i;
/** Max length of the Attachments line, including separators. */
export const ATTACHMENT_LINE_MAX = 800;
export function boundedCids(cids: readonly string[]): string[] {
  const out: string[] = [];
  let length = 0;
  for (const raw of cids) {
    const c = typeof raw === "string" ? raw.trim() : "";
    if (!CID_RE.test(c)) continue;
    if (out.length >= MAX_ATTACHMENTS || length + c.length + 2 > ATTACHMENT_LINE_MAX) break;
    out.push(c);
    length += c.length + 2;
  }
  return out;
}

/** Attachment name limit from computer.spaces.message#attachment. */
const NAME_CAP: TextCap = { graphemes: 128, bytes: 512 };

/**
 * Cut a file name from another writer's record to NAME_CAP. A name over
 * the cap would make the whole report message invalid.
 */
export function boundedName(name: string | undefined): string | undefined {
  const trimmed = name?.trim();
  if (!trimmed) return undefined;
  const cut = fitText(trimmed, NAME_CAP, "start", "");
  return cut || undefined;
}

/** Race a promise against an abort signal. */
function untilAbort<T>(p: Promise<T>, signal: AbortSignal, why: string): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(why));
  let onAbort: () => void = () => {};
  const abort = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error(why));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([p, abort]).finally(() => signal.removeEventListener("abort", onAbort));
}

const TOO_SLOW = "The file took too long to read.";
const TOO_BIG = `The file is over ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB.`;

/**
 * Read a response body in chunks, failing past `max` bytes regardless of
 * the headers. Without a stream (old runtimes, test doubles) the body is
 * buffered and then checked.
 */
export async function readBounded(res: Response, max: number, signal: AbortSignal): Promise<ArrayBuffer> {
  const declared = Number(res.headers?.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new Error(TOO_BIG);
  if (!res.body) {
    const buf = await untilAbort(res.arrayBuffer(), signal, TOO_SLOW);
    if (buf.byteLength > max) throw new Error(TOO_BIG);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await untilAbort(reader.read(), signal, TOO_SLOW);
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new Error(TOO_BIG);
      chunks.push(value);
    }
  } catch (e) {
    void reader.cancel().catch(() => {});
    throw e;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

/**
 * Send a report to the moderation account with any extras the reporter
 * chose. Returns each step's result for the panel to show.
 */
export async function report(
  did: string,
  input: ReportInput,
  onProgress?: (step: string) => void,
  options: ReportOptions = {},
): Promise<ReportOutcome> {
  const outcome: Partial<ReportOutcome> = {};
  let attachments: Attachment[] = [];
  // Protocol calls use the original identifiers. The text version may be
  // shortened below to make room for a quote.
  const canonical = input;
  if (options.grantAccess) {
    onProgress?.(`giving moderation access to this ${reportPlace(canonical.space)}`);
    try {
      const told = await grantModerationAccess(did, canonical.space);
      // Add the access line only after the host accepted.
      input = { ...input, access: "reader" };
      outcome.access = { ok: true, ...told };
    } catch (e) {
      outcome.access = { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }
  /** Requested files and how many were copied. */
  let files: { of: number; copied: number; detail?: string } | null = null;
  // Size the note (and quote) before composing so every copy has the same
  // text. With a quote, see noteAllowance for how the room is shared.
  input = options.include ? roomForQuote(input) : roomForText(input, NOTE_MIN);
  const room = noteAllowance(input, options.include?.text ?? "");
  input = { ...input, note: fitText(input.note, room, "start", "\n[cut]") };
  if (options.include) {
    // Fit the quote to the remaining room, from the requested end.
    input = {
      ...input,
      quoted: fitQuote(options.include.text, composeReport(input), options.include.keep ?? "start"),
    };
    // Never copy illegal or sexual content, whatever the panel asked.
    const wanted = copiesAllowed(canonical.reason) ? options.include.files : [];
    if (wanted.length > 0) {
      onProgress?.(wanted.length === 1 ? "copying the file" : `copying ${wanted.length} files`);
      try {
        const copied = await copyFilesForReport(did, canonical.space, wanted);
        attachments = copied.attachments;
        files = { of: wanted.length, copied: attachments.length, ...(copied.detail ? { detail: copied.detail } : {}) };
      } catch (e) {
        files = { of: wanted.length, copied: 0, detail: e instanceof Error ? e.message : String(e) };
      }
    }
  }
  // The message and email use the same text.
  const text = fitReport(composeReport(input));
  onProgress?.(`reporting to ${SITE_NAME}`);
  let spacesComputer: ReportOutcome["spacesComputer"];
  try {
    const { space, told, detail } = await reportToSpacesComputer(did, canonical, attachments, text);
    spacesComputer = { ok: true, space, told, ...(detail ? { detail } : {}) };
  } catch (e) {
    spacesComputer = { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
  if (files) {
    // A copy counts as sent only if the message was posted.
    outcome.files = {
      sent: spacesComputer.ok ? files.copied : 0,
      of: files.of,
      ...(files.detail ? { detail: files.detail } : {}),
    };
  }
  return { ...outcome, input, spacesComputer };
}

// ---- the host operator -----------------------------------------------------

export interface HostContact {
  /** The PDS hostname, or "unknown" if the account didn't resolve. */
  host: string;
  /** Contact email from describeServer, if published. */
  email: string | null;
}

const UNKNOWN_HOST: HostContact = { host: "unknown", email: null };

/** Contacts by PDS URL for this session. Failed lookups aren't cached. */
const contactCache = new Map<string, HostContact>();

/** A single mailbox, with nothing that could add a recipient or header to a mailto. */
// % is valid in a local part. operatorMailto encodes it as %25 so it isn't
// read as an escape.
const MAILBOX_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export function validMailbox(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v.length <= 254 && MAILBOX_RE.test(v) ? v : null;
}

async function describeContact(pds: string, host: string): Promise<HostContact> {
  // The host comes from the subject's DID document. Only fetch https, and
  // don't follow redirects.
  const base = new URL(pds);
  if (base.protocol !== "https:") throw new Error(`${host} is not an https host`);
  // Keep any path in the endpoint (https://example.com/pds).
  const endpoint = `${base.origin}${base.pathname.replace(/\/+$/, "")}/xrpc/com.atproto.server.describeServer`;
  const res = await fetch(endpoint, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`${res.status} from ${host}`);
  const body = (await res.json()) as { contact?: { email?: unknown } };
  return { host, email: validMailbox(body?.contact?.email) };
}

/**
 * The subject's host and its contact email from
 * com.atproto.server.describeServer, if published. Doesn't throw; on any
 * failure the email is null.
 */
export async function hostContact(did: string): Promise<HostContact> {
  let pds: string | null = null;
  try {
    pds = (await resolveIdentity(did))?.pds ?? null;
  } catch {
    pds = null;
  }
  if (!pds) return UNKNOWN_HOST;
  let host: string;
  try {
    host = new URL(pds).hostname;
  } catch {
    return UNKNOWN_HOST;
  }
  if (!host) return UNKNOWN_HOST;
  // Key by full PDS URL, since one hostname can serve several PDSes on
  // different ports or paths.
  const cached = contactCache.get(pds);
  if (cached) return cached;
  try {
    const answer = await describeContact(pds, host);
    contactCache.set(pds, answer);
    return answer;
  } catch {
    return { host, email: null };
  }
}

/** A mailto: link to the host operator with the report text. */
export function operatorMailto(email: string, input: ReportInput): string | null {
  const to = validMailbox(email);
  if (!to) return null;
  const subject = `Report about ${input.subject.handle?.trim().replace(/^@/, "") || input.subject.did}`;
  const addr = to.replace(/%/g, "%25");
  // Same text as the moderation message.
  const body = fitReport(composeReport(input));
  return `mailto:${addr}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
