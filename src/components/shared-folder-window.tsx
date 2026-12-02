"use client";

/**
 * A shared folder showing files added by its members, newest first. Each
 * file is stored in the repo of the person who added it, so only they can
 * delete it. The owner manages members from People. Files open in the file
 * window, and other people's files can be reported.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { useWindows, type OsWin } from "@/stores/windows";
import { useSpaceAccess, useSpaceContents, wasRead } from "@/lib/hooks/use-spaces";
import { filesFromDrop, formatBytes, hostBlobLimit, MAX_FILES } from "@/lib/spaces/files";
import {
  addFolderFile,
  folderRefusal,
  lastMyFolderRecords,
  myFolderRecordsQuery,
  readFolderFiles,
  removeFolderFile,
  type FolderFile,
} from "@/lib/spaces/folders";
import { FILE_COLLECTION } from "@/lib/spaces/home";
import { isHidden, usePreferences } from "@/lib/spaces/preferences";
import { interpretMintFailure } from "@/lib/spaces/client";
import { canUploadBlobs, sessionCanManage, sessionCanWrite } from "@/lib/spaces/scopes";
import { afterSharedGone, endShared, leaveShared, nameFromRecords, sharedSpaceOf, startAdding, useMounts } from "@/lib/spaces/shared";
import { relativeTime } from "@/lib/spaces/tid";
import { formatSpaceRecordUri } from "@/lib/spaces/uri";
import { ErrorLine, failure, type Failure } from "./error-line";
import { FileReport } from "./file-report";
import { OsWindowFrame } from "./os-window";
import { atprotoAtUrl } from "./registry";
import { SharedPeopleSheet, usePersonNames } from "./share-sheet";

export function SharedFolderWindow({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  const did = session?.did ?? "";
  const close = useWindows((s) => s.close);
  const openFile = useWindows((s) => s.openFile);
  const queryClient = useQueryClient();
  const space = win.spaceUri;
  const owner = sharedSpaceOf(space)?.authority ?? "";
  const mine = !!did && owner === did;

  const access = useSpaceAccess(space);
  const contents = useSpaceContents(space, access.data);
  const { mounts, refresh: refreshMounts } = useMounts("folder");
  const mount = mounts.find((m) => m.space === space);
  const records = useMemo(() => contents.data?.records ?? [], [contents.data]);
  const name = nameFromRecords(records, owner) ?? mount?.name ?? win.title ?? "Shared folder";
  const ready = access.data?.state === "ready" ? access.data : null;
  const myRepo = ready?.repos.find((r) => r.did === did);
  const listedMe = !!myRepo;
  const readMe = !!contents.data && wasRead(contents.data, did);
  // The folder read caps the number of writers and drops the least recent,
  // which may include me, and it can also fail for my repo. In either case,
  // read my files from my own repo with my session.
  const apartWanted = !!did && listedMe && !!contents.data && !contents.isError && !readMe;
  const mineApart = useQuery(myFolderRecordsQuery(did, space, myRepo?.repoRev ?? null, apartWanted));
  // Use the last good read until a fresh one arrives, or if it fails (shown
  // under the error line).
  const apart = apartWanted ? (mineApart.data ?? lastMyFolderRecords(queryClient, did, space) ?? undefined) : undefined;
  /**
   * My separate file read is in progress, either the first time or again
   * after a write (showing the last read meanwhile).
   */
  const apartPending = apartWanted && (mineApart.isPending || mineApart.isPlaceholderData);
  /** My separate file read failed, so my files are unknown, not empty. */
  const apartFailed = apartWanted && mineApart.isError;
  const files = useMemo(
    () => readFolderFiles(apart ? [...records, ...apart] : records, Date.now(), did),
    [records, apart, did],
  );
  // The caps count my files, so adding waits until they are known: read in
  // the folder read or separately, or I'm not a writer yet.
  const mineRead =
    !!ready &&
    !!contents.data &&
    !contents.isError &&
    (readMe || !listedMe || (apartWanted && !apartPending && mineApart.isSuccess));
  /** My files added since the last read, by key. Counted until a read includes them. */
  const recent = useRef(new Map<string, number>());
  useEffect(() => {
    for (const rkey of recent.current.keys()) {
      if (files.some((f) => f.author === did && f.rkey === rkey)) recent.current.delete(rkey);
    }
  }, [files, did]);
  // Skip my repo's failure when it's read separately, since that has its own error.
  const failures = (contents.data?.failures ?? []).filter((f) => !(apartWanted && f.did === did));
  // My files are shown when read separately.
  const failedMe = !!contents.data?.failures.some((f) => f.did === did);
  const truncated = Math.max(0, (contents.data?.truncatedRepos ?? 0) - (apart && !failedMe ? 1 : 0));

  const people = useMemo(
    () => [...new Set([owner, ...files.map((f) => f.author), ...failures.map((f) => f.did)])].filter(Boolean),
    [owner, files, failures],
  );
  const { nameFor, handleFor } = usePersonNames(people);
  const who = (author: string) => (author === did ? "you" : nameFor(author));

  // Files hidden after a report are stored in preferences. "show" reveals
  // one while this window is open.
  const { prefs, refresh: refreshPrefs } = usePreferences();
  const [shown, setShown] = useState<Set<string>>(() => new Set());
  /** Files shown as a hidden note: hidden and not revealed this session. */
  const hiddenKeys = useMemo(() => {
    const out = new Set<string>();
    if (prefs.hiddenMessages.length === 0) return out;
    for (const f of files) {
      const key = `${f.author} ${f.rkey}`;
      if (shown.has(key)) continue;
      if (isHidden(prefs, formatSpaceRecordUri(space, f.author, FILE_COLLECTION, f.rkey))) out.add(key);
    }
    return out;
  }, [files, prefs, shown, space]);
  const reveal = (key: string) => setShown((s) => new Set(s).add(key));

  const [sheet, setSheet] = useState<"people" | { report: FolderFile } | null>(null);
  const [adding, setAdding] = useState<{ at: number; of: number } | null>(null);
  const [errors, setErrors] = useState<Failure[]>([]);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [askLeave, setAskLeave] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  const canWrite = sessionCanWrite(session);
  const canUpload = !!session && canUploadBlobs(session.grantedScopes);
  const canAdd = canWrite && mineRead && !adding && !leaving;
  const limit = useQuery({
    queryKey: ["host-blob-limit", did],
    enabled: !!did,
    staleTime: Infinity,
    queryFn: () => hostBlobLimit(did),
  });

  /** Refetches the folder's writers and files. */
  const refresh = () => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-access" && q.queryKey[2] === space) ||
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === space) ||
        (q.queryKey[0] === "shared-people" && q.queryKey[2] === space) ||
        (q.queryKey[0] === "folder-mine" && q.queryKey[2] === space),
    });
  };

  const add = async (incoming: File[], hadFolder: boolean) => {
    // Don't add while the folder is being deleted or left.
    if (!did || !canWrite || adding || leaving) return;
    const out: Failure[] = hadFolder ? [{ text: "Only files can be added." }] : [];
    if (!canUpload) {
      setErrors([...out, { text: "No upload permission. Sign out and sign in again." }]);
      return;
    }
    // Hold for the run so the folder can't be deleted or left from elsewhere meanwhile.
    let release: () => void;
    try {
      release = startAdding(space);
    } catch (e) {
      setErrors([...out, failure("Couldn't add files.", e)]);
      return;
    }
    // My files so far, including this run's, for the caps.
    const so: { size: number }[] = [...files.filter((f) => f.author === did), ...[...recent.current.values()].map((size) => ({ size }))];
    setErrors(out);
    try {
      for (const [i, file] of incoming.entries()) {
        setAdding({ at: i + 1, of: incoming.length });
        const refused = folderRefusal(so, file, limit.data ?? null);
        if (refused) {
          out.push({ text: refused });
          // At the file limit, the rest would fail the same way, so stop with one error.
          if (so.length >= MAX_FILES) break;
          continue;
        }
        try {
          const rkey = await addFolderFile(did, space, file);
          recent.current.set(rkey, file.size);
          so.push({ size: file.size });
        } catch (e) {
          out.push(failure(`Couldn't add ${file.name}.`, e));
          // If I lost access or the folder is gone, the rest would fail too.
          if (interpretMintFailure(e) !== "unknown") break;
        }
      }
    } finally {
      release();
    }
    setAdding(null);
    setErrors(out);
    // Refresh even if nothing was added, so removal from the folder shows.
    refresh();
  };

  const remove = async (file: FolderFile) => {
    if (!canWrite || file.author !== did || deleting) return;
    setDeleting(file.rkey);
    setErrors([]);
    try {
      await removeFolderFile(did, space, file.rkey);
      recent.current.delete(file.rkey);
      setConfirm(null);
      refresh();
    } catch (e) {
      setErrors([failure(`Couldn't delete ${file.name}.`, e)]);
    } finally {
      setDeleting(null);
    }
  };

  /** Owned and readable, so the action deletes it for everyone instead of leaving. */
  const ends = mine && !!ready;
  const canLeaveOrDelete = canWrite && (!ends || sessionCanManage(session));
  /** Deletes the folder for everyone, or leaves it and deletes my files in it. */
  const leave = async () => {
    if (!canLeaveOrDelete || leaving || adding) return;
    setLeaving(true);
    setErrors([]);
    try {
      if (ends) await endShared(did, space);
      else await leaveShared(did, space);
      refreshMounts();
      afterSharedGone(did, space, queryClient);
    } catch (e) {
      setErrors([failure(ends ? "Couldn't delete this folder." : "Couldn't leave this folder.", e)]);
      setLeaving(false);
    }
  };

  const state = access.data?.state;
  const closed = state === "denied" || state === "absent";

  /** Confirm before deleting or leaving. Same wording as the People sheet. */
  const askingLeave = (
    <span className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
      <span className="text-red">{ends ? "delete this folder for everyone?" : "leave? Everything you added is deleted."}</span>
      <button
        type="button"
        className="os-btn-danger !py-1"
        disabled={!canLeaveOrDelete || leaving || !!adding}
        onClick={() => void leave()}
      >
        {leaving ? (ends ? "deleting" : "leaving") : "yes"}
      </button>
      <button
        type="button"
        className="os-btn-quiet !py-1"
        disabled={leaving}
        onClick={() => setAskLeave(false)}
      >
        no
      </button>
    </span>
  );

  const title = (
    <>
      <span className="min-w-0 text-[12.5px] font-semibold text-ink [overflow-wrap:anywhere]">{name}</span>
      {!mine && owner && (
        <span className="min-w-0 text-[11px] text-mut [overflow-wrap:anywhere]">{nameFor(owner)}</span>
      )}
      <div className="flex-1" />
      {ready && (
        <>
          <button
            type="button"
            className="os-btn-quiet"
            disabled={!canAdd}
            onClick={() => picker.current?.click()}
          >
            {adding ? `adding ${adding.at} of ${adding.of}` : "add files"}
          </button>
          <button type="button" className="os-btn-quiet" disabled={!did} onClick={() => setSheet("people")}>
            people
          </button>
          {askLeave ? (
            askingLeave
          ) : (
            <button type="button" className="os-btn-quiet" disabled={!canLeaveOrDelete || !!adding} onClick={() => setAskLeave(true)}>
              {mine ? "delete" : "leave"}
            </button>
          )}
        </>
      )}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (picked.length > 0) void add(picked, false);
        }}
      />
    </>
  );

  return (
    <OsWindowFrame
      id={win.id}
      x={win.x}
      y={win.y}
      z={win.z}
      front={front}
      width={win.w}
      height={win.h}
      max={win.max}
      label={`Shared folder ${name}`}
      title={title}
      uri={{ value: space, href: atprotoAtUrl(space) }}
      onClose={() => close(win.id)}
    >
      <div
        className="relative flex min-h-0 flex-1 flex-col"
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = canAdd ? "copy" : "none";
          if (canAdd) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setOver(false);
          if (!canAdd) return;
          const { files: dropped, hadFolder } = filesFromDrop(e.dataTransfer);
          if (dropped.length > 0 || hadFolder) void add(dropped, hadFolder);
        }}
      >
        <div className={`flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-3 ${over ? "bg-accent/5" : ""}`}>
          {access.isPending && <div className="h-24 animate-pulse rounded-lg bg-panel" />}
          {access.data?.state === "error" && (
            <ErrorLine
              {...failure("Couldn't open this folder.", access.data.error)}
              onRetry={() => void access.refetch()}
            />
          )}
          {(state === "unsupported" || state === "no-session") && (
            <p className="text-[13px] text-mut">Couldn&apos;t open this folder.</p>
          )}
          {closed && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <p className="text-[13px] text-mut">
                {state === "absent" ? "This folder is gone." : "You're not in this folder."}
              </p>
              {mount &&
                (askLeave ? (
                  askingLeave
                ) : (
                  <button type="button" className="os-btn-quiet" disabled={!canLeaveOrDelete} onClick={() => setAskLeave(true)}>
                    leave
                  </button>
                ))}
            </div>
          )}

          {errors.map((e, i) => (
            <ErrorLine key={`${i} ${e.text}`} text={e.text} detail={e.detail} />
          ))}
          {/* Contents show the last read, but nothing once access is lost or the folder is gone. */}
          {ready && (
            <>
              {contents.isError && (
                <ErrorLine
                  {...failure("Couldn't read the files.", contents.error)}
                  onRetry={() => void contents.refetch()}
                />
              )}
              {failures.length > 0 && (
                <ErrorLine
                  text={
                    failures.length === 1
                      ? `Couldn't read ${nameFor(failures[0].did)}'s files.`
                      : `Couldn't read ${failures.length} people's files.`
                  }
                  detail={failures.map((f) => `${nameFor(f.did)}: ${f.message}`).join("\n")}
                  onRetry={() => void contents.refetch()}
                />
              )}
              {apartFailed && (
                <ErrorLine
                  {...failure("Couldn't read your files here.", mineApart.error)}
                  onRetry={() => void mineApart.refetch()}
                />
              )}
              {truncated > 0 && (
                <p className="text-[12px] text-mut">
                  Files from {truncated} more {truncated === 1 ? "person" : "people"} aren&apos;t shown.
                </p>
              )}

              {(contents.isPending || (apartPending && files.length === 0)) && (
                <div className="h-24 animate-pulse rounded-lg bg-panel" />
              )}
              {contents.data &&
                !contents.isError &&
                !apartPending &&
                !apartFailed &&
                files.length === 0 &&
                failures.length === 0 && <p className="text-[13px] text-mut">No files.</p>}

              {files.length > 0 && (
                <ul className="flex flex-col">
                  {files.map((f) => {
                    const key = `${f.author} ${f.rkey}`;
                    if (hiddenKeys.has(key)) {
                      return (
                        <li
                          key={key}
                          className="flex flex-wrap items-center gap-2 border-b border-line/60 py-2 font-mono text-[10px] text-faint last:border-0"
                        >
                          <span>You hid this file.</span>
                          <button type="button" className="os-link cursor-pointer" onClick={() => reveal(key)}>
                            show
                          </button>
                        </li>
                      );
                    }
                    const when = f.createdAt ? new Date(f.createdAt) : null;
                    const own = f.author === did;
                    return (
                      <li
                        key={key}
                        className="flex flex-wrap items-start gap-x-3 gap-y-1 border-b border-line/60 py-2 last:border-0"
                      >
                        <div className="min-w-[10rem] flex-1">
                          <button
                            type="button"
                            className="os-link cursor-pointer text-left text-[13px] text-ink [overflow-wrap:anywhere]"
                            onClick={() => openFile(space, f.author, f.rkey, f.name)}
                          >
                            {f.name}
                          </button>
                          <p className="text-[11px] text-mut [overflow-wrap:anywhere]">
                            {who(f.author)} · {formatBytes(f.size)}
                            {when && Number.isFinite(when.getTime()) ? ` · ${relativeTime(when)}` : ""}
                          </p>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                          {own && confirm === f.rkey ? (
                            <>
                              <span className="text-[12px] text-ink">Delete this file?</span>
                              <button
                                type="button"
                                className="os-btn-quiet"
                                disabled={!canWrite || !!deleting}
                                onClick={() => void remove(f)}
                              >
                                {deleting === f.rkey ? "deleting" : "delete"}
                              </button>
                              <button
                                type="button"
                                className="os-btn-quiet"
                                disabled={deleting === f.rkey}
                                onClick={() => setConfirm(null)}
                              >
                                cancel
                              </button>
                            </>
                          ) : own ? (
                            <button type="button" className="os-btn-quiet" disabled={!canWrite || !!deleting} onClick={() => setConfirm(f.rkey)}>
                              delete
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="os-btn-quiet"
                              disabled={!did}
                              onClick={() => setSheet({ report: f })}
                            >
                              report
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>

        {sheet === "people" && ready && did && (
          <SharedPeopleSheet
            did={did}
            kind="folder"
            space={space}
            owner={owner}
            name={name}
            onClose={() => setSheet(null)}
            onGone={() => {
              setSheet(null);
              refreshMounts();
              afterSharedGone(did, space, queryClient);
            }}
            onChanged={refresh}
          />
        )}
        {sheet && typeof sheet === "object" && did && (
          <FileReport
            did={did}
            space={space}
            owner={owner}
            file={sheet.report}
            nameFor={nameFor}
            handleFor={handleFor}
            onClose={() => setSheet(null)}
            onDone={() => {
              refresh();
              refreshPrefs();
            }}
          />
        )}
      </div>
    </OsWindowFrame>
  );
}
