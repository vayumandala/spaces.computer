"use client";

/**
 * Owner settings for a space: the policy and the delete control. Leaving a
 * managing app removes that app's control, and leaving member-list deletes
 * the member list. The owner must confirm either before saving.
 */

import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { deleteSpace, describeSpace, updateSpace, type PolicyInput } from "@/lib/spaces/client";
import type { NormalizedSpaceConfig, SpacePolicy } from "@/lib/spaces/config";
import { managingAppInfo } from "@/lib/spaces/managing-app";
import { XrpcError } from "@/lib/spaces/errors";
import { spaceConfigKey } from "@/lib/hooks/use-home-privacy";
import { useWindows } from "@/stores/windows";
import {
  ChipChoice,
  ONLY_ME_CAPTION,
  ONLY_ME_OPTION,
  POLICY_CAPTIONS,
  POLICY_OPTIONS,
  WRITE_POLICY_CAPTIONS,
  WRITE_POLICY_OPTIONS,
} from "./controls";
import { ErrorLine, failure, type Failure } from "./error-line";
import { BackIcon } from "./icons";
import { LineField } from "./line-field";

/** JSON with sorted object keys, so equal policies compare equal regardless of host key order. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
  );
}

/**
 * The whole policy as a comparable string. A save replaces the whole
 * policy, including fields this panel doesn't edit.
 */
const configShape = (c: NormalizedSpaceConfig) =>
  JSON.stringify([c.kind, c.policy, c.writePolicy, c.managingApp ?? "", canonical(c.raw)]);

const writeSeed = (c: NormalizedSpaceConfig): "public" | "member-list" =>
  c.kind === "member" && c.writePolicy === "public" ? "public" : "member-list";

export function SettingsPanel({
  spaceUri,
  skey,
  config,
  windowId,
  onBack,
}: {
  spaceUri: string;
  skey: string;
  config: NormalizedSpaceConfig;
  windowId: string;
  onBack: () => void;
}) {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const closeWindow = useWindows((s) => s.close);

  // Keep "unknown" as is. Defaulting it would let a save overwrite the real
  // policy without the user choosing one.
  const [policy, setPolicy] = useState<SpacePolicy>(config.policy);
  const [managingApp, setManagingApp] = useState(config.managingApp ?? "");
  /** Write policy for member-list spaces. */
  const [writePolicy, setWritePolicy] = useState<"public" | "member-list">(writeSeed(config));
  const [acked, setAcked] = useState(false);
  /** The config this panel was seeded from. If it changes elsewhere, saving is blocked. */
  const seeded = useRef(configShape(config));
  const drifted = seeded.current !== configShape(config);
  const reseed = () => {
    setError(null);
    seeded.current = configShape(config);
    setPolicy(config.policy);
    setWritePolicy(writeSeed(config));
    setManagingApp(config.managingApp ?? "");
    setAcked(false);
  };
  const [pending, setPending] = useState<"save" | "delete" | null>(null);
  /** The failed action, shown at its control with the host's message as detail. */
  const [error, setError] = useState<(Failure & { action: "save" | "delete" }) | null>(null);
  const [deleteTyped, setDeleteTyped] = useState("");
  const [deleting, setDeleting] = useState(false);

  // Removing or changing the managing app drops the people it authorized.
  const leavingApp =
    config.kind === "managed" &&
    (policy !== "managing-app" || managingApp.trim() !== (config.managingApp ?? ""));
  // Switching from members to an app or to only-me deletes the member list.
  const leavingMembers = config.kind === "member" && (policy === "managing-app" || policy === "only-me");
  const appLabel = config.managingApp ? managingAppInfo(config.managingApp).label : "the managing app";
  const options = config.kind === "personal" ? [ONLY_ME_OPTION, ...POLICY_OPTIONS] : POLICY_OPTIONS;

  const save = async () => {
    if (!session || policy === "unknown") return;
    // Capture the seed now so a reseed during the save can't change it.
    const seed = seeded.current;
    setPending("save");
    setError(null);
    try {
      const input: PolicyInput =
        policy === "managing-app"
          ? { kind: "managed", managingApp: managingApp.trim() }
          : policy === "only-me"
            ? { kind: "personal" }
            : { kind: "members", publicRead: policy === "public", publicWrite: writePolicy === "public" };
      const f = await getSessionFetch(session.did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      // If the policy changed on another device, saving would restore the old
      // one, so re-read and show an error. The host has no base revision, so
      // a change between this read and the write below can still be lost.
      const now = (await describeSpace(f, null, spaceUri)).config;
      if (configShape(now) !== seed) {
        await queryClient.invalidateQueries({ queryKey: ["space-access"] });
        await queryClient.invalidateQueries({ queryKey: ["space-config"] });
        setError({ action: "save", text: "The policy was changed on another device." });
        return;
      }
      await updateSpace(f, { space: spaceUri, policy: input, current: now.raw });
      await queryClient.invalidateQueries({ queryKey: ["space-access"] });
      await queryClient.invalidateQueries({ queryKey: ["space-config"] });
      onBack();
    } catch (e) {
      setError({ action: "save", ...failure("Couldn't save the policy.", e) });
    } finally {
      setPending(null);
    }
  };

  const doDelete = async () => {
    if (!session) return;
    setPending("delete");
    setError(null);
    try {
      const f = await getSessionFetch(session.did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      await deleteSpace(f, spaceUri);
      // Other windows on this space (folder, chat) re-read access and stop
      // offering writes.
      await queryClient.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === "my-spaces" ||
          (q.queryKey[0] === "space-access" && q.queryKey[2] === spaceUri) ||
          (q.queryKey[0] === "space-contents" && q.queryKey[1] === spaceUri) ||
          (q.queryKey[0] === spaceConfigKey("", "")[0] && q.queryKey[2] === spaceUri),
      });
      closeWindow(windowId);
    } catch (e) {
      setError({ action: "delete", ...failure("Couldn't delete this space.", e) });
      setPending(null);
    }
  };

  const needsApp = policy === "managing-app";
  const saveDisabled =
    pending !== null ||
    drifted ||
    policy === "unknown" ||
    (needsApp && managingApp.trim().length === 0) ||
    ((leavingApp || leavingMembers) && !acked);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex items-center gap-2.5 border-b border-line px-3.5 py-2">
        <button type="button" className="os-icon-btn" aria-label="Back to folders" onClick={onBack}>
          <BackIcon size={14} />
        </button>
        <span className="os-glabel flex-1">settings</span>
      </div>

      <div className="flex flex-col gap-3 px-5 py-4">
        <div className="flex flex-col gap-1.5">
          <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
            who can read
          </span>
          {policy === "unknown" && (
            <span className="text-[11px] leading-snug text-amber">
              The current policy couldn&apos;t be read. Choose one.
            </span>
          )}
          <ChipChoice
            value={policy}
            options={options}
            onChange={setPolicy}
            captions={{ ...POLICY_CAPTIONS, "only-me": ONLY_ME_CAPTION }}
            label="Who can read"
          />
        </div>

        {(policy === "public" || policy === "member-list") && (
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

        {needsApp && (
          <label className="flex flex-col gap-1.5">
            {/* The example keeps its case because DID methods and #fragments are case-sensitive. */}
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

        {(leavingApp || leavingMembers) && (
          <label className="flex items-start gap-2.5 rounded-lg border border-amber/40 bg-amber-soft p-3 text-[12px] leading-relaxed text-ink-2">
            <input
              type="checkbox"
              checked={acked}
              onChange={(e) => setAcked(e.target.checked)}
              className="mt-0.5"
            />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {leavingApp && `People authorized by ${appLabel} lose access. `}
              {leavingMembers && "The member list is deleted."}
            </span>
          </label>
        )}

        {drifted && (
          <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-amber/40 bg-amber-soft p-3 text-[12px] leading-relaxed text-ink-2">
            <span>The policy was changed on another device.</span>
            <button type="button" className="os-btn-quiet" disabled={pending !== null} onClick={reseed}>
              show the current ones
            </button>
          </div>
        )}
        <div className="flex flex-col items-start gap-2">
          <button type="button" className="os-btn" disabled={saveDisabled} onClick={save}>
            save policy
          </button>
          {error?.action === "save" && !drifted && <ErrorLine text={error.text} detail={error.detail} />}
        </div>
      </div>

      <div className="mt-auto border-t border-line px-5 py-4">
        <span className="font-mono text-[10px] uppercase tracking-wider text-red">
          danger
        </span>
        {!deleting ? (
          <div className="mt-2">
            <button type="button" className="os-btn-danger" onClick={() => setDeleting(true)}>
              delete space
            </button>
          </div>
        ) : (
          <div className="mt-2 flex flex-col gap-2">
            <p className="text-[12px] text-mut">
              Delete this space? Type{" "}
              <span className="identifier text-ink">{skey}</span> to confirm.
            </p>
            <div className="flex items-center gap-2.5">
              <LineField
                value={deleteTyped}
                onValue={setDeleteTyped}
                spellCheck={false}
                aria-label="Space key to confirm"
                className="os-line-input w-full"
                boxClassName="min-w-0 flex-1"
              />
              <button
                type="button"
                className="os-btn-danger"
                disabled={deleteTyped !== skey || pending === "delete"}
                onClick={doDelete}
              >
                delete
              </button>
              <button
                type="button"
                className="os-btn-quiet"
                onClick={() => {
                  setDeleting(false);
                  setDeleteTyped("");
                  // Clear a delete error so it doesn't show next time.
                  setError((e) => (e?.action === "delete" ? null : e));
                }}
              >
                cancel
              </button>
            </div>
            {error?.action === "delete" && <ErrorLine text={error.text} detail={error.detail} />}
          </div>
        )}
      </div>
    </div>
  );
}
