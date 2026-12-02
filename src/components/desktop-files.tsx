"use client";

/**
 * Files on the desktop. Each icon is a computer.spaces.file record in the
 * home space, and the bytes are a blob in the owner's repo. Drop or paste
 * to add files. Size limits are checked before uploading.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { useSpaceAccess, useSpaceContents } from "@/lib/hooks/use-spaces";
import { useWindows } from "@/stores/windows";
import { getBlob } from "@/lib/spaces/client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { FILE_COLLECTION, homeSpaceUri } from "@/lib/spaces/home";
import { blobKey, blobUrlGeneration, cachedBlobUrl, keepBlobUrl, makeBlobUrl, retainBlobUrl, releaseBlobUrl } from "@/lib/spaces/blob-url";
import { isPicture } from "@/lib/spaces/blobs";
import { canUploadBlobs } from "@/lib/spaces/scopes";
import type { SpaceCredential } from "@/lib/spaces/credential";
import {
  addDesktopFile,
  filesFromDrop,
  formatBytes,
  hostBlobLimit,
  moveDesktopFile,
  readDesktopFiles,
  refuseReason,
  removeDesktopFile,
  type DesktopFile,
} from "@/lib/spaces/files";
import { formatSpaceRecordUri } from "@/lib/spaces/uri";
import { atprotoAtUrl, opensOnSingleClick } from "./registry";
import { ErrorLine, failure, type Failure } from "./error-line";
import { copyText, useCtxMenu } from "./context-menu";
import { FileIcon } from "./icons";
import { ICON_H, NARROW, phoneFilesTop } from "./desktop-layout";

/** Asks the desktop files layer to open its file chooser. */
export const CHOOSE_FILES_EVENT = "os:choose-files";

/** File icons are narrower than app icons but the same height. */
const ICON_W = 104;

/**
 * File icon height without the name: padding, thumbnail, two gaps and the
 * size line.
 */
const ICON_FRAME = 16 + 64 + 6 + 6 + 13.5;

/** Longest type label that fits in the thumbnail. Longer ones show "file". */
const KIND_FITS = 10;

/** Short type label for files without a thumbnail. */
function kindOf(file: { name: string; mimeType: string }): string {
  const ext = file.name.includes(".") ? file.name.split(".").pop() : null;
  if (ext && ext.length <= 4) return ext;
  const sub = file.mimeType.split("/")[1];
  return sub && sub.length <= KIND_FITS ? sub : "file";
}

/** Dedupe records, since a host can list one twice. */
function onePerKey(files: DesktopFile[]): DesktopFile[] {
  const seen = new Set<string>();
  return files.filter((f) => {
    if (seen.has(f.rkey)) return false;
    seen.add(f.rkey);
    return true;
  });
}

/** Images show a thumbnail. Other files show a page icon. */
function Thumb({
  space,
  did,
  file,
  credential,
}: {
  space: string;
  did: string;
  file: DesktopFile;
  credential: SpaceCredential;
}) {
  const isImage = isPicture(file.mimeType);
  const key = blobKey(did, file.cid);
  // Only retain the URL for image thumbnails. Retaining for other files
  // would pin blobs a window no longer needs.
  useEffect(() => {
    if (!isImage) return;
    retainBlobUrl(key);
    return () => releaseBlobUrl(key);
  }, [key, isImage]);
  // Same query key as BlobImage, so fetched blobs are shared.
  const url = useQuery({
    queryKey: ["blob", space, did, file.cid],
    enabled: isImage,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const since = blobUrlGeneration();
      const cached = cachedBlobUrl(key);
      if (cached) return cached;
      const identity = await resolveIdentity(did);
      if (!identity?.pds) throw new Error(`No PDS for ${did}`);
      const res = await getBlob(credential.fetch, identity.pds, {
        space,
        repo: did,
        cid: file.cid,
      });
      return keepBlobUrl(key, makeBlobUrl(await res.blob(), file.mimeType), since);
    },
  });

  if (isImage && url.data) {
    return (
      // overflow-hidden too, because not every engine clips an img to rounded corners.
      <span className="block h-16 w-16 overflow-hidden rounded-md border border-line bg-sheet/70">
        <img
          src={url.data}
          alt={file.alt ?? file.name}
          draggable={false}
          className="h-full w-full object-cover"
        />
      </span>
    );
  }
  return (
    <span className="flex h-16 w-16 flex-col items-center justify-center gap-0.5 rounded-md border border-line bg-sheet/70">
      <FileIcon size={22} className="text-blue/85" />
      <span className="font-mono text-[8px] uppercase text-faint">{kindOf(file)}</span>
    </span>
  );
}

export function DesktopFiles() {
  const session = useActiveSession();
  const did = session?.did ?? null;
  const space = did ? homeSpaceUri(did) : null;
  const access = useSpaceAccess(space);
  const contents = useSpaceContents(space, access.data);
  const queryClient = useQueryClient();
  const ctx = useCtxMenu();
  const openFile = useWindows((s) => s.openFile);

  const [layerEl, setLayerEl] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<Failure | null>(null);
  /** File awaiting delete confirmation. */
  const [askDelete, setAskDelete] = useState<DesktopFile | null>(null);
  const [drag, setDrag] = useState<{ rkey: string; dx: number; dy: number } | null>(null);
  const [local, setLocal] = useState<Record<string, { x: number; y: number }>>({});
  const [limit, setLimit] = useState<number | null>(null);

  const ready = access.data?.state === "ready" ? access.data : null;
  const files = did ? onePerKey(readDesktopFiles(contents.data?.records ?? [], did)) : [];
  const filesRef = useRef<DesktopFile[]>([]);
  useLayoutEffect(() => {
    filesRef.current = files;
  }, [files]);
  const canUpload = !!session && canUploadBlobs(session.grantedScopes);

  useEffect(() => {
    if (!did) return;
    void hostBlobLimit(did).then(setLimit);
  }, [did]);

  useEffect(() => {
    if (!layerEl) return;
    const measure = () => setSize({ w: layerEl.clientWidth, h: layerEl.clientHeight });
    const ro = new ResizeObserver(measure);
    ro.observe(layerEl);
    measure();
    return () => ro.disconnect();
  }, [layerEl]);

  /**
   * Rendered height of each icon. Full names can make an icon taller than
   * ICON_H, and keeping it on the desktop needs the real height.
   */
  const [heights, setHeights] = useState<Record<string, number>>({});
  const sizer = useRef<ResizeObserver | null>(null);
  const measureIcon = useCallback((el: HTMLButtonElement | null) => {
    if (!el) return;
    sizer.current ??= new ResizeObserver((seen) => {
      const drawn: Record<string, number> = {};
      for (const s of seen) {
        const node = s.target as HTMLElement;
        if (node.dataset.fileKey) drawn[node.dataset.fileKey] = node.offsetHeight;
      }
      setHeights((h) =>
        Object.entries(drawn).some(([k, px]) => h[k] !== px) ? { ...h, ...drawn } : h,
      );
    });
    const ro = sizer.current;
    ro.observe(el);
    return () => ro.unobserve(el);
  }, []);
  useEffect(() => () => sizer.current?.disconnect(), []);
  const heightOf = (rkey: string) => Math.max(ICON_H, heights[rkey] ?? 0);

  /**
   * Predicts an icon's height for a new file name by measuring it in a
   * hidden copy of the label, so a free spot can be found.
   */
  const heightFor = useCallback(
    (name: string) => {
      if (!layerEl) return ICON_H;
      const probe = document.createElement("span");
      probe.style.cssText = `position:absolute;visibility:hidden;width:${ICON_W - 16}px;font-size:11px;line-height:1.25;overflow-wrap:anywhere`;
      probe.textContent = name;
      layerEl.appendChild(probe);
      const label = probe.offsetHeight;
      probe.remove();
      return Math.max(ICON_H, Math.ceil(ICON_FRAME + label));
    },
    [layerEl],
  );

  // If home was just created or this is my first write to it, the writer
  // set is stale. Refresh access too, or the first record won't show.
  const written =
    access.data?.state === "ready" && access.data.repos.some((r) => r.did === session?.did);
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === space) ||
        q.queryKey[0] === "my-spaces" ||
        (!written && q.queryKey[0] === "space-access" && q.queryKey[2] === space),
    });
  }, [queryClient, space, written]);

  /**
   * Finds the nearest free spot to the drop point for an icon h tall.
   * Icons on the desktop are measured live, so moved volumes are respected
   * without the two layers sharing state. Icons placed earlier in the same
   * drop aren't rendered yet, so they're passed in as claimed spots.
   */
  const spotFor = useCallback(
    (
      desired: { x: number; y: number },
      claimed: { x: number; y: number; h: number }[],
      h: number,
    ) => {
      const el = layerEl;
      if (!el) return desired;
      const r = el.getBoundingClientRect();
      const boxes = Array.from(document.querySelectorAll("[data-desk-icon]")).map((n) => {
        const b = (n as HTMLElement).getBoundingClientRect();
        return { x: b.left - r.left, y: b.top - r.top, w: b.width, h: b.height };
      });
      for (const c of claimed) boxes.push({ x: c.x, y: c.y, w: ICON_W, h: c.h });
      const maxX = Math.max(0, r.width - ICON_W);
      // Keep tall icons clear of the bottom so they aren't later clamped
      // into the icon above.
      const maxY = Math.max(0, r.height - h);
      const taken = (x: number, y: number) =>
        boxes.some((q) => x < q.x + q.w && x + ICON_W > q.x && y < q.y + q.h && y + h > q.y);
      const from = { x: Math.min(desired.x, maxX), y: Math.min(desired.y, maxY) };
      for (let col = 0; col < 10; col++) {
        for (let row = 0; row < 10; row++) {
          const x = Math.min(from.x + col * (ICON_W + 8), maxX);
          const y = Math.min(from.y + row * (ICON_H + 8), maxY);
          if (!taken(x, y)) return { x, y };
        }
      }
      return from;
    },
    [layerEl],
  );

  const take = useCallback(
    async (incoming: File[], at: { x: number; y: number }, hadFolder: boolean) => {
      if (!did) return;
      setError(hadFolder ? { text: "Folders can't go on the desktop." } : null);
      if (!canUpload) {
        setError({ text: "No upload permission. Sign out and sign in again." });
        return;
      }
      const claimed: { x: number; y: number; h: number }[] = [];
      // Count files added earlier in this batch, since they aren't in the
      // space contents yet and a big drop could exceed the limits.
      const accepted: DesktopFile[] = [];
      for (const file of incoming) {
        // A file from this batch may already be in the refreshed list, so
        // don't count it twice.
        const known = filesRef.current;
        const stillPending = accepted.filter(
          (a) => !known.some((k) => k.name === a.name && k.size === a.size),
        );
        const refused = refuseReason([...known, ...stillPending], file, limit);
        if (refused) {
          setError({ text: refused });
          break;
        }
        setBusy(file.name);
        try {
          // Size the icon by the name as addDesktopFile stores it.
          const h = heightFor(file.name.slice(0, 128) || "file");
          const spot = spotFor(at, claimed, h);
          await addDesktopFile(did, file, spot);
          claimed.push({ ...spot, h });
          accepted.push({
            rkey: `pending:${accepted.length}`,
            name: file.name,
            alt: null,
            cid: "",
            mimeType: file.type || "application/octet-stream",
            size: file.size,
            x: null,
            y: null,
            value: {},
          });
          refresh();
        } catch (e) {
          setError(failure(`Couldn't upload ${file.name}.`, e));
          break;
        } finally {
          setBusy(null);
        }
      }
    },
    [canUpload, did, heightFor, limit, refresh, spotFor],
  );

  /** Pointer position relative to the desktop layer. */
  const pointIn = useCallback((clientX: number, clientY: number) => {
    const el = layerEl;
    if (!el) return { x: 40, y: 40 };
    const r = el.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(clientX - r.left - ICON_W / 2, r.width - ICON_W)),
      y: Math.max(0, Math.min(clientY - r.top - ICON_H / 2, r.height - ICON_H)),
    };
  }, [layerEl]);

  // Accept drops and pastes on the desktop but not inside windows, since
  // the composer has its own drop target.
  useEffect(() => {
    if (!did) return;
    const inWindow = (t: EventTarget | null) =>
      t instanceof HTMLElement && !!t.closest(".os-window");

    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer) return;
      if (!Array.from(e.dataTransfer.types).includes("Files")) return;
      // Always prevent default, or the browser navigates to the dropped
      // file. Only highlight outside windows, since only that area accepts it.
      e.preventDefault();
      if (!inWindow(e.target)) setDragOver(true);
    };
    const onDragLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) setDragOver(false);
    };
    const onDrop = (e: DragEvent) => {
      setDragOver(false);
      if (!e.dataTransfer) return;
      e.preventDefault();
      if (inWindow(e.target)) return;
      const { files: dropped, hadFolder } = filesFromDrop(e.dataTransfer);
      if (!dropped.length && !hadFolder) return;
      void take(dropped, pointIn(e.clientX, e.clientY), hadFolder);
    };
    const onPaste = (e: ClipboardEvent) => {
      const el = document.activeElement;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
      if (inWindow(e.target) || !e.clipboardData?.files.length) return;
      e.preventDefault();
      void take(Array.from(e.clipboardData.files), { x: 40, y: 40 }, false);
    };

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("paste", onPaste);
    };
  }, [did, pointIn, take]);

  // "Add files" in the desktop and Spaces menus opens the file chooser.
  const chooserRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onChoose = () => chooserRef.current?.click();
    window.addEventListener(CHOOSE_FILES_EVENT, onChoose);
    return () => window.removeEventListener(CHOOSE_FILES_EVENT, onChoose);
  }, []);
  /** Set by a drag that moved, so the click after it doesn't open the file. */
  const dragged = useRef(false);

  const open = (file: DesktopFile) => {
    if (!space || !did) return;
    openFile(space, did, file.rkey, file.name);
  };

  const remove = async (file: DesktopFile) => {
    if (!did) return;
    try {
      await removeDesktopFile(did, file.rkey);
      refresh();
    } catch (e) {
      setError(failure(`Couldn't delete ${file.name}.`, e));
    }
  };

  if (!did || !space) return null;

  const narrow = !!size.w && size.w < NARROW;

  // Clamp positions saved on a bigger screen into view.
  const place = (f: DesktopFile, i: number) => {
    const maxX = size.w ? Math.max(0, size.w - ICON_W) : Infinity;
    const maxY = size.h ? Math.max(0, size.h - heightOf(f.rkey)) : Infinity;
    // Below this width stored positions would all clamp to one edge and
    // overlap. Use a grid instead. The records keep their positions for
    // larger screens.
    if (narrow) {
      const perRow = Math.max(1, Math.floor((size.w - 12) / (ICON_W + 8)));
      return {
        x: 12 + (i % perRow) * (ICON_W + 8),
        y: phoneFilesTop(!!did, size.w) + Math.floor(i / perRow) * (ICON_H + 8),
      };
    }
    const fallbackX = 12 + (i % 4) * (ICON_W + 8);
    const fallbackY = 140 + Math.floor(i / 4) * (ICON_H + 8);
    const here = local[f.rkey];
    return {
      x: Math.min(Math.max(0, here?.x ?? f.x ?? fallbackX), maxX),
      y: Math.min(Math.max(0, here?.y ?? f.y ?? fallbackY), maxY),
    };
  };

  return (
    <div ref={setLayerEl} className="pointer-events-none absolute inset-0">
      <input
        ref={chooserRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const chosen = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (chosen.length) void take(chosen, { x: 40, y: 40 }, false);
        }}
      />
      {/* Narrow screens use a grid below the app icons, which scrolls
          with them. Absolute rows could overflow the desktop with no way to
          drag them back. Wide screens use the user's layout. */}
      <div
        className={
          narrow
            ? "pointer-events-auto absolute inset-x-0 flex flex-wrap content-start gap-1 px-2 pb-4"
            : "contents"
        }
        style={narrow ? { top: phoneFilesTop(!!did, size.w) } : undefined}
      >
      {files.map((f, i) => {
        const p = place(f, i);
        const moving = drag?.rkey === f.rkey;
        const uri = formatSpaceRecordUri(space, did, FILE_COLLECTION, f.rkey);
        return (
          <button
            key={f.rkey}
            ref={measureIcon}
            type="button"
            data-desk-icon=""
            data-file-key={f.rkey}
            style={
              narrow
                ? undefined
                : {
                    left: p.x,
                    top: p.y,
                    transform: moving
                      ? `translate(${drag.dx}px, ${drag.dy}px)`
                      : undefined,
                  }
            }
            /* A long name can overlap the icon below, so bring the icon
               forward on hover or focus. Windows still stay above it. */
            className={`pointer-events-auto flex w-[104px] flex-col items-center gap-1.5 rounded-lg p-2 text-center ${
              narrow ? "" : "absolute"
            } ${moving ? "z-10 opacity-80" : "hover:z-[1] hover:bg-hover focus-visible:z-[1]"}`}
            onClick={(e) => {
              // Keyboard activation is handled on key down.
              if (e.detail === 0) return;
              if (dragged.current) {
                dragged.current = false;
                return;
              }
              // A tap opens on touch, as app icons do.
              if (opensOnSingleClick(e.detail)) open(f);
            }}
            onDoubleClick={() => open(f)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              open(f);
            }}
            onContextMenu={(e) =>
              ctx.open(e, [
                { label: "Open", onSelect: () => open(f) },
                { label: "Copy at:// URI", onSelect: () => void copyText(uri) },
                { label: "Inspect in Taproot", href: atprotoAtUrl(uri) },
                {
                  label: "Delete",
                  sep: true,
                  danger: true,
                  onSelect: () => setAskDelete(f),
                },
              ])
            }
            draggable={false}
            onPointerDown={(e) => {
              // No dragging in the grid layout. It would snap back and save a
              // phone position to the record.
              if (e.button !== 0 || narrow) return;
              // Prevent a native image drag, which would swallow later pointermove events.
              e.preventDefault();
              const startX = e.clientX;
              const startY = e.clientY;
              const from = { x: p.x, y: p.y };
              let moved = false;
              const move = (ev: PointerEvent) => {
                const dx = ev.clientX - startX;
                const dy = ev.clientY - startY;
                if (!moved && Math.hypot(dx, dy) < 5) return;
                moved = true;
                dragged.current = true;
                setDrag({ rkey: f.rkey, dx, dy });
              };
              const target = e.currentTarget;
              const pointerId = e.pointerId;
              try {
                target.setPointerCapture(pointerId);
              } catch {
                // Capture can fail here. Window listeners still work.
              }
              const done = () => {
                window.removeEventListener("pointermove", move);
                window.removeEventListener("pointerup", up);
                window.removeEventListener("pointercancel", cancel);
                try {
                  target.releasePointerCapture(pointerId);
                } catch {
                  // Already released.
                }
                setDrag(null);
              };
              // The browser cancelled the pointer (e.g. a scroll). Put the
              // icon back without saving.
              const cancel = () => {
                done();
                dragged.current = false;
              };
              const up = (ev: PointerEvent) => {
                done();
                if (!moved) return;
                // The click that follows a drag lands after this, so clear the flag then.
                setTimeout(() => (dragged.current = false), 0);
                const maxX = size.w ? Math.max(0, size.w - ICON_W) : Infinity;
                const maxY = size.h ? Math.max(0, size.h - heightOf(f.rkey)) : Infinity;
                const x = Math.min(Math.max(0, from.x + ev.clientX - startX), maxX);
                const y = Math.min(Math.max(0, from.y + ev.clientY - startY), maxY);
                setLocal((l) => ({ ...l, [f.rkey]: { x, y } }));
                void moveDesktopFile(did, f, x, y)
                  .then(refresh)
                  .catch((err) => {
                    // Save failed. The icon returns to its saved position.
                    setLocal((l) => {
                      if (l[f.rkey]?.x !== x || l[f.rkey]?.y !== y) return l;
                      const next = { ...l };
                      delete next[f.rkey];
                      return next;
                    });
                    setError(failure(`Couldn't move ${f.name}.`, err));
                  });
              };
              window.addEventListener("pointermove", move);
              window.addEventListener("pointerup", up);
              window.addEventListener("pointercancel", cancel);
            }}
          >
            {ready ? (
              <Thumb space={space} did={did} file={f} credential={ready.credential} />
            ) : (
              <span className="h-14 w-14 rounded-md border border-line bg-sheet/70" />
            )}
            <span className="w-full text-[11px] leading-tight text-ink drop-shadow [overflow-wrap:anywhere]">
              {f.name}
            </span>
            <span className="font-mono text-[9px] text-faint">{formatBytes(f.size)}</span>
          </button>
        );
      })}
      </div>

      {dragOver && (
        <div className="pointer-events-none absolute inset-4 rounded-2xl border-2 border-dashed border-accent bg-accent-soft/30" />
      )}

      {(busy || error || askDelete) && (
        // w-max because at left-1/2 an auto width would stop at half the screen.
        // z-[1] keeps it above a raised icon but below windows.
        <div className="pointer-events-auto absolute bottom-16 left-1/2 z-[1] max-sm:fixed w-max max-w-[min(420px,calc(100%_-_2rem))] -translate-x-1/2 rounded-lg border border-line bg-sheet px-3 py-2 shadow-[var(--window-shadow)]">
          {busy && <p className="text-[12px] text-ink [overflow-wrap:anywhere]">Uploading {busy}…</p>}
          {askDelete && (
            <div className="flex flex-col gap-2">
              <p className="text-[12px] text-ink [overflow-wrap:anywhere]">Delete {askDelete.name}?</p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="os-btn-danger"
                  onClick={() => {
                    const file = askDelete;
                    setAskDelete(null);
                    void remove(file);
                  }}
                >
                  Delete
                </button>
                <button type="button" className="os-btn-quiet" onClick={() => setAskDelete(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {error && (
            <div className="flex items-baseline gap-2">
              <ErrorLine text={error.text} detail={error.detail} className="min-w-0 flex-1" />
              <button
                type="button"
                className="os-link shrink-0 cursor-pointer font-mono text-[10.5px]"
                onClick={() => setError(null)}
              >
                dismiss
              </button>
            </div>
          )}
        </div>
      )}
      {ctx.element}
    </div>
  );
}
