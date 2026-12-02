"use client";

/**
 * Send feedback starts a chat with the feedback account. The first message
 * is sent like any other chat message. The details block is built here too
 * and excludes window contents, URIs, messages and DIDs.
 */

import { MAX_ATTACHMENTS, sendMessage, startChat, uploadAttachment, type Attachment } from "@/lib/spaces/chat";
import { sendInvite } from "@/lib/spaces/live";
import { FEEDBACK_DID, FEEDBACK_HANDLE, SITE_NAME } from "@/lib/site";
import { APP_VERSION } from "@/lib/version";

export { FEEDBACK_HANDLE };

// ---- the details block ---------------------------------------------------

/**
 * Turns a user agent into "Chrome 129 on macOS", or returns the raw string
 * if it is not a known format, rather than guess.
 */
export function browserLabel(ua: string): string {
  const raw = ua.trim();
  if (!raw) return "unknown browser";

  const os = raw.includes("Android")
    ? "Android"
    : /iPhone|iPad|iPod/.test(raw)
      ? "iOS"
      : raw.includes("CrOS")
        ? "ChromeOS"
        : raw.includes("Mac OS X")
          ? "macOS"
          : raw.includes("Windows")
            ? "Windows"
            : raw.includes("Linux")
              ? "Linux"
              : null;

  // Order matters. Every Chromium browser also includes "Chrome" and
  // "Safari", and Chrome on iOS uses "CriOS".
  const patterns: [string, RegExp][] = [
    ["Edge", /\bEdg(?:e|A|iOS)?\/(\d+)/],
    ["Opera", /\bOPR\/(\d+)/],
    ["Samsung Internet", /\bSamsungBrowser\/(\d+)/],
    ["Brave", /\bBrave\/(\d+)/],
    ["Firefox", /\b(?:Firefox|FxiOS)\/(\d+)/],
    ["Chrome", /\b(?:Chrome|CriOS)\/(\d+)/],
    ["Safari", /\bVersion\/(\d+)[.\d]*.*\bSafari\//],
  ];
  for (const [name, re] of patterns) {
    const m = raw.match(re);
    if (m) return os ? `${name} ${m[1]} on ${os}` : `${name} ${m[1]}`;
  }
  return raw;
}

export interface DetailsInput {
  /**
   * The signed-in account. Not included in the details, since the message
   * is in the sender's repo and already identifies them.
   */
  session: { did: string; handle?: string } | null;
  liveState: string;
  liveDetail: string | null;
  /** Kinds of the open windows, in any order. */
  windowKinds: string[];
  theme: "light" | "dark" | "system";
}

/**
 * Details about this computer, one per line, exactly as sent. Browser and
 * viewport are read from the page when available.
 */
export function collectDetails(input: DetailsInput): string {
  const lines: string[] = [`${SITE_NAME} ${APP_VERSION}`];

  const ua = typeof navigator !== "undefined" && navigator.userAgent ? navigator.userAgent : "";
  lines.push(browserLabel(ua));

  const viewport =
    typeof window !== "undefined" && window.innerWidth > 0
      ? `${window.innerWidth}x${window.innerHeight}`
      : "unknown";
  lines.push(`viewport ${viewport}, ${input.theme}`);

  lines.push(
    input.liveDetail ? `live: ${input.liveState} (${input.liveDetail})` : `live: ${input.liveState}`,
  );

  const kinds = Array.from(new Set(input.windowKinds.filter((k) => k && k !== "feedback"))).sort();
  lines.push(kinds.length ? `windows: ${kinds.join(", ")}` : "windows: none");

  return lines.join("\n");
}

// ---- the message ---------------------------------------------------------

export interface ComposeInput {
  happened: string;
  expected: string;
  details: string | null;
}

/**
 * Builds the message: what happened, what was expected (if given), then a
 * blank line and the details block (if included).
 */
export function composeFeedback(input: ComposeInput): string {
  const parts: string[] = [];
  const happened = input.happened.trim();
  const expected = input.expected.trim();
  parts.push(`What happened:\n${happened}`);
  if (expected) parts.push(`What I expected:\n${expected}`);
  const details = input.details?.trim();
  if (details) parts.push(details);
  return parts.join("\n\n");
}

// ---- sending -------------------------------------------------------------

export interface SendInput extends ComposeInput {
  files: File[];
}

/**
 * Starts or reuses the chat with the feedback account, uploads the
 * screenshots, sends the message and notifies the inbox. Reports each step
 * through onProgress. Returns the chat so the window can open it.
 */
export async function sendFeedback(
  did: string,
  input: SendInput,
  onProgress?: (step: string) => void,
): Promise<{ space: string; peer: string }> {
  const peer = FEEDBACK_DID;
  onProgress?.("starting the chat");
  // The invite is sent once below, whether the chat is new or reused.
  const space = await startChat(did, peer, { invite: false });
  const files = input.files.slice(0, MAX_ATTACHMENTS);
  const attachments: Attachment[] = [];
  for (let i = 0; i < files.length; i++) {
    onProgress?.(`uploading ${i + 1} of ${files.length}`);
    attachments.push(await uploadAttachment(did, files[i]));
  }
  onProgress?.("sending");
  await sendMessage(did, space, composeFeedback(input), { attachments });
  // The inbox only finds out about the chat through the syncer. The syncer
  // dedupes repeat invites, and a resend restores one it dropped (expired,
  // or sent before the inbox existed). Failure here does not fail the
  // send. The chat window shows when the inbox has not joined and offers
  // to resend the invite.
  onProgress?.("notifying the inbox");
  await sendInvite(did, peer, space).catch(() => {});
  return { space, peer };
}
