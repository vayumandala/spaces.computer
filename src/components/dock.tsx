"use client";

/**
 * The dock shows open windows as icons, plus two fixed shortcuts: search and
 * Settings. Clicking an icon focuses its window. Icons magnify under the
 * pointer and show their name. Magnification is off with reduced motion.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useResolvedHandles } from "@/lib/hooks/use-spaces";
import { closeAllSaved, closeWindowSaved, useWindows, type OsWin } from "@/stores/windows";
import { useActiveSession } from "@/stores/auth";
import { useUi } from "./ui-context";
import { lastSegment, spaceTypeName, useRegistry } from "./registry";
import { formatSpaceRecordUri, parseAtIdentifier } from "@/lib/spaces/uri";
import { atprotoAtUrl } from "./registry";
import { copyText, useCtxMenu, type CtxItem } from "./context-menu";
import { reverseDomain } from "./use-volumes";
import { BookmarkIcon, ChatIcon, ContactsIcon, FileIcon, FolderIcon, GlyphIcon, InfoIcon, InviteIcon, JournalIcon, CalendarIcon, NetworkDriveIcon, NoteIcon, SearchIcon, SlidersIcon, TasksIcon, TerminalIcon } from "./icons";

const LEVEL_BAR: Record<string, string> = {
  space: "bg-red",
  folder: "bg-green",
  record: "bg-blue",
  // Apps aren't part of the RGB levels, so they use the accent color like their windows.
  notes: "bg-accent",
  invites: "bg-accent",
  contacts: "bg-accent",
  tasks: "bg-accent",
  journal: "bg-accent",
  calendar: "bg-accent",
  bookmarks: "bg-accent",
  console: "bg-accent",
  chats: "bg-accent",
  chat: "bg-accent",
  feedback: "bg-accent",
  settings: "bg-accent",
};

/** Extra scale for the icon directly under the pointer. */
const MAGNIFY = 0.5;
/** Magnification falloff distance, in pixels. */
const REACH = 54;
/** How far the largest icon rises. */
const LIFT = 5;
/** Minimum gap between the name bubble and the screen edge. */
const EDGE = 8;

/** Screen position of an icon: the center of its unscaled box, and the dock's top. */
function anchorOf(dock: HTMLElement, item: HTMLElement): { x: number; top: number } {
  const rect = dock.getBoundingClientRect();
  return { x: rect.left - dock.scrollLeft + item.offsetLeft + item.offsetWidth / 2, top: rect.top };
}

function windowLabel(
  w: OsWin,
  name: (uri: string) => string,
  person: (did: string) => string,
): string {
  if (w.kind === "space") return name(w.spaceUri);
  if (w.kind === "folder") return lastSegment(w.collection!);
  if (w.kind === "record") return w.rkey!;
  if (w.kind === "domain") return reverseDomain(w.domain!);
  if (w.kind === "info") return `${w.rkey} info`;
  if (w.kind === "notes") return "Notes";
  if (w.kind === "file") return w.title ?? w.rkey!;
  if (w.kind === "preview") return w.title ?? "image";
  if (w.kind === "shared-folder") return w.title ?? "Shared folder";
  if (w.kind === "drive") return "Spaces";
  if (w.kind === "contacts") return "Contacts";
  if (w.kind === "tasks") return "Tasks";
  if (w.kind === "journal") return "Journal";
  if (w.kind === "calendar") return "Calendar";
  if (w.kind === "bookmarks") return "Bookmarks";
  if (w.kind === "console") return "Console";
  if (w.kind === "chats") return "Chat";
  if (w.kind === "invites") return "Invites";
  if (w.kind === "chat") return w.peer ? person(w.peer) : name(w.spaceUri);
  if (w.kind === "feedback") return "Feedback";
  if (w.kind === "settings") return "Settings";
  return "lexicon.store";
}

/** Window type label shown under its name. */
function windowKind(w: OsWin): string | null {
  if (w.kind === "space") return "space";
  if (w.kind === "folder") return "folder";
  if (w.kind === "record") return "record";
  if (w.kind === "domain") return "domain";
  if (w.kind === "file") return "file";
  if (w.kind === "preview") return "image";
  if (w.kind === "shared-folder") return "shared folder";
  if (w.kind === "drive") return "network";
  if (w.kind === "chat") return "chat";
  return null;
}

function WindowGlyph({ w }: { w: OsWin }) {
  if (w.kind === "space") return <FolderIcon size={18} className="text-red/85" />;
  if (w.kind === "folder") return <FolderIcon size={18} className="text-green/85" />;
  if (w.kind === "shared-folder") return <FolderIcon size={18} className="text-accent" />;
  if (w.kind === "domain") return <FolderIcon size={18} className="text-ink-2" />;
  if (w.kind === "record") return <FileIcon size={17} className="text-blue/85" />;
  if (w.kind === "info") return <InfoIcon size={17} className="text-ink-2" />;
  if (w.kind === "notes") return <NoteIcon size={17} className="text-ink-2" />;
  if (w.kind === "file") return <FileIcon size={17} className="text-blue/85" />;
  if (w.kind === "preview") return <FileIcon size={17} className="text-blue/85" />;
  if (w.kind === "drive") return <NetworkDriveIcon size={18} className="text-red/85" />;
  if (w.kind === "contacts") return <ContactsIcon size={17} className="text-ink-2" />;
  if (w.kind === "tasks") return <TasksIcon size={17} className="text-ink-2" />;
  if (w.kind === "journal") return <JournalIcon size={17} className="text-ink-2" />;
  if (w.kind === "calendar") return <CalendarIcon size={17} className="text-ink-2" />;
  if (w.kind === "bookmarks") return <BookmarkIcon size={17} className="text-ink-2" />;
  if (w.kind === "console") return <TerminalIcon size={17} className="text-ink-2" />;
  if (w.kind === "chats") return <ChatIcon size={17} className="text-ink-2" />;
  if (w.kind === "chat") return <ChatIcon size={17} className="text-ink-2" />;
  if (w.kind === "invites") return <InviteIcon size={17} className="text-ink-2" />;
  if (w.kind === "settings") return <SlidersIcon size={17} className="text-ink-2" />;
  if (w.kind === "feedback") return <ChatIcon size={17} className="text-ink-2" />;
  return <GlyphIcon size={17} className="text-accent" />;
}

interface DockEntry {
  /** Unique across the dock. Window ids and shortcuts share one list, and
      the Notes and lexicon.store windows have ids "notes" and "lexicons". */
  key: string;
  label: string;
  sub: string | null;
  icon: ReactNode;
  bar: string | null;
  dim: boolean;
  sep: boolean;
  onClick: () => void;
  /** Context menu items. */
  menu: CtxItem[];
}

/** The at:// URI a window shows, if any. */
function windowUri(w: OsWin): string | null {
  if (w.kind === "record" || w.kind === "info" || w.kind === "file") {
    return formatSpaceRecordUri(w.spaceUri, w.author!, w.collection!, w.rkey!);
  }
  if (w.kind === "domain") return null;
  return w.spaceUri || null;
}

export function Dock() {
  const wins = useWindows((s) => s.wins);
  const focus = useWindows((s) => s.focus);
  const openSettings = useWindows((s) => s.openSettings);
  const ctx = useCtxMenu();
  const registry = useRegistry();
  const ui = useUi();
  const session = useActiveSession();

  const scroller = useRef<HTMLDivElement | null>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const frame = useRef(0);
  const [scales, setScales] = useState<number[]>([]);
  /** Key of the hovered entry. Its label is read fresh on each render. */
  const [hover, setHover] = useState<{ key: string; x: number; top: number } | null>(null);
  const bubble = useRef<HTMLDivElement | null>(null);
  /** Horizontal shift to keep the bubble on screen. Its pointer stays on the icon. */
  const [nudge, setNudge] = useState(0);
  const [still, setStill] = useState(false);
  /** Use Command for the mount shortcut on Apple devices, Control elsewhere. */
  const [mac, setMac] = useState(false);
  useEffect(() => setMac(/Mac|iPhone|iPad/.test(navigator.platform)), []);

  useEffect(() => {
    const m = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => {
      setStill(m.matches);
      if (!m.matches) return;
      // Reduced motion turned on mid-animation. Reset the icons and cancel
      // the queued frame.
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      setScales([]);
    };
    sync();
    m.addEventListener("change", sync);
    return () => m.removeEventListener("change", sync);
  }, []);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  /**
   * Scales each icon by its distance from the pointer. Uses layout offsets,
   * which transforms don't affect, so a scaled icon doesn't change its own
   * measurement.
   */
  const magnify = useCallback(
    (clientX: number | null) => {
      const el = scroller.current;
      if (!el || clientX === null || still) return setScales([]);
      const rect = el.getBoundingClientRect();
      const origin = rect.left - el.scrollLeft;
      setScales(
        items.current.map((item) => {
          if (!item) return 1;
          const centre = origin + item.offsetLeft + item.offsetWidth / 2;
          const d = (clientX - centre) / REACH;
          return 1 + MAGNIFY * Math.exp(-(d * d));
        }),
      );
    },
    [still],
  );

  const onMove = (e: React.PointerEvent) => {
    const x = e.clientX;
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      magnify(x);
    });
  };

  /** Shows the icon's name in a bubble above the dock. */
  const nameIt = (i: number, key: string) => {
    const el = scroller.current;
    const item = items.current[i];
    if (!el || !item) return;
    setHover({ key, ...anchorOf(el, item) });
  };

  // Frontmost visible window. Minimized windows keep their z but don't count.
  const visible = wins.filter((w) => !w.min);
  const frontId =
    visible.length > 0 ? visible.reduce((a, b) => (a.z > b.z ? a : b)).id : null;
  const name = (uri: string) => {
    const parsed = parseAtIdentifier(uri);
    return parsed.kind === "space"
      ? spaceTypeName(registry, parsed.spaceType)
      : uri;
  };
  // Chat windows are named after the other person, so resolve their handles.
  const peers = wins.flatMap((w) => (w.kind === "chat" && w.peer ? [w.peer] : []));
  const peerHandles = useResolvedHandles(peers);
  const person = (did: string) => {
    const h = peerHandles.data?.[did];
    return h && h !== did ? `@${h}` : did;
  };
  const ordered = [...wins].sort((a, b) => a.id.localeCompare(b.id));

  const entries: DockEntry[] = [
    ...ordered.map((w) => {
      const uri = windowUri(w);
      return {
        key: w.id,
        label: windowLabel(w, name, person),
        sub: w.min ? "minimized" : windowKind(w),
        icon: <WindowGlyph w={w} />,
        bar: LEVEL_BAR[w.kind] ?? "bg-line-strong",
        dim: w.id !== frontId,
        sep: false,
        onClick: () => focus(w.id),
        menu: [
          { label: w.min ? "Bring back" : "Bring to front", onSelect: () => focus(w.id) },
          ...(uri
            ? [
                { label: "Copy at:// URI", onSelect: () => void copyText(uri) },
                { label: "Inspect in Taproot", href: atprotoAtUrl(uri) },
              ]
            : []),
          { label: "Close", sep: true, danger: true, onSelect: () => void closeWindowSaved(w.id) },
          ...(wins.length > 1
            ? [{ label: "Close all windows", danger: true, onSelect: () => void closeAllSaved() }]
            : []),
        ] as CtxItem[],
      };
    }),
    ...(session
      ? [
          {
            key: "shortcut:mount",
            label: "Mount a space",
            sub: mac ? "⌘K" : "Ctrl+K",
            icon: <SearchIcon size={16} className="text-mut" />,
            bar: null,
            dim: true,
            // Separate the shortcuts from the open windows.
            sep: ordered.length > 0,
            onClick: ui.openMount,
            menu: [{ label: "Mount a space", onSelect: ui.openMount }],
          },
          {
            key: "shortcut:settings",
            label: "Settings",
            sub: null,
            icon: <SlidersIcon size={17} className="text-mut" />,
            bar: null,
            dim: true,
            sep: false,
            onClick: openSettings,
            menu: [{ label: "Open Settings", onSelect: openSettings }],
          },
        ]
      : []),
  ];

  // Look up the entry on each render, so a handle that resolves while the
  // bubble is open replaces the DID.
  const named = hover ? (entries.find((e) => e.key === hover.key) ?? null) : null;
  const namedLabel = named?.label;
  const namedSub = named?.sub;
  /** The hovered window was closed. */
  const gone = !!hover && !named;
  /** Icon order, to detect when opening or closing a window moves the hovered icon. */
  const order = entries.map((e) => e.key).join("\n");

  // Long names wrap, and the bubble shifts inward if it would cross a screen edge.
  useLayoutEffect(() => {
    if (gone) {
      setHover(null);
      return;
    }
    const el = bubble.current;
    if (!el || !hover) {
      setNudge(0);
      return;
    }
    // If the icon moved, move the bubble with it.
    const dock = scroller.current;
    const item = items.current[order.split("\n").indexOf(hover.key)];
    if (dock && item) {
      const at = anchorOf(dock, item);
      if (at.x !== hover.x || at.top !== hover.top) {
        setHover({ key: hover.key, ...at });
        return;
      }
    }
    const half = el.offsetWidth / 2;
    const left = Math.min(Math.max(hover.x, EDGE + half), window.innerWidth - EDGE - half);
    setNudge(left - hover.x);
  }, [hover, gone, namedLabel, namedSub, order]);

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-2.5 z-50 hidden justify-center md:flex">
      {hover && named && (
        <div
          ref={bubble}
          className="pointer-events-none fixed z-[60] w-max max-w-[min(20rem,calc(100vw_-_1rem))] -translate-x-1/2 rounded-md border border-line bg-sheet px-2 py-1 text-center shadow-[var(--window-shadow)]"
          style={{ left: hover.x + nudge, bottom: window.innerHeight - hover.top + 9 }}
        >
          <span className="block text-[11.5px] leading-tight text-ink [overflow-wrap:anywhere]">
            {named.label}
          </span>
          {named.sub && (
            <span className="block font-mono text-[9px] leading-tight text-faint [overflow-wrap:anywhere]">
              {named.sub}
            </span>
          )}
          <span
            className="absolute top-full h-1.5 w-1.5 -translate-x-1/2 -translate-y-[3.5px] rotate-45 border-b border-r border-line bg-sheet"
            style={{ left: `calc(50% - ${nudge}px)` }}
            aria-hidden
          />
        </div>
      )}
      {/* With many windows the dock scrolls horizontally. */}
      <div
        ref={scroller}
        onPointerMove={onMove}
        onPointerLeave={() => {
          setScales([]);
          setHover(null);
        }}
        /* relative, because magnification and the label use each icon's
           offsetLeft, which needs a positioned parent. */
        className="pointer-events-auto relative flex max-w-[86vw] items-end gap-1 overflow-x-auto rounded-xl border border-line bg-sheet/90 px-2 pb-1.5 pt-3.5 shadow-[var(--window-shadow)]"
      >
        {entries.map((e, i) => {
          const s = scales[i] ?? 1;
          return (
            <div key={e.key} className="flex items-end">
              {e.sep && <div className="mx-1 h-6 w-px self-center bg-line" aria-hidden />}
              <button
                ref={(el) => {
                  items.current[i] = el;
                }}
                type="button"
                aria-label={e.label}
                className="flex shrink-0 flex-col items-center gap-1 rounded-lg px-1.5 pb-0.5"
                onClick={() => e.onClick()}
                onContextMenu={(ev) => ctx.open(ev, e.menu)}
                onMouseEnter={() => nameIt(i, e.key)}
                onFocus={() => nameIt(i, e.key)}
                onBlur={() => setHover(null)}
              >
                <span
                  className="block origin-bottom transition-transform duration-100 ease-out motion-reduce:transition-none"
                  style={{ transform: `translateY(${-(s - 1) * LIFT * 2}px) scale(${s})` }}
                >
                  {e.icon}
                </span>
                <span
                  className={`h-[2.5px] w-4 rounded-full ${e.bar ?? ""} ${
                    e.bar && e.dim ? "opacity-40" : ""
                  }`}
                  aria-hidden
                />
              </button>
            </div>
          );
        })}
      </div>
      {ctx.element}
    </div>
  );
}
