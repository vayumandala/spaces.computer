/**
 * Result lines for a sent report: where it went and the outcome of each
 * option the reporter chose. Used by chat and shared folder reports.
 */

import { SITE_NAME } from "@/lib/site";
import { MODERATION_HANDLE, type ReportOutcome } from "@/lib/moderation";
import type { Failure } from "./error-line";

/** One result line. `failed` marks a line about something that failed. */
export interface Line extends Failure {
  failed?: boolean;
}

/** Lines for the access and file-copy options, if chosen. `place` is what moderation was given access to. */
export function optionLines(o: ReportOutcome, told: boolean, place: "chat" | "folder"): Line[] {
  const out: Line[] = [];
  if (o.access) {
    out.push(
      !o.access.ok
        ? { text: `Couldn't give ${MODERATION_HANDLE} access.`, detail: o.access.detail, failed: true }
        : told
          ? { text: `${MODERATION_HANDLE} can now read this ${place}.` }
          : {
              text: `${MODERATION_HANDLE} can now read this ${place}, but couldn't be notified.`,
              detail: o.access.detail,
              failed: true,
            },
    );
  }
  if (o.files) {
    if (o.files.sent === o.files.of) {
      out.push({
        text: o.files.of === 1 ? "File copied." : `${o.files.of} files copied.`,
      });
    } else {
      out.push({ text: `Copied ${o.files.sent} of ${o.files.of} files.`, detail: o.files.detail, failed: true });
    }
  }
  return out;
}

/** Where the report went, or why it failed. */
export function resultLines(o: ReportOutcome): { text: string | null; failures: Failure[] } {
  if (!o.spacesComputer.ok) {
    return { text: null, failures: [{ text: "Couldn't send the report.", detail: o.spacesComputer.detail }] };
  }
  const failures: Failure[] = [];
  // The report was written to the moderation chat but the invite failed.
  // The chat window can resend it.
  if (!o.spacesComputer.told) {
    failures.push({
      text: `Couldn't notify the moderation account. Open your chat with ${MODERATION_HANDLE} to resend the invite.`,
      detail: o.spacesComputer.detail,
    });
  }
  return { text: `Reported to ${SITE_NAME}.`, failures };
}
