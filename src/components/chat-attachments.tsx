"use client";

/**
 * Chat message attachments, both inside a message bubble and above the
 * compose box for the next message. Images from people outside your
 * contacts are only fetched after you click show, and their files only
 * download after you confirm.
 */

import { useState } from "react";
import type { Attachment } from "@/lib/spaces/chat";
import { makeBlobUrl } from "@/lib/spaces/blob-url";
import { isPicture } from "@/lib/spaces/blobs";
import { getBlob } from "@/lib/spaces/client";
import type { SpaceCredential } from "@/lib/spaces/credential";
import { resolveIdentity } from "@/lib/identity/resolve";
import { formatBytes } from "@/lib/spaces/files";
import { BlobImage } from "./blob-image";
import { useWindows } from "@/stores/windows";
import { ErrorLine, failure, type Failure } from "./error-line";
import { CloseIcon, PaperclipIcon } from "./icons";

/** A file picked for the next message, before upload. */
export interface LocalFile {
  id: string;
  file: File;
  /** Preview object URL, for images only. The compose box revokes it. */
  url: string | null;
}

export const isImage = (mimeType: string) => isPicture(mimeType);

/** Max image size inside a bubble. */
const IMAGE_BOX = "max-h-[240px] max-w-[min(320px,100%)] rounded-[10px] border border-line";

/** An attachment's line in a text export. */
export function attachmentLine(a: Attachment): string {
  return `[attachment: ${a.name || "file"}, ${formatBytes(a.file.size)}]`;
}

/** How a reply quote describes a files-only message, e.g. "an image" or "3 files". */
export function attachmentSummary(mimeTypes: string[]): string {
  const n = mimeTypes.length;
  const images = n > 0 && mimeTypes.every(isImage);
  if (n === 1) return images ? "an image" : "a file";
  return images ? `${n} images` : `${n} files`;
}

const chipClass = (mine: boolean) =>
  `inline-flex max-w-full items-center gap-1.5 rounded-[8px] border px-2 py-1 text-left font-mono text-[10.5px] leading-[1.5] text-ink-2 ${
    mine ? "border-[var(--c-border)]" : "border-line"
  }`;

/** Chip label with a paperclip, the full name (wrapping) and the size. */
function ChipLabel({ name, size }: { name: string; size: number }) {
  return (
    <>
      <PaperclipIcon size={11} className="shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
      <span className="shrink-0 text-faint">{formatBytes(size)}</span>
    </>
  );
}

// ---- compose side ----------------------------------------------------------

/** Row above the compose line showing files for the next message. */
export function ComposeFiles({
  files,
  onRemove,
}: {
  files: LocalFile[];
  onRemove: (id: string) => void;
}) {
  return (
    <div className="mb-1.5 flex flex-wrap gap-2 pt-1">
      {files.map((f) => {
        const name = f.file.name || "file";
        return (
          <div key={f.id} className="relative max-w-full">
            {f.url ? (
              <img
                src={f.url}
                alt={name}
                title={`${name}, ${formatBytes(f.file.size)}`}
                className="h-14 w-14 rounded-[8px] border border-line object-cover"
              />
            ) : (
              <span className={chipClass(false)}>
                <ChipLabel name={name} size={f.file.size} />
              </span>
            )}
            <button
              type="button"
              className="absolute -right-1.5 -top-1.5 cursor-pointer rounded-full border border-line bg-sheet p-0.5 text-faint hover:text-ink"
              aria-label={`Remove ${name}`}
              title="Remove"
              onClick={() => onRemove(f.id)}
            >
              <CloseIcon size={9} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** Attachments of a message still sending, shown from local copies. */
export function LocalAttachments({ files, afterText }: { files: LocalFile[]; afterText: boolean }) {
  return (
    <div className={`flex flex-col items-start gap-1.5 ${afterText ? "mt-1.5" : ""}`}>
      {files.map((f) => {
        const name = f.file.name || "file";
        return f.url ? (
          <img key={f.id} src={f.url} alt={name} title={name} className={`${IMAGE_BOX} w-auto`} />
        ) : (
          <span key={f.id} className={chipClass(true)}>
            <ChipLabel name={name} size={f.file.size} />
          </span>
        );
      })}
    </div>
  );
}

// ---- reading side ----------------------------------------------------------

interface ReadProps {
  spaceUri: string;
  /** The writer. Their PDS holds the bytes. */
  author: string;
  credential: SpaceCredential;
}

/**
 * An image attachment. BlobImage handles fetching and caching. This sizes
 * it for a bubble and opens a preview window on click. The class overrides
 * target BlobImage's loading block and img.
 */
function ImageAttachment({ spaceUri, author, credential, a }: ReadProps & { a: Attachment }) {
  const cid = a.file.ref.$link;
  const openPreview = useWindows((s) => s.openPreview);
  // Open in a desktop preview window, not a browser tab.
  const open = () => openPreview(spaceUri, author, cid, a.name || a.alt || "image", a.file.mimeType);
  return (
    <button
      type="button"
      className="block max-w-full cursor-pointer text-left [&>div]:h-[120px] [&>div]:w-[200px] [&>div]:max-w-full [&_img]:w-auto [&_img]:max-h-[240px] [&_img]:max-w-[min(320px,100%)] [&_img]:rounded-[10px]"
      title={a.alt || a.name || "image"}
      onClick={open}
    >
      <BlobImage
        spaceUri={spaceUri}
        author={author}
        credential={credential}
        blob={{ cid, mimeType: a.file.mimeType, alt: a.alt ?? a.name ?? null }}
      />
    </button>
  );
}

/** A non-image file, shown as a chip that downloads on click. */
function FileAttachment({
  spaceUri,
  author,
  credential,
  a,
  trusted,
  mine,
}: ReadProps & { a: Attachment; trusted: boolean; mine: boolean }) {
  const [state, setState] = useState<"idle" | "asking" | "fetching">("idle");
  /** Set after the first confirm, so later clicks download right away. */
  const [agreed, setAgreed] = useState(false);
  /** The last download error. */
  const [error, setError] = useState<Failure | null>(null);
  const name = a.name || "file";

  const download = async () => {
    setState("fetching");
    setError(null);
    try {
      const identity = await resolveIdentity(author);
      if (!identity?.pds) throw new Error(`No PDS for ${author}`);
      const res = await getBlob(credential.fetch, identity.pds, {
        space: spaceUri,
        repo: author,
        cid: a.file.ref.$link,
      });
      const url = makeBlobUrl(await res.blob(), "application/octet-stream");
      const el = document.createElement("a");
      el.href = url;
      el.download = name;
      document.body.appendChild(el);
      el.click();
      el.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (e) {
      setError(failure("Couldn't download the file.", e));
    } finally {
      setState("idle");
    }
  };

  if (state === "asking") {
    return (
      <span className={chipClass(mine)} title={name}>
        <span>download?</span>
        <button
          type="button"
          className="os-btn !px-2 !py-0.5"
          onClick={() => {
            setAgreed(true);
            void download();
          }}
        >
          yes
        </button>
        <button
          type="button"
          className="os-btn-quiet !px-2 !py-0.5"
          onClick={() => setState("idle")}
        >
          no
        </button>
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        className={`${chipClass(mine)} cursor-pointer hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-60`}
        title={a.alt || undefined}
        aria-busy={state === "fetching"}
        disabled={state === "fetching"}
        onClick={() => (trusted || agreed ? void download() : setState("asking"))}
      >
        <ChipLabel name={name} size={a.file.size} />
      </button>
      {error && <ErrorLine text={error.text} detail={error.detail} />}
    </>
  );
}

/**
 * A message's attachments, below its text, images first. `trusted` means
 * the writer is you or a contact. Otherwise images stay hidden until the
 * user clicks show (once per message while the window is open), and files
 * ask before downloading.
 */
export function MessageAttachments({
  spaceUri,
  author,
  credential,
  attachments,
  trusted,
  mine,
  afterText,
}: ReadProps & {
  attachments: Attachment[];
  trusted: boolean;
  mine: boolean;
  afterText: boolean;
}) {
  const [shown, setShown] = useState(false);
  const images = attachments.filter((a) => isImage(a.file.mimeType));
  const files = attachments.filter((a) => !isImage(a.file.mimeType));
  return (
    <div className={`flex flex-col items-start gap-1.5 ${afterText ? "mt-1.5" : ""}`}>
      {images.length > 0 &&
        (trusted || shown ? (
          images.map((a, i) => (
            <ImageAttachment
              key={`${i}-${a.file.ref.$link}`}
              spaceUri={spaceUri}
              author={author}
              credential={credential}
              a={a}
            />
          ))
        ) : (
          <div className="flex w-[320px] max-w-full flex-col items-start gap-1 rounded-[10px] border border-line bg-hover px-3 py-3 text-[11.5px] leading-snug text-mut">
            <span>{images.length === 1 ? "Image hidden." : `${images.length} images hidden.`}</span>
            <button type="button" className="os-link cursor-pointer" onClick={() => setShown(true)}>
              show
            </button>
          </div>
        ))}
      {files.map((a, i) => (
        <FileAttachment
          key={`${i}-${a.file.ref.$link}`}
          spaceUri={spaceUri}
          author={author}
          credential={credential}
          a={a}
          trusted={trusted}
          mine={mine}
        />
      ))}
    </div>
  );
}
