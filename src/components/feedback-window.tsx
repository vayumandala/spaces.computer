"use client";

/**
 * Feedback form that starts a chat with feedback.spaces.computer. The
 * sender owns the chat, so it appears in Chat, replies arrive there, and
 * ending it deletes it. The form builds the first message from what
 * happened, what was expected, screenshots, and a details block about this
 * computer that is shown in full before sending.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { useLiveStatus } from "@/stores/live-status";
import { useWindows, type OsWin } from "@/stores/windows";
import { collectDetails, sendFeedback } from "@/lib/feedback";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from "@/lib/spaces/chat";
import { formatBytes } from "@/lib/spaces/files";
import { homeSpaceUri } from "@/lib/spaces/home";
import { sessionCanWrite } from "@/lib/spaces/scopes";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { ErrorLine, failure, type Failure } from "./error-line";
import { ChatIcon, CloseIcon } from "./icons";

/** A pending screenshot and its thumbnail URL. */
interface Shot {
  id: number;
  file: File;
  url: string;
}

const isImage = (f: File) => f.type.startsWith("image/");

/** The current theme, from the user's choice or the system setting. */
function currentTheme(): "light" | "dark" | "system" {
  if (typeof document === "undefined") return "system";
  const t = document.documentElement.dataset.theme;
  return t === "light" || t === "dark" ? t : "system";
}

export function FeedbackWindow({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  const close = useWindows((s) => s.close);
  const openChat = useWindows((s) => s.openChat);
  /** Open window kinds as one string, so moving or resizing doesn't re-render. */
  const kindsKey = useWindows((s) => s.wins.map((w) => w.kind).sort().join(","));
  const live = useLiveStatus();
  const queryClient = useQueryClient();
  const ui = useUi();

  const [happened, setHappened] = useState("");
  const [expected, setExpected] = useState("");
  const [shots, setShots] = useState<Shot[]>([]);
  const [includeDetails, setIncludeDetails] = useState(true);
  /** Current step while sending. */
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<Failure | null>(null);
  const [shotError, setShotError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);

  // ---- the details block ---------------------------------------------------
  // Recomputed when the viewport, theme, open windows or live stream change.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((t) => t + 1);
    window.addEventListener("resize", bump);
    const observer = new MutationObserver(bump);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      window.removeEventListener("resize", bump);
      observer.disconnect();
    };
  }, []);
  const details = useMemo(
    () =>
      collectDetails({
        session: session ? { did: session.did, handle: session.handle } : null,
        liveState: live.state,
        liveDetail: live.detail,
        windowKinds: kindsKey ? kindsKey.split(",") : [],
        theme: currentTheme(),
      }),
    // tick covers the viewport and theme, which are read inside.
    [session?.did, session?.handle, live.state, live.detail, kindsKey, tick],
  );

  // ---- screenshots -----------------------------------------------------------
  /** Current list, for handlers that run between renders. */
  const shotsRef = useRef<Shot[]>([]);
  const setShotList = useCallback((next: Shot[]) => {
    shotsRef.current = next;
    setShots(next);
  }, []);

  /** Adds picked, pasted or dropped files. Shows the first rejection as the error. */
  const addFiles = useCallback(
    (incoming: File[]) => {
      const next = [...shotsRef.current];
      let refused: string | null = null;
      for (const file of incoming) {
        if (!isImage(file)) {
          refused ??= `${file.name || "That file"} is not an image.`;
          continue;
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          refused ??= `${file.name || "That file"} is over ${formatBytes(MAX_ATTACHMENT_BYTES)}.`;
          continue;
        }
        if (next.length >= MAX_ATTACHMENTS) {
          refused ??= `Up to ${MAX_ATTACHMENTS} screenshots.`;
          break;
        }
        next.push({ id: nextId.current++, file, url: URL.createObjectURL(file) });
      }
      setShotError(refused);
      setShotList(next);
    },
    [setShotList],
  );

  const removeShot = (id: number) => {
    const gone = shotsRef.current.find((s) => s.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    setShotError(null);
    setShotList(shotsRef.current.filter((s) => s.id !== id));
  };

  // Revoke thumbnail URLs when the window closes.
  useEffect(
    () => () => {
      for (const s of shotsRef.current) URL.revokeObjectURL(s.url);
    },
    [],
  );

  // While this is the front window, take pasted images regardless of focus,
  // unless the paste is into another window's field. Uses the capture
  // phase so the desktop's paste handler doesn't also add it as a file.
  useEffect(() => {
    if (!front || !session) return;
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length === 0) return;
      const t = e.target;
      if (t instanceof Element && t.closest(".os-window") && !rootRef.current?.contains(t)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      addFiles(files);
    };
    window.addEventListener("paste", onPaste, true);
    return () => window.removeEventListener("paste", onPaste, true);
  }, [front, session, addFiles]);

  const onDragOver = (e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDragOver(true);
  };
  const onDrop = (e: React.DragEvent) => {
    setDragOver(false);
    if (e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    addFiles(Array.from(e.dataTransfer.files));
  };

  // ---- sending -----------------------------------------------------------------
  // Feedback is a chat message, so a sign-in that can't write can't send it.
  const canSend = sessionCanWrite(session) && happened.trim().length > 0 && !sending;

  const send = async () => {
    if (!session || !canSend) return;
    setError(null);
    setSending("starting the chat");
    try {
      const { space, peer } = await sendFeedback(
        session.did,
        {
          happened,
          expected,
          details: includeDetails ? details : null,
          files: shots.map((s) => s.file),
        },
        setSending,
      );
      // The new chat is in the home space, which the Chat list reads.
      // Refresh access too, since this write may have created home.
      const home = homeSpaceUri(session.did);
      void queryClient.invalidateQueries({
        predicate: (q) =>
          (q.queryKey[0] === "space-access" && q.queryKey[2] === home) ||
          (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
          q.queryKey[0] === "my-spaces",
      });
      close(win.id);
      openChat(space, peer);
    } catch (e) {
      setError(failure("Couldn't send your feedback.", e));
      setSending(null);
    }
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send();
    }
  };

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
      label="Feedback"
      title={<span className="text-[12.5px] font-semibold text-ink">Send feedback</span>}
      level="app"
      icon={<ChatIcon size={13} />}
      onClose={() => close(win.id)}
    >
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to send feedback.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : (
        <div
          ref={rootRef}
          className={`flex min-h-0 flex-1 flex-col ${dragOver ? "ring-1 ring-inset ring-accent" : ""}`}
          onDragOver={onDragOver}
          onDragLeave={(e) => {
            if (!rootRef.current?.contains(e.relatedTarget as Node | null)) setDragOver(false);
          }}
          onDrop={onDrop}
          onKeyDown={onKey}
        >
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {/* what happened */}
            <label className="flex shrink-0 flex-col gap-1 border-b border-line px-4 pb-2 pt-3">
              <span className="font-mono text-[10px] uppercase tracking-wider text-mut">
                what happened
              </span>
              <textarea
                value={happened}
                onChange={(e) => setHappened(e.target.value)}
                disabled={!!sending}
                spellCheck
                autoFocus
                rows={4}
                className="os-line-bare min-h-[72px] w-full resize-none py-1 text-[13px] leading-relaxed"
              />
            </label>

            {/* what you expected */}
            <label className="flex shrink-0 flex-col gap-1 border-b border-line px-4 pb-2 pt-3">
              <span className="font-mono text-[10px] uppercase tracking-wider text-mut">
                what you expected
              </span>
              <textarea
                value={expected}
                onChange={(e) => setExpected(e.target.value)}
                disabled={!!sending}
                spellCheck
                rows={2}
                className="os-line-bare min-h-[44px] w-full resize-none py-1 text-[13px] leading-relaxed"
              />
            </label>

            {/* screenshots */}
            <div className="flex shrink-0 flex-col gap-2 border-b border-line px-4 pb-3 pt-3">
              <div className="flex items-center gap-3">
                <span className="font-mono text-[10px] uppercase tracking-wider text-mut">
                  screenshots
                </span>
                <span className="flex-1" />
                <button
                  type="button"
                  className="os-btn-quiet !py-1"
                  disabled={!!sending || shots.length >= MAX_ATTACHMENTS}
                  onClick={() => fileInput.current?.click()}
                >
                  add screenshot
                </button>
                <input
                  ref={fileInput}
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  aria-label="Add screenshots"
                  onChange={(e) => {
                    addFiles(Array.from(e.target.files ?? []));
                    e.target.value = "";
                  }}
                />
              </div>
              {shots.length > 0 && (
                <ul className="flex flex-wrap gap-2" aria-label="Screenshots to send">
                  {shots.map((s) => (
                    <li key={s.id} className="relative" title={s.file.name}>
                      <img
                        src={s.url}
                        alt={s.file.name}
                        className="size-14 rounded-md border border-line object-cover"
                      />
                      <button
                        type="button"
                        className="absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full border border-line bg-sheet text-mut hover:text-ink"
                        aria-label={`Remove ${s.file.name}`}
                        title="Remove"
                        disabled={!!sending}
                        onClick={() => removeShot(s.id)}
                      >
                        <CloseIcon size={9} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {shotError && (
                <p className="font-mono text-[10px] text-red [overflow-wrap:anywhere]">{shotError}</p>
              )}
            </div>

            {/* details about this computer */}
            <div className="flex shrink-0 flex-col gap-2 border-b border-line px-4 pb-3 pt-3">
              <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink">
                <input
                  type="checkbox"
                  checked={includeDetails}
                  disabled={!!sending}
                  onChange={(e) => setIncludeDetails(e.target.checked)}
                  className="accent-accent"
                />
                include details about this computer
              </label>
              <pre
                aria-label="Details that will be sent"
                className={`whitespace-pre-wrap font-mono text-[10px] leading-relaxed [overflow-wrap:anywhere] ${
                  includeDetails ? "text-mut" : "text-faint"
                }`}
              >
                {details}
              </pre>
            </div>
          </div>

          {/* footer */}
          <div className="flex shrink-0 flex-col gap-1.5 border-t border-line px-4 py-2">
            <div className="flex items-center gap-3">
              {sending && <span className="font-mono text-[10px] text-faint">{sending}</span>}
              <span className="flex-1" />
              <button type="button" className="os-btn" disabled={!canSend} onClick={() => void send()}>
                send
              </button>
            </div>
            {error && <ErrorLine text={error.text} detail={error.detail} />}
          </div>
        </div>
      )}
    </OsWindowFrame>
  );
}
