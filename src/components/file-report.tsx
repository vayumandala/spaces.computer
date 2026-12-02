"use client";

/**
 * Report a file in a shared folder. The report is a pointer (the account,
 * the folder, the file's URI and its blob) sent to the moderation account.
 * The reporter can also hide the file, block the account, and, if they own
 * the folder, remove the account from it.
 */

import { useState } from "react";
import {
  boundedCids,
  copiesAllowed,
  MODERATION_HANDLE,
  report,
  REPORT_REASONS,
  type ReportInput,
  type ReportOptions,
  type ReportOutcome,
  type ReportReason,
} from "@/lib/moderation";
import type { FolderFile } from "@/lib/spaces/folders";
import { FILE_COLLECTION } from "@/lib/spaces/home";
import { sendInvite } from "@/lib/spaces/live";
import { hideMessage, ignoreAccount } from "@/lib/spaces/preferences";
import { removePerson } from "@/lib/spaces/shared";
import { sessionCanWrite } from "@/lib/spaces/scopes";
import { formatSpaceRecordUri } from "@/lib/spaces/uri";
import { useActiveSession } from "@/stores/auth";
import { MODERATION_DID, SITE_NAME } from "@/lib/site";
import { ErrorLine, failure, type Failure } from "./error-line";
import { optionLines, resultLines } from "./report-lines";
import { HostContactLine } from "./host-contact";
import { Sheet } from "./share-sheet";

export function FileReport({
  did,
  space,
  owner,
  file,
  nameFor,
  handleFor,
  onClose,
  onDone,
}: {
  /** The signed-in account. */
  did: string;
  space: string;
  /** The folder owner. */
  owner: string;
  file: FolderFile;
  nameFor: (did: string) => string;
  handleFor: (did: string) => string;
  onClose: () => void;
  /** Called after sending, since members or preferences may have changed. */
  onDone: () => void;
}) {
  const mine = owner === did;
  const session = useActiveSession();
  /** A report is a chat with the moderation account, so it needs write access. */
  const canWrite = session?.did === did && sessionCanWrite(session);
  const subject = file.author;
  const uri = formatSpaceRecordUri(space, subject, FILE_COLLECTION, file.rkey);
  // The writer controls the CID field, so only include it if it is a valid
  // CID. Only a valid one can be checked against a copy.
  const blobCids = boundedCids([file.cid]);
  const copyable = blobCids[0] === file.cid;
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [note, setNote] = useState("");
  // The copy and hiding cover only this file, so they start checked.
  // Folder access for moderators and removing the uploader reach past it,
  // so they start unchecked, as in Chat.
  const [grantAccess, setGrantAccess] = useState(false);
  const [sendCopy, setSendCopy] = useState(true);
  const [hide, setHide] = useState(true);
  const [remove, setRemove] = useState(false);
  // Blocking only drops future invites and doesn't affect this folder, so
  // it starts unchecked.
  const [block, setBlock] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ReportOutcome | null>(null);
  const [sent, setSent] = useState<ReportInput | null>(null);
  const [asides, setAsides] = useState<Failure[]>([]);
  const [retell, setRetell] = useState<"idle" | "sending" | "sent" | { failed: Failure }>("idle");

  const busy = step !== null;
  const done = outcome !== null;
  /** Copies aren't offered for illegal or sexual content. */
  const copyOffered = copyable && (reason === null || copiesAllowed(reason));

  const send = async () => {
    if (!canWrite || !reason || busy || done) return;
    const handle = handleFor(subject);
    const input: ReportInput = {
      reason,
      note,
      subject: { did: subject, ...(handle !== subject ? { handle: handle.replace(/^@/, "") } : {}) },
      message: { uri, blobCids },
      space,
    };
    const options: ReportOptions = {
      ...(mine ? { grantAccess } : {}),
      ...(sendCopy && copyable && copiesAllowed(reason)
        ? {
            include: {
              text: "",
              files: [
                {
                  author: subject,
                  file: { $type: "blob", ref: { $link: file.cid }, mimeType: file.mimeType, size: file.size },
                  name: file.name,
                },
              ],
            },
          }
        : {}),
    };
    setAsides([]);
    setStep(mine && grantAccess ? "giving moderation access to this folder" : `reporting to ${SITE_NAME}`);
    let out: ReportOutcome;
    try {
      out = await report(did, input, setStep, options);
    } catch (e) {
      setStep(null);
      setAsides([failure("Couldn't send the report.", e)]);
      return;
    }
    const name = nameFor(subject);
    const notes: Failure[] = [];
    if (hide) {
      setStep("hiding the file");
      try {
        await hideMessage(did, uri);
      } catch (e) {
        notes.push(failure("Couldn't hide the file.", e));
      }
    }
    // Remove after reporting, because the copy is read through the folder
    // and their files stop being served once they're removed.
    if (mine && remove) {
      setStep(`removing ${name}`);
      try {
        await removePerson(did, space, subject);
      } catch (e) {
        notes.push(failure(`Couldn't remove ${name}.`, e));
      }
    }
    if (block) {
      setStep(`blocking ${name}`);
      try {
        await ignoreAccount(did, subject);
      } catch (e) {
        notes.push(failure(`Couldn't block ${name}.`, e));
      }
    }
    setSent(out.input);
    setAsides(notes);
    setOutcome(out);
    setStep(null);
    onDone();
  };

  const tellAgain = async () => {
    setRetell("sending");
    try {
      await sendInvite(did, MODERATION_DID, space);
      setRetell("sent");
    } catch (e) {
      setRetell({ failed: failure("Couldn't notify them.", e) });
    }
  };

  const label = "font-mono text-[10px] uppercase tracking-wider text-mut";
  const result = outcome ? resultLines(outcome) : null;

  return (
    <Sheet label="Report" busy={busy} onClose={onClose}>
      <div className="flex flex-col gap-1">
        <span className={label}>who</span>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="min-w-0 text-[13px] text-ink [overflow-wrap:anywhere]">{nameFor(subject)}</span>
          {nameFor(subject) !== handleFor(subject) && (
            <span className="identifier min-w-0 text-[10.5px] text-faint">{handleFor(subject)}</span>
          )}
        </div>
        <span className={`${label} mt-2`}>what</span>
        <span className="min-w-0 text-[12.5px] text-ink [overflow-wrap:anywhere]">{file.name}</span>
        <span className={`${label} mt-2`}>to</span>
        <span className="text-[12.5px] text-ink">{SITE_NAME}</span>
      </div>

      <fieldset className="flex flex-col gap-1.5">
        <legend className={`${label} mb-1.5`}>why</legend>
        {REPORT_REASONS.map((r) => (
          <label key={r.key} className="flex cursor-pointer items-center gap-2">
            <input
              type="radio"
              name="file-report-reason"
              checked={reason === r.key}
              disabled={busy || done}
              onChange={() => setReason(r.key)}
            />
            <span className="text-[12.5px] text-ink">{r.label}</span>
          </label>
        ))}
      </fieldset>

      <label className="flex flex-col gap-1">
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

      <div className="flex flex-col gap-2.5">
        {mine && (
          <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink">
            <input
              type="checkbox"
              checked={grantAccess}
              disabled={busy || done}
              onChange={(e) => setGrantAccess(e.target.checked)}
              className="accent-accent"
            />
            let {MODERATION_HANDLE} read this folder
          </label>
        )}
        {copyOffered && (
          <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink">
            <input
              type="checkbox"
              checked={sendCopy}
              disabled={busy || done}
              onChange={(e) => setSendCopy(e.target.checked)}
              className="accent-accent"
            />
            include a copy of the file
          </label>
        )}
        <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink">
          <input
            type="checkbox"
            checked={hide}
            disabled={busy || done}
            onChange={(e) => setHide(e.target.checked)}
            className="accent-accent"
          />
          hide this file
        </label>
        {mine && (
          <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink [overflow-wrap:anywhere]">
            <input
              type="checkbox"
              checked={remove}
              disabled={busy || done}
              onChange={(e) => setRemove(e.target.checked)}
              className="accent-accent"
            />
            remove {nameFor(subject)} from this folder
          </label>
        )}
        <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink [overflow-wrap:anywhere]">
          <input
            type="checkbox"
            checked={block}
            disabled={busy || done}
            onChange={(e) => setBlock(e.target.checked)}
            className="accent-accent"
          />
          block {nameFor(subject)}
        </label>
      </div>

      {!outcome && asides.length > 0 && asides.map((a) => <ErrorLine key={a.text} text={a.text} detail={a.detail} />)}

      {outcome && result && (
        <div className="flex flex-col gap-2">
          {result.text && <p className="text-[12.5px] leading-relaxed text-ink">{result.text}</p>}
          {result.failures.map((f) => (
            <ErrorLine key={f.text} text={f.text} detail={f.detail} />
          ))}
          {optionLines(outcome, outcome.access?.ok === true && (outcome.access.told || retell === "sent"), "folder").map(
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
                  disabled={retell === "sending"}
                  onClick={() => void tellAgain()}
                >
                  {retell === "sending" ? "notifying" : "notify again"}
                </button>
              </span>
              {typeof retell === "object" && <ErrorLine text={retell.failed.text} detail={retell.failed.detail} />}
            </div>
          )}
          {asides.map((a) => (
            <ErrorLine key={a.text} text={a.text} detail={a.detail} />
          ))}
          {sent && <HostContactLine subject={subject} sent={sent} />}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {!canWrite && !done && <span className="font-mono text-[10px] text-faint">Read only</span>}
        {step && <span className="min-w-0 font-mono text-[10px] text-faint [overflow-wrap:anywhere]">{step}</span>}
        <span className="flex-1" />
        {done ? (
          <button type="button" className="os-btn" onClick={onClose}>
            done
          </button>
        ) : (
          <button type="button" className="os-btn" disabled={!canWrite || busy || !reason} onClick={() => void send()}>
            send report
          </button>
        )}
      </div>
    </Sheet>
  );
}
