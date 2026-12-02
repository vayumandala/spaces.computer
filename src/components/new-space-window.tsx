"use client";

/**
 * New space dialog. The type field autocompletes from the public registry
 * (any NSID works), the skey follows the type's key rule, and the read
 * policy is a set of chips.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { createSpace, type PolicyInput } from "@/lib/spaces/client";
import { isValidNsid } from "@/lib/spaces/nsid";
import { sessionCanManage } from "@/lib/spaces/scopes";
import { XrpcError } from "@/lib/spaces/errors";
import { useWindows } from "@/stores/windows";
import { breakAtDots, useRegistry } from "./registry";
import {
  ChipChoice,
  POLICY_CAPTIONS,
  WRITE_POLICY_CAPTIONS,
  WRITE_POLICY_OPTIONS,
  POLICY_OPTIONS,
  TypeaheadLine,
} from "./controls";
import { ErrorLine, failure, type Failure } from "./error-line";
import { CloseIcon } from "./icons";
import { LineField } from "./line-field";
import { useModal } from "./use-modal";

export function NewSpaceWindow({
  open,
  presetType,
  onClose,
}: {
  open: boolean;
  /** Type to prefill, e.g. from lexicon.store. */
  presetType?: string | null;
  onClose: () => void;
}) {
  const session = useActiveSession();
  const registry = useRegistry();
  const queryClient = useQueryClient();
  const openSpace = useWindows((s) => s.openSpace);

  const [typed, setTyped] = useState("");
  const [skey, setSkey] = useState("self");
  const [seededPreset, setSeededPreset] = useState<string | null>(null);
  if (open && presetType && seededPreset !== presetType) {
    setSeededPreset(presetType);
    setTyped(presetType);
  }
  const [policy, setPolicy] = useState<"public" | "member-list" | "managing-app">("member-list");
  const [managingApp, setManagingApp] = useState("");
  /** Write policy for member-list spaces. Defaults to member-list. */
  const [writePolicy, setWritePolicy] = useState<"public" | "member-list">("member-list");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Failure | null>(null);

  // Bumped when the dialog closes, so an in-flight create can't touch the
  // next form or open windows.
  const attemptRef = useRef(0);

  // Reopening starts with an empty form.
  useEffect(() => {
    if (open) return;
    attemptRef.current += 1;
    setTyped("");
    setSkey("self");
    setSeededPreset(null);
    setPolicy("member-list");
    setWritePolicy("member-list");
    setManagingApp("");
    setPending(false);
    setError(null);
  }, [open]);

  // Registry data can list a type, or a collection in it, twice. Dedupe.
  const items = useMemo(
    () =>
      registry.spaceTypes
        .filter((t, i, all) => all.findIndex((o) => o.nsid === t.nsid) === i)
        .map((t) => {
          const count = new Set(t.collections).size;
          return {
            value: t.nsid,
            name: t.name,
            detail: `${count} collection${count === 1 ? "" : "s"}`,
          };
        }),
    [registry.spaceTypes],
  );

  const nsid = isValidNsid(typed.trim()) ? typed.trim() : null;
  const decl = nsid
    ? (registry.spaceTypes.find((t) => t.nsid === nsid) ?? null)
    : null;
  const declCollections = decl ? [...new Set(decl.collections)] : [];

  const keyRule = decl?.key ?? null;
  const literalKey = keyRule?.startsWith("literal:")
    ? keyRule.slice("literal:".length)
    : null;
  const tidKey = keyRule === "tid";

  const boxRef = useRef<HTMLDivElement>(null);
  useModal(open, boxRef, onClose);

  if (!open) return null;

  const create = async () => {
    if (!session || !nsid || !sessionCanManage(session)) return;
    const attempt = attemptRef.current;
    setPending(true);
    setError(null);
    try {
      const policyInput: PolicyInput =
        policy === "managing-app"
          ? { kind: "managed", managingApp: managingApp.trim() }
          : { kind: "members", publicRead: policy === "public", publicWrite: writePolicy === "public" };
      const f = await getSessionFetch(session.did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      const out = await createSpace(f, {
        type: nsid,
        ...(literalKey
          ? { skey: literalKey }
          : tidKey
            ? {}
            : skey.trim()
              ? { skey: skey.trim() }
              : {}),
        policy: policyInput,
      });
      // The space exists on the server either way, so refresh the list.
      await queryClient.invalidateQueries({ queryKey: ["my-spaces"] });
      if (attemptRef.current !== attempt) return; // dialog closed meanwhile
      onClose();
      if (out.uri) openSpace(out.uri);
    } catch (e) {
      if (attemptRef.current !== attempt) return; // stale attempt
      setError(failure("Couldn't create the space.", e));
    } finally {
      if (attemptRef.current === attempt) setPending(false);
    }
  };

  const canManage = sessionCanManage(session);
  const disabled =
    !canManage ||
    pending ||
    registry.loading ||
    !nsid ||
    (policy === "managing-app" && managingApp.trim().length === 0);

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center overflow-y-auto p-4 pt-[12vh]"
      style={{ background: "var(--scrim)" }}
      role="dialog"
      aria-modal="true"
      aria-label="New space"
      onClick={onClose}
    >
      <div ref={boxRef} className="os-window w-full max-w-lg" onClick={(e) => e.stopPropagation()}>
        <div className="os-titlebar !cursor-default">
          <button type="button" className="os-wbtn" aria-label="Close" onClick={onClose}>
            <CloseIcon size={7} strokeWidth={3} />
          </button>
          <span className="text-[12px] font-semibold text-ink">New space</span>
        </div>

        <div className="flex flex-col gap-4 p-5">
          <div className="flex flex-col gap-1.5">
            <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
              space type
            </span>
            <TypeaheadLine
              value={typed}
              onChange={setTyped}
              items={items}
              placeholder="com.example.board"
              label="Space type"
              autoFocus
            />
            {decl ? (
              <p className="font-mono text-[10px] leading-relaxed text-mut [overflow-wrap:anywhere]">
                <span className="text-ink">{decl.name ?? breakAtDots(decl.nsid)}</span>
                {" · "}
                {declCollections.length} collection
                {declCollections.length === 1 ? "" : "s"}
                {declCollections.length > 0 && (
                  <span className="text-faint">
                    {declCollections.map((c) => (
                      <span key={c}> · {breakAtDots(c)}</span>
                    ))}
                  </span>
                )}
              </p>
            ) : null}
            {!registry.ok && !registry.loading && (
              <p className="font-mono text-[10px] text-amber">
                the registry isn't reachable
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
              space key
            </span>
            {literalKey ? (
              <span className="os-chip on w-fit max-w-full whitespace-normal [overflow-wrap:anywhere]">
                {/* One text run so a long key wraps with the words after it.
                    The key keeps its own case. */}
                <span>
                  <span className="normal-case">{literalKey}</span> · fixed by the type
                </span>
              </span>
            ) : tidKey ? (
              <span className="os-chip w-fit on">auto-generated by the type</span>
            ) : (
              <LineField
                value={skey}
                onValue={setSkey}
                aria-label="Space key"
                spellCheck={false}
                className="os-line-input w-full"
                placeholder="self"
              />
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
              who can read
            </span>
            <ChipChoice
              value={policy}
              options={POLICY_OPTIONS}
              onChange={setPolicy}
              captions={POLICY_CAPTIONS}
              label="Who can read"
            />
          </div>

          {policy !== "managing-app" && (
            <div className="flex flex-col gap-1.5">
              <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
                whose writes count
              </span>
              <ChipChoice
                value={writePolicy}
                options={WRITE_POLICY_OPTIONS}
                onChange={setWritePolicy}
                captions={WRITE_POLICY_CAPTIONS}
                label="Whose writes count"
              />
            </div>
          )}

          {/* Labelled above rather than by placeholder, which disappears on
              typing. The example keeps its case because DID methods and
              #fragments are case-sensitive. */}
          {policy === "managing-app" && (
            <label className="flex flex-col gap-1.5">
              <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
                managing app, like{" "}
                <span className="normal-case">did:web:app.example#appname</span>
              </span>
              <LineField
                value={managingApp}
                onValue={setManagingApp}
                spellCheck={false}
                className="os-line-input w-full"
                placeholder="did:web:…"
              />
            </label>
          )}

          {error && <ErrorLine text={error.text} detail={error.detail} />}
          {!canManage && <ErrorLine text="Your sign-in doesn't allow creating spaces." />}

          <div className="flex items-center gap-3">
            <button type="button" className="os-btn" disabled={disabled} onClick={create}>
              create space
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
