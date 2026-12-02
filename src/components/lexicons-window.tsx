"use client";

/**
 * lexicon.store, a system folder listing every published space-type lexicon
 * (the registry behind atproto.at/lexicons?type=space). Click a type to see
 * its declaration or create a space of that type.
 */

import { useMemo, useState } from "react";
import { useWindows, type OsWin } from "@/stores/windows";
import { useActiveSession } from "@/stores/auth";
import { sessionCanManage } from "@/lib/spaces/scopes";
import { OsWindowFrame } from "./os-window";
import { spaceTypeName, useRegistry, type OsSpaceType } from "./registry";
import { getDomain } from "./use-volumes";
import { useUi } from "./ui-context";
import { copyText, useCtxMenu } from "./context-menu";
import { BackIcon, ExternalIcon, GlyphIcon, SearchIcon } from "./icons";

export function LexiconsWindow({ win, front }: { win: OsWin; front: boolean }) {
  const registry = useRegistry();
  const close = useWindows((s) => s.close);
  const ui = useUi();
  const canManage = sessionCanManage(useActiveSession());
  const ctx = useCtxMenu();
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<OsSpaceType | null>(null);

  // Registry data can repeat an NSID, or a collection within a declaration,
  // so dedupe both.
  const spaceTypes = useMemo(() => {
    const seen = new Set<string>();
    const out: OsSpaceType[] = [];
    for (const t of registry.spaceTypes) {
      if (seen.has(t.nsid)) continue;
      seen.add(t.nsid);
      out.push({ ...t, collections: [...new Set(t.collections)] });
    }
    return out;
  }, [registry.spaceTypes]);

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const all = q
      ? spaceTypes.filter(
          (t) =>
            t.nsid.toLowerCase().includes(q) ||
            (t.name ?? "").toLowerCase().includes(q) ||
            (t.description ?? "").toLowerCase().includes(q),
        )
      : spaceTypes;
    const byDomain = new Map<string, OsSpaceType[]>();
    for (const t of all) {
      const d = getDomain(t.nsid);
      byDomain.set(d, [...(byDomain.get(d) ?? []), t]);
    }
    return [...byDomain.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([domain, types]) => ({
        domain,
        types: types.sort((a, b) => a.nsid.localeCompare(b.nsid)),
      }));
  }, [spaceTypes, filter]);
  const matchCount = grouped.reduce((n, g) => n + g.types.length, 0);

  const title = (
    <>
      <GlyphIcon size={13} className="text-accent" />
      <span className="text-[12.5px] font-semibold text-ink">lexicon.store</span>
      <span className="font-mono text-[10px] text-faint">
        {spaceTypes.length} space type
        {spaceTypes.length === 1 ? "" : "s"}
      </span>
      <div className="flex-1" />
      <a
        className="os-icon-btn"
        href="https://atproto.at/lexicons?type=space"
        target="_blank"
        rel="noreferrer"
        title="Open in Taproot"
        aria-label="Open the lexicon registry in Taproot"
      >
        <ExternalIcon size={13} />
      </a>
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
      label="lexicon.store"
      title={title}
      uri={
        selected
          ? {
              value: selected.nsid,
              href: `https://atproto.at/lexicon/${selected.nsid}`,
            }
          : undefined
      }
      onClose={() => close(win.id)}
    >
      {selected ? (
        /* ---- one type's declaration ---- */
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
          <div className="flex shrink-0 items-center gap-2.5">
            <button
              type="button"
              className="os-icon-btn"
              aria-label="Back to the list"
              onClick={() => setSelected(null)}
            >
              <BackIcon size={14} />
            </button>
            <span className="min-w-0 text-[14px] font-semibold text-ink [overflow-wrap:anywhere]">
              {spaceTypeName(registry, selected.nsid)}
            </span>
          </div>
          <span className="identifier shrink-0 text-[11px] text-mut">{selected.nsid}</span>
          {selected.description && (
            <p className="shrink-0 text-[13px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
              {selected.description}
            </p>
          )}
          <div className="shrink-0">
            <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-faint">
              space key
            </span>
            <p className="text-[12px] text-ink-2 [overflow-wrap:anywhere]">
              {selected.key?.startsWith("literal:")
                ? `always "${selected.key.slice("literal:".length)}"`
                : selected.key === "tid"
                  ? "auto-generated"
                  : "free-form"}
            </p>
          </div>
          <div className="shrink-0">
            <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-faint">
              collections
            </span>
            {selected.collections.length === 0 ? (
              <p className="text-[12px] text-mut">none declared</p>
            ) : (
              <div className="mt-1.5 flex flex-col gap-2.5">
                {selected.collections.map((c) => (
                  <div key={c} className="flex flex-col gap-0.5">
                    {/* NSID on its own line, wrapping only when needed */}
                    <span className="identifier text-[11.5px] font-medium text-ink-2">
                      {c}
                    </span>
                    {registry.collections[c]?.description && (
                      <p className="text-[11.5px] leading-relaxed text-faint [overflow-wrap:anywhere]">
                        {registry.collections[c].description}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="mt-auto flex shrink-0 flex-wrap items-center gap-2 pt-2">
            {canManage && (
              <button
                type="button"
                className="os-btn"
                onClick={() => ui.openNewSpace(selected.nsid)}
              >
                new space of this type
              </button>
            )}
            <a
              className="os-btn-quiet"
              href={`https://atproto.at/lexicon/${selected.nsid}`}
              target="_blank"
              rel="noreferrer"
            >
              full lexicon in taproot
            </a>
          </div>
        </div>
      ) : (
        /* ---- the directory ---- */
        <>
          <div className="flex shrink-0 items-center gap-2 border-b border-line px-3.5 py-2">
            <SearchIcon size={12} className="shrink-0 text-faint" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="filter space types"
              spellCheck={false}
              className="os-line-input w-full !py-1"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {!registry.ok && !registry.loading && (
              <p className="px-4 py-4 text-[13px] text-mut">Can&apos;t reach the registry.</p>
            )}
            {registry.ok && matchCount === 0 && (
              <p className="px-4 py-4 text-[13px] text-mut [overflow-wrap:anywhere]">
                Nothing matches &ldquo;{filter}&rdquo;.
              </p>
            )}
            {grouped.map((g) => (
              <div key={g.domain}>
                <div className="os-glabel px-4 pb-1.5 pt-3">
                  {g.domain} &middot; {g.types.length}
                </div>
                {g.types.map((t) => (
                  <button
                    key={t.nsid}
                    type="button"
                    onClick={() => setSelected(t)}
                    onContextMenu={(e) =>
                      ctx.open(e, [
                        { label: "Open", onSelect: () => setSelected(t) },
                        { label: "New space of this type", onSelect: () => ui.openNewSpace(t.nsid), disabled: !canManage },
                        { label: "Copy NSID", sep: true, onSelect: () => void copyText(t.nsid) },
                        { label: "Lexicon in Taproot", href: `https://atproto.at/lexicon/${t.nsid}` },
                      ])
                    }
                    className="flex w-full flex-col gap-0.5 border-b border-line/60 px-4 py-2.5 text-left hover:bg-hover"
                  >
                    <span className="flex w-full flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                      {/* NSID first */}
                      <span className="identifier min-w-0 text-[12px] font-medium text-ink">
                        {t.nsid}
                      </span>
                      {t.name && (
                        <span className="min-w-0 flex-1 text-[11px] text-faint [overflow-wrap:anywhere]">
                          {t.name}
                        </span>
                      )}
                      <span className="font-mono text-[9.5px] text-faint">
                        {t.collections.length} collection{t.collections.length === 1 ? "" : "s"}
                      </span>
                    </span>
                    {t.description && (
                      <p className="text-[11.5px] leading-relaxed text-mut [overflow-wrap:anywhere]">
                        {t.description}
                      </p>
                    )}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </>
      )}
      {ctx.element}
    </OsWindowFrame>
  );
}
