"use client";

/**
 * Report a message or a person from the chat window. Replaces the message
 * list, like the People view.
 */

import { useState } from "react";
import {
  copiesAllowed,
  MODERATION_HANDLE,
  report,
  REPORT_REASONS,
  type ReportedFile,
  type ReportInput,
  type ReportOptions,
  type ReportOutcome,
  type ReportReason,
} from "@/lib/moderation";
import { hideMessage, ignoreAccount } from "@/lib/spaces/preferences";
import { sendInvite } from "@/lib/spaces/live";
import { useQueryClient } from "@tanstack/react-query";
import { homeSpaceUri } from "@/lib/spaces/home";
import { MODERATION_DID, SITE_NAME } from "@/lib/site";
import { ErrorLine, failure, type Failure } from "./error-line";
import { optionLines, resultLines } from "./report-lines";
import { HostContactLine } from "./host-contact";
import { BackIcon } from "./icons";

/** The reported message. */
export interface ReportedMessage {
  uri: string;
  text: string;
  /** CIDs of the message's files. */
  blobCids: string[];
  /** The files, for when the reporter includes copies. */
  files: ReportedFile[];
}

export function ChatReport({
  did,
  space,
  group,
  owner,
  canWrite,
  canManage,
  canInvite,
  members,
  subject,
  message,
  nameFor,
  handleFor,
  transcript,
  unreadable,
  transcriptReady,
  onPickSubject,
  onBack,
  onFinish,
  onPrefsChanged,
  onMembersChanged,
}: {
  /** The signed-in account. */
  did: string;
  space: string;
  /** The chat has more than two people. */
  group: boolean;
  /** Whether the signed-in account started the chat (owns the space). */
  owner: boolean;
  canWrite: boolean;
  canManage: boolean;
  canInvite: boolean;
  /** Everyone in the chat except the signed-in account, for the group picker. */
  members: string[];
  /** The reported account. null until picked in a group. */
  subject: string | null;
  /** The reported message, or null for the whole chat. */
  message: ReportedMessage | null;
  nameFor: (did: string) => string;
  handleFor: (did: string) => string;
  /** The chat as text, for including in a whole-chat report. */
  transcript: () => string;
  /** Writers whose messages couldn't be read. The transcript is incomplete without them. */
  unreadable: string[];
  /** Messages are loaded and up to date, so the transcript is current. */
  transcriptReady: boolean;
  onPickSubject: (did: string) => void;
  onBack: () => void;
  /** Leave or end the chat, using the window's confirm step. */
  onFinish: (what: "leave" | "end") => void;
  /** Called when the preferences record changes (hide or block). */
  onPrefsChanged: () => void;
  /** Called when the member list changes (moderation added as a reader). */
  onMembersChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [note, setNote] = useState("");
  const [hide, setHide] = useState(true);
  // In a group you don't own, blocking doesn't affect this chat (only the
  // owner can remove people), so it starts unchecked.
  const [block, setBlock] = useState(!(group && !owner));
  /**
   * Including the text and files is on by default so moderators can act on
   * the report. Granting read access (owner only) is off by default,
   * because a new reader is visible to everyone in the chat, including the
   * reported person, who could delete messages first.
   */
  const [grantAccess, setGrantAccess] = useState(false);
  const [includeContent, setIncludeContent] = useState(true);
  /** Don't offer a whole-chat transcript that is missing messages or still loading. */
  const transcriptIncomplete = !message && (unreadable.length > 0 || !transcriptReady);
  const includeAllowed = includeContent && !transcriptIncomplete;
  /** File copies aren't sent for illegal or sexual content. The text still is. */
  const filesAllowed = reason === null || copiesAllowed(reason);
  /** Current step while sending. */
  const [step, setStep] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ReportOutcome | null>(null);
  /** Errors from hide or block. */
  const [asides, setAsides] = useState<Failure[]>([]);
  /** The sent report, for the email link. */
  const [sent, setSent] = useState<ReportInput | null>(null);
  /**
   * Resend the invite when access was granted but the invite failed. The
   * chat window's resend only covers writers who haven't joined, and a
   * reader never writes, so the retry is here.
   */
  const [retell, setRetell] = useState<"idle" | "sending" | "sent" | { failed: Failure }>("idle");
  const tellAgain = async () => {
    if (!canInvite) return;
    setRetell("sending");
    try {
      await sendInvite(did, MODERATION_DID, space);
      setRetell("sent");
    } catch (e) {
      setRetell({ failed: failure("Couldn't notify them.", e) });
    }
  };

  const busy = step !== null;
  const done = outcome !== null;
  /** The handle without @, or undefined if only the DID is known. */
  const plainHandle = (d: string) => {
    const h = handleFor(d);
    return h !== d ? h.replace(/^@/, "") : undefined;
  };

  const send = async () => {
    if (!canWrite || !subject || !reason || busy || done) return;
    const input: ReportInput = {
      reason,
      note,
      subject: { did: subject, ...(plainHandle(subject) ? { handle: plainHandle(subject) } : {}) },
      ...(message
        ? { message: { uri: message.uri, text: message.text, blobCids: message.blobCids } }
        : {}),
      space,
    };
    const options: ReportOptions = {
      ...(canManage && grantAccess ? { grantAccess: true } : {}),
      ...(includeAllowed
        ? {
            include: message
              ? { text: message.text, files: copiesAllowed(reason) ? message.files : [] }
              : { text: transcript(), files: [], keep: "end" as const },
          }
        : {}),
    };
    setAsides([]);
    setStep(canManage && grantAccess ? "giving moderation access to this chat" : `reporting to ${SITE_NAME}`);
    let out: ReportOutcome;
    try {
      out = await report(did, input, setStep, options);
    } catch (e) {
      // report() shouldn't throw, but if it does, don't leave the panel stuck
      // on a step with Back disabled.
      setStep(null);
      setAsides([failure("Couldn't send the report.", e)]);
      return;
    }
    if (out.access?.ok) onMembersChanged();
    // The report creates a chat in the home space, which the Chat list and
    // Drive read.
    const home = homeSpaceUri(did);
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-access" && q.queryKey[2] === home) ||
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
        q.queryKey[0] === "my-spaces",
    });
    const notes: Failure[] = [];
    if (message && hide) {
      setStep("hiding the message");
      try {
        await hideMessage(did, message.uri);
        onPrefsChanged();
      } catch (e) {
        notes.push(failure("Couldn't hide the message.", e));
      }
    }
    if (block) {
      setStep(`blocking ${nameFor(subject)}`);
      try {
        await ignoreAccount(did, subject);
        onPrefsChanged();
      } catch (e) {
        notes.push(failure(`Couldn't block ${nameFor(subject)}.`, e));
      }
    }
    setSent(out.input);
    setAsides(notes);
    setOutcome(out);
    setStep(null);
  };

  const label = "font-mono text-[10px] uppercase tracking-wider text-mut";
  const result = outcome ? resultLines(outcome) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-[38px] shrink-0 items-center gap-2 border-b border-line px-3">
        <button
          type="button"
          className="os-icon-btn"
          aria-label="Back to messages"
          disabled={busy}
          onClick={() => {
            if (!busy) onBack();
          }}
        >
          <BackIcon size={12} />
        </button>
        <span className="text-[12.5px] text-ink">Report</span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {group && !message && (
          <fieldset className="flex shrink-0 flex-col gap-1.5 border-b border-line px-4 pb-3 pt-3">
            <legend className={`${label} mb-1.5`}>who are you reporting</legend>
            {members.map((d) => (
              <label key={d} className="flex cursor-pointer items-start gap-2">
                <input
                  type="radio"
                  name="report-subject"
                  className="mt-0.5"
                  checked={subject === d}
                  disabled={busy || done}
                  onChange={() => onPickSubject(d)}
                />
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <span className="min-w-0 text-[12.5px] text-ink [overflow-wrap:anywhere]">{nameFor(d)}</span>
                  {nameFor(d) !== handleFor(d) && (
                    <span className="identifier min-w-0 text-[10.5px] text-faint">{handleFor(d)}</span>
                  )}
                </span>
              </label>
            ))}
          </fieldset>
        )}

        {/* who and what */}
        <div className="flex shrink-0 flex-col gap-1 border-b border-line px-4 pb-3 pt-3">
          <span className={label}>who</span>
          {subject ? (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="min-w-0 text-[13px] text-ink [overflow-wrap:anywhere]">{nameFor(subject)}</span>
              {nameFor(subject) !== handleFor(subject) && (
                <span className="identifier min-w-0 text-[10.5px] text-faint">{handleFor(subject)}</span>
              )}
            </div>
          ) : (
            <span className="text-[12.5px] text-mut">Pick someone.</span>
          )}
          <span className={`${label} mt-2`}>what</span>
          {message ? (
            <blockquote className="whitespace-pre-wrap border-l-2 border-line px-2 font-mono text-[10.5px] leading-snug text-mut [overflow-wrap:anywhere]">
              {message.text.trim() ||
                `a message with no text, ${message.blobCids.length} ${message.blobCids.length === 1 ? "file" : "files"}`}
            </blockquote>
          ) : (
            <span className="text-[12.5px] text-mut">the whole chat</span>
          )}
          <span className={`${label} mt-2`}>to</span>
          <span className="text-[12.5px] text-ink">{SITE_NAME}</span>
        </div>

        {/* why */}
        <fieldset className="flex shrink-0 flex-col gap-1.5 border-b border-line px-4 pb-3 pt-3">
          <legend className={`${label} mb-1.5`}>why</legend>
          {REPORT_REASONS.map((r) => (
            <label key={r.key} className="flex cursor-pointer items-center gap-2">
              <input
                type="radio"
                name="report-reason"
                checked={reason === r.key}
                disabled={busy || done}
                onChange={() => setReason(r.key)}
              />
              <span className="text-[12.5px] text-ink">{r.label}</span>
            </label>
          ))}
        </fieldset>

        {/* note */}
        <label className="flex shrink-0 flex-col gap-1 border-b border-line px-4 pb-2 pt-3">
          <span className={label}>note</span>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={busy || done}
            spellCheck
            rows={2}
            className="os-line-bare min-h-[44px] w-full resize-none py-1 text-[13px] leading-relaxed"
          />
        </label>

        {/* what will happen */}
        <div className="flex shrink-0 flex-col gap-2.5 border-b border-line px-4 pb-3 pt-3">
          <div className="flex flex-col gap-1">
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink">
              <input
                type="checkbox"
                checked={includeAllowed}
                disabled={busy || done || transcriptIncomplete}
                onChange={(e) => setIncludeContent(e.target.checked)}
                className="accent-accent"
              />
              {message
                ? message.files.length > 0 && filesAllowed
                  ? "include the message text and its files"
                  : "include the message text"
                : "include this chat's text"}
            </label>
            {transcriptIncomplete && (
              <p className="pl-5 font-mono text-[10px] leading-relaxed text-faint [overflow-wrap:anywhere]">
                {unreadable.length > 0
                  ? `Messages from ${unreadable.map(nameFor).join(", ")} couldn't be read.`
                  : "Loading messages."}
              </p>
            )}
          </div>
          {canManage && (
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink">
              <input
                type="checkbox"
                checked={grantAccess}
                disabled={busy || done}
                onChange={(e) => setGrantAccess(e.target.checked)}
                className="accent-accent"
              />
              let {MODERATION_HANDLE} read this chat
            </label>
          )}
          {message && (
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink">
              <input
                type="checkbox"
                checked={hide}
                disabled={busy || done}
                onChange={(e) => setHide(e.target.checked)}
                className="accent-accent"
              />
              hide this message
            </label>
          )}
          <div className="flex flex-col gap-1">
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink [overflow-wrap:anywhere]">
              <input
                type="checkbox"
                checked={block}
                disabled={busy || done || !subject}
                onChange={(e) => setBlock(e.target.checked)}
                className="accent-accent"
              />
              block {subject ? nameFor(subject) : "them"}
            </label>
          </div>
        </div>

        {/* the report failed to send */}
        {!outcome && asides.length > 0 && (
          <div className="flex shrink-0 flex-col gap-2 px-4 pb-3 pt-3">
            {asides.map((a) => (
              <ErrorLine key={a.text} text={a.text} detail={a.detail} />
            ))}
          </div>
        )}

        {/* the answer */}
        {outcome && result && (
          <div className="flex shrink-0 flex-col gap-2 px-4 pb-3 pt-3">
            {result.text && <p className="text-[12.5px] leading-relaxed text-ink">{result.text}</p>}
            {result.failures.map((f) => (
              <ErrorLine key={f.text} text={f.text} detail={f.detail} />
            ))}
            {optionLines(outcome, outcome.access?.ok === true && (outcome.access.told || retell === "sent"), "chat").map(
              (a) =>
                a.failed ? (
                  <ErrorLine key={a.text} text={a.text} detail={a.detail} />
                ) : (
                  <p key={a.text} className="text-[12px] leading-relaxed text-mut [overflow-wrap:anywhere]">
                    {a.text}
                  </p>
                ),
            )}
            {outcome.access?.ok && !outcome.access.told && retell !== "sent" && (
              <div className="flex flex-col gap-1 text-[12px] leading-relaxed text-mut">
                <span>
                  <button
                    type="button"
                    className="os-link cursor-pointer"
                    disabled={!canInvite || retell === "sending"}
                    onClick={() => void tellAgain()}
                  >
                    {retell === "sending" ? "notifying" : "notify again"}
                  </button>
                </span>
                {typeof retell === "object" && (
                  <ErrorLine text={retell.failed.text} detail={retell.failed.detail} />
                )}
              </div>
            )}
            {asides.map((a) => (
              <ErrorLine key={a.text} text={a.text} detail={a.detail} />
            ))}
            {subject && sent && <HostContactLine subject={subject} sent={sent} />}
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <button type="button" className="os-btn-quiet" disabled={!canWrite || (owner && !canManage)} onClick={() => onFinish(owner ? "end" : "leave")}>
                {owner ? "end this chat" : "leave this chat"}
              </button>
              <button type="button" className="os-btn-quiet" onClick={onBack}>
                back to messages
              </button>
            </div>
          </div>
        )}
      </div>

      {!outcome && (
        <div className="flex shrink-0 items-center gap-3 border-t border-line px-4 py-2">
          {!canWrite && <span className="font-mono text-[10px] text-faint">Read only</span>}
          {step && <span className="min-w-0 font-mono text-[10px] text-faint [overflow-wrap:anywhere]">{step}</span>}
          <span className="flex-1" />
          <button
            type="button"
            className="os-btn"
            disabled={!canWrite || busy || !subject || !reason}
            onClick={() => void send()}
          >
            send report
          </button>
        </div>
      )}
    </div>
  );
}
