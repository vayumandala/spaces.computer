"use client";

/**
 * The "new file" pane, modeled on Taproot's composer. The JSON editor is
 * prefilled from the collection's lexicon, with required fields filled in
 * and datetimes set to {{$now}}, which resolves at create time. Collections
 * with a main text field also get a "text" mode that writes into the same
 * template.
 */

import { useEffect, useRef, useState, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { createSpaceRecord, editSpaceRecord, uploadBlob } from "@/lib/spaces/client";
import {
  draftChanged,
  generateRecordTemplate,
  generateSchemaTemplate,
  resolveTemplateVariables,
  type LexiconDoc,
} from "@/lib/compose-template";
import { Refusal, XrpcError } from "@/lib/spaces/errors";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import { canUploadBlobs, sessionCanWrite } from "@/lib/spaces/scopes";
import { askDiscard } from "@/stores/discard-prompt";
import { registerCloseGuard } from "@/stores/windows";
import { dominantKeyFromProps, useRegistry } from "./registry";
import { copyText } from "./context-menu";
import { ErrorLine, failure, type Failure } from "./error-line";
import { UploadIcon } from "./icons";

export function Composer({
  spaceUri,
  collection,
  mode,
  initialValue: prefill,
  original,
  winId,
  dirtyRef,
  onDone,
  onCancel,
}: {
  spaceUri: string;
  collection: string;
  /** The window holding the composer. Closing it with changes asks first. */
  winId: string;
  /** Set to true while the draft has changes, for a parent that switches panes. */
  dirtyRef?: RefObject<boolean>;
  onDone: () => void;
  onCancel: () => void;
} & (
  | { mode: "create"; initialValue?: unknown; original?: never }
  | { mode: "edit"; original: SpaceRecord; initialValue?: never }
)) {
  const initialValue = mode === "edit" ? original.value : prefill;
  const session = useActiveSession();
  const registry = useRegistry();
  const queryClient = useQueryClient();

  const declaredProps = registry.collections[collection]?.properties ?? [];
  const dominantKey =
    mode === "create" ? dominantKeyFromProps(declaredProps) : null;

  const [jsonText, setJsonText] = useState<string | null>(
    mode === "edit" || initialValue
      ? JSON.stringify(
          { $type: collection, ...(initialValue as object) },
          null,
          2,
        )
      : null,
  );
  const [textMode, setTextMode] = useState(false);
  const [simpleText, setSimpleText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [propTypes, setPropTypes] = useState<Record<string, string>>({});
  const [uploading, setUploading] = useState(false);
  /** Upload batches run in sequence so two never edit the text at the same time. */
  const uploadChain = useRef<Promise<void>>(Promise.resolve());
  const uploadsQueued = useRef(0);
  /** Latest text, read by uploads that finish later. */
  const jsonRef = useRef(jsonText);
  useEffect(() => {
    jsonRef.current = jsonText;
  }, [jsonText]);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  /** The text the draft started from: the record, the prefill or the template. */
  const [baseline, setBaseline] = useState<string | null>(jsonText);
  useEffect(() => {
    if (baseline === null && jsonText !== null) setBaseline(jsonText);
  }, [baseline, jsonText]);
  const dirty = draftChanged(baseline, jsonText, textMode && dominantKey ? { key: dominantKey, value: simpleText } : null);
  useEffect(() => {
    if (dirtyRef) dirtyRef.current = dirty;
  }, [dirty, dirtyRef]);
  useEffect(() => {
    if (dirtyRef) return () => void (dirtyRef.current = false);
  }, [dirtyRef]);
  // Dock close, Close all and sign-out ask before dropping changes.
  useEffect(() => {
    if (!dirty) return;
    return registerCloseGuard(winId, async () => ((await askDiscard()) ? () => {} : false), { asks: true });
  }, [dirty, winId]);

  // Attachments use the schema in every mode. Only a blank draft needs its template.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let doc: LexiconDoc | null = null;
      try {
        const res = await fetch(`/api/lexicon/${encodeURIComponent(collection)}`);
        const body = (await res.json()) as { doc: LexiconDoc | null };
        doc = body.doc;
      } catch {
        // Without a schema, use the minimal template and offer attachment refs on the clipboard.
      }
      if (cancelled) return;

      const record = doc?.defs?.main?.record as
        | { properties?: Record<string, { type?: string }> }
        | undefined;
      setPropTypes(
        Object.fromEntries(Object.entries(record?.properties ?? {}).map(([key, prop]) => [key, prop?.type ?? ""])),
      );
      setJsonText((current) => {
        if (current !== null) return current;
        const template = doc ? generateSchemaTemplate(collection, doc) : null;
        return JSON.stringify(template ?? generateRecordTemplate(collection), null, 2);
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [collection]);

  /** Builds the record for the current mode. Returns a string on a parse error. */
  const buildRecord = (): unknown | string => {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(jsonText ?? "{}") as Record<string, unknown>;
    } catch (e) {
      return `Not valid JSON: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (textMode && dominantKey) record[dominantKey] = simpleText;
    return resolveTemplateVariables(record);
  };

  const blobFields = Object.keys(propTypes).filter((k) => propTypes[k] === "blob");
  const writable = sessionCanWrite(session) && (!original || original.author === session?.did);
  const canAttach = !pending && writable && !!session && canUploadBlobs(session.grantedScopes);

  /** Uploads files to the user's PDS and puts the refs into the record. */
  const attachFiles = (files: FileList | File[]): Promise<void> => {
    const batch = Array.from(files);
    uploadsQueued.current += 1;
    setUploading(true);
    const run = uploadChain.current.then(() => attachBatch(batch)).finally(() => {
      uploadsQueued.current -= 1;
      if (uploadsQueued.current === 0) setUploading(false);
    });
    uploadChain.current = run.catch(() => {});
    return run;
  };

  /** Copies the refs to the clipboard, or shows them in the error if copying fails. */
  const withRefs = (lead: string, refs: unknown): Promise<Failure> => {
    const text = JSON.stringify(refs, null, 2);
    return copyText(text).then((copied) => ({
      text: copied ? `${lead} Reference copied.` : `${lead} The reference: ${text}`,
    }));
  };

  const attachBatch = async (files: File[]) => {
    if (!session || jsonRef.current === null) return;
    setError(null);
    try {
      const f = await getSessionFetch(session.did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      try {
        JSON.parse(jsonRef.current ?? "");
      } catch {
        setError({ text: "Fix the JSON first." });
        return;
      }
      // Upload everything first, then insert the refs into the latest
      // text so edits made during the upload are kept.
      const uploaded: { file: File; ref: unknown }[] = [];
      for (const file of Array.from(files)) uploaded.push({ file, ref: await uploadBlob(f, file, file.type) });
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(jsonRef.current ?? "") as Record<string, unknown>;
      } catch {
        setError(
          await withRefs(
            "Invalid JSON.",
            uploaded.map((u) => u.ref),
          ),
        );
        return;
      }
      const unattached: unknown[] = [];
      for (const { file, ref } of uploaded) {
        const isEmpty = (v: unknown) =>
          v == null || (typeof v === "object" && Object.keys(v as object).length === 0);
        const target = blobFields.find((b) => isEmpty(record[b]));
        if (target) {
          record[target] = ref;
          // Fill the matching Mime, Size and Filename fields from the file.
          const siblings: Record<string, unknown> = {
            [`${target}Mime`]: file.type,
            [`${target}Size`]: file.size,
            [`${target}Filename`]: file.name,
          };
          for (const [k, v] of Object.entries(siblings)) {
            if (k in propTypes && (record[k] === "" || record[k] === 0 || record[k] === 1 || record[k] == null)) {
              record[k] = v;
            }
          }
          if ("mediaKind" in propTypes && (record.mediaKind === "" || record.mediaKind == null)) {
            record.mediaKind = file.type.split("/")[0] || "file";
          }
        } else {
          unattached.push(ref);
        }
      }
      // Set the text before copying, since the clipboard can be slow and
      // typing in the meantime would otherwise be overwritten.
      setJsonText(JSON.stringify(record, null, 2));
      if (unattached.length > 0) {
        setError(
          await withRefs(
            blobFields.length === 0
              ? "This collection has no file field."
              : "All file fields are already filled.",
            unattached.length === 1 ? unattached[0] : unattached,
          ),
        );
      }
    } catch (e) {
      setError(failure(files.length === 1 ? "Couldn't upload the file." : "Couldn't upload the files.", e));
    }
  };

  const submit = async () => {
    if (!session || !writable) return;
    setPending(true);
    setError(null);
    try {
      const record = buildRecord();
      if (typeof record === "string") {
        setError({ text: record });
        return;
      }
      const f = await getSessionFetch(session.did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      if (mode === "edit") {
        await editSpaceRecord(f, spaceUri, original, record);
      } else {
        await createSpaceRecord(f, {
          space: spaceUri,
          repo: session.did,
          collection,
          record,
        });
      }
      await queryClient.invalidateQueries({ queryKey: ["space-access"] });
      await queryClient.invalidateQueries({ queryKey: ["space-contents"] });
      onDone();
    } catch (e) {
      setError(failure(mode === "edit" ? "Couldn't save the file." : "Couldn't create the file.", e));
      if (e instanceof Refusal && (e.error === "RecordChanged" || e.error === "RecordDeleted")) {
        // The copy this editor opened is out of date. Read the space again
        // so the next edit starts from what is saved.
        void queryClient.invalidateQueries({ queryKey: ["space-access"] });
        void queryClient.invalidateQueries({ queryKey: ["space-contents"] });
      }
    } finally {
      setPending(false);
    }
  };

  /** Switches between the JSON editor and the text field, keeping them in sync. */
  const toggleTextMode = () => {
    if (!dominantKey || jsonText === null) return;
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      if (textMode) {
        // Text to JSON: copy the typed text into the record.
        parsed[dominantKey] = simpleText;
        setJsonText(JSON.stringify(parsed, null, 2));
      } else {
        // JSON to text: read the current text from the record.
        const v = parsed[dominantKey];
        if (typeof v === "string") setSimpleText(v);
      }
    } catch {
      // Invalid JSON. Switch modes anyway and keep the user's text.
    }
    setTextMode(!textMode);
  };

  const ready = jsonText !== null;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <span className="os-glabel flex-1">
          {mode === "edit" ? "edit file" : "new file"}
        </span>
        <span className="identifier min-w-0 text-[10px] text-faint">{collection}</span>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) void attachFiles(e.target.files);
          e.target.value = "";
        }}
      />
      {!ready ? (
        <div className="h-28 animate-pulse rounded-lg bg-panel" />
      ) : textMode && dominantKey ? (
        <textarea
          autoFocus
          readOnly={pending || !writable}
          value={simpleText}
          onChange={(e) => setSimpleText(e.target.value)}
          placeholder={`${dominantKey}…`}
          className="os-well min-h-28 flex-1 resize-none p-3 text-[13.5px]"
        />
      ) : (
        <div
          className="relative flex min-h-28 flex-1"
          onDragOver={(e) => {
            e.preventDefault();
            if (canAttach) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (canAttach && e.dataTransfer.files.length) {
              void attachFiles(e.dataTransfer.files);
            }
          }}
        >
          <textarea
            autoFocus={mode === "create"}
            readOnly={pending || !writable}
            value={jsonText}
            onChange={(e) => setJsonText(e.target.value)}
            spellCheck={false}
            className={`os-well min-h-28 flex-1 resize-none p-3 font-mono text-[11.5px] leading-relaxed ${dragOver ? "!border-accent" : ""}`}
          />
          {dragOver && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[11px] bg-accent-soft font-mono text-[11px] uppercase tracking-wider text-accent">
              drop to upload
            </div>
          )}
        </div>
      )}

      {error && <ErrorLine text={error.text} detail={error.detail} />}

      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          className="os-btn"
          disabled={pending || !ready || uploading || !writable}
          onClick={submit}
        >
          {mode === "edit" ? "save" : "create"}
        </button>
        <button type="button" className="os-btn-quiet" disabled={pending} onClick={onCancel}>
          cancel
        </button>
        {mode === "create" && dominantKey && (
          <button
            type="button"
            className={`os-chip ${textMode ? "on" : ""}`}
            title={textMode ? "Back to JSON" : `Type the ${dominantKey}`}
            disabled={pending}
            onClick={toggleTextMode}
          >
            text
          </button>
        )}
        {!textMode && (
          <button
            type="button"
            className="os-chip"
            disabled={uploading || pending || !writable}
            onClick={() => {
              if (!canAttach) {
                setError({ text: "No upload permission. Sign out and sign in again." });
                return;
              }
              fileInputRef.current?.click();
            }}
          >
            <UploadIcon size={10} />
            {uploading ? "uploading…" : "attach"}
          </button>
        )}
      </div>
    </div>
  );
}
