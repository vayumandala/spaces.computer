"use client";

/**
 * Desktop icons: one per app and a Spaces drive for all other spaces. Drag
 * to rearrange (saved per account), click to open, right-click for the
 * menu. Badges show unread chats and waiting invites.
 */

import { useEffect, useRef, useState } from "react";
import { useWindows } from "@/stores/windows";
import { opensOnSingleClick } from "./registry";
import { ErrorLine, failure } from "./error-line";
import { useVolumes, type Volume } from "./use-volumes";
import { useUi } from "./ui-context";
import { useCtxMenu } from "./context-menu";
import { BookmarkIcon, ChatIcon, CloseIcon, ContactsIcon, FolderIcon, InviteIcon, JournalIcon, CalendarIcon, MountIcon, NetworkDriveIcon, NoteIcon, TasksIcon, TerminalIcon } from "./icons";
import { invitationKindOf } from "@/lib/spaces/invitations";
import { ICON_H, ICON_W, NARROW, phoneSlot } from "./desktop-layout";
import { useWaitingInvites } from "./invites-window";
import { CHAT_TYPE, useConversations } from "@/lib/spaces/chat";
import { useUnreadCount } from "@/lib/hooks/use-unread";
import { normalizeSpaceUri } from "@/lib/spaces/uri";

type Positions = Record<string, { x: number; y: number }>;

function storageKey(did: string) {
  return `os-icons:${did}`;
}

function loadPositions(did: string): Positions {
  try {
    const raw = localStorage.getItem(storageKey(did));
    // Normalize keys saved before the at:space/ form.
    return raw ? Object.fromEntries(Object.entries(JSON.parse(raw) as Positions).map(([k, v]) => [normalizeSpaceUri(k), v])) : {};
  } catch {
    return {};
  }
}

function savePositions(did: string, positions: Positions) {
  try {
    localStorage.setItem(storageKey(did), JSON.stringify(positions));
  } catch {
    // storage unavailable, so the layout won't persist
  }
}

/** Drag/click/menu behavior shared by every desktop icon. */
function DesktopIcon({
  style,
  selected,
  onSelect,
  onOpen,
  onMoved,
  onMenu,
  children,
}: {
  style: React.CSSProperties;
  selected: boolean;
  onSelect: () => void;
  onOpen: () => void;
  /** Omitted where the layout is managed, which disables dragging. */
  onMoved?: (x: number, y: number) => void;
  onMenu: (e: React.MouseEvent) => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ startX: number; startY: number; moved: boolean } | null>(null);
  /** Set after a drag so the click the browser fires after pointerup is ignored. */
  const suppressClick = useRef(false);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || !onMoved) return;
    drag.current = { startX: e.clientX, startY: e.clientY, moved: false };
    ref.current?.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || !ref.current) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    ref.current.style.transform = `translate(${dx}px, ${dy}px)`;
    ref.current.style.zIndex = "5";
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d || !ref.current) return;
    ref.current.style.transform = "";
    ref.current.style.zIndex = "";
    if (!d.moved) return;
    suppressClick.current = true;
    const parent = ref.current.parentElement!;
    const parentRect = parent.getBoundingClientRect();
    const rect = ref.current.getBoundingClientRect();
    const x = Math.min(
      Math.max(rect.left - parentRect.left + (e.clientX - d.startX), 0),
      parentRect.width - ICON_W,
    );
    const y = Math.min(
      Math.max(rect.top - parentRect.top + (e.clientY - d.startY), 0),
      parentRect.height - ICON_H,
    );
    onMoved?.(x, y);
  };

  return (
    <button
      ref={ref}
      type="button"
      /* marks an occupied desktop spot for code that places new icons */
      data-desk-icon=""
      style={style}
      className={`pointer-events-auto absolute flex w-[118px] flex-col items-center gap-1.5 rounded-lg p-2 text-center focus-visible:bg-hover ${selected ? "bg-accent-soft" : "hover:bg-hover"}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onClick={(e) => {
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        // Click selects and double-click opens (tap opens on touch).
        if (opensOnSingleClick(e.detail)) onOpen();
        else onSelect();
      }}
      onDoubleClick={() => onOpen()}
      onContextMenu={onMenu}
    >
      {children}
    </button>
  );
}

/** Desktop labels have their own background so they read on any wallpaper. */
function DeskLabel({ name, sub }: { name: string; sub?: string }) {
  return (
    <span className="w-full">
      <span className="inline-block max-w-full rounded-md bg-sheet/80 px-1.5 py-0.5 backdrop-blur-sm">
        <span className="block text-[11.5px] text-ink [overflow-wrap:anywhere]">{name}</span>
        {sub && <span className="block text-[9px] text-mut">{sub}</span>}
      </span>
    </span>
  );
}

export function VolumeGlyph({
  volume,
  open,
  authorityHandle,
}: {
  volume: Volume;
  open: boolean;
  authorityHandle: string | null;
}) {
  return (
    <>
      <span className="relative">
        {/* space level is red in the RGB level colors */}
        <FolderIcon
          size={48}
          className={open ? "text-red" : "text-red/75"}
          fill={open ? "var(--red-soft)" : "var(--panel)"}
        />
        {volume.spaceType === CHAT_TYPE && (
          /* chat space, marked as a conversation */
          <span className="absolute -left-0.5 bottom-0.5 flex size-4 items-center justify-center rounded-full border border-blue/55 bg-sheet">
            <ChatIcon size={9} className="text-blue" strokeWidth={2.4} />
          </span>
        )}
        {!volume.hosted && (
          <span className="absolute -right-0.5 bottom-0.5 flex size-4 items-center justify-center rounded-full border border-green/55 bg-sheet">
            <MountIcon size={9} className="text-green" strokeWidth={2.4} />
          </span>
        )}
      </span>
      <span
        className={`font-mono text-[10.5px] leading-tight [overflow-wrap:anywhere] ${open ? "text-ink" : "text-ink-2"}`}
      >
        {volume.name}
        {volume.skey !== "self" && (
          <span className="identifier block text-[9px] text-faint">{volume.skey}</span>
        )}
        {!volume.hosted && (
          <span className="identifier block text-[9px] text-faint">
            {authorityHandle ? `@${authorityHandle}` : volume.authority}
          </span>
        )}
      </span>
    </>
  );
}

export function Volumes() {
  const { session, groups, query: spaces } = useVolumes();
  const wins = useWindows((s) => s.wins);
  const openDrive = useWindows((s) => s.openDrive);
  const openNotes = useWindows((s) => s.openNotes);
  const openContacts = useWindows((s) => s.openContacts);
  const openChats = useWindows((s) => s.openChats);
  const openTasks = useWindows((s) => s.openTasks);
  const openJournal = useWindows((s) => s.openJournal);
  const openCalendar = useWindows((s) => s.openCalendar);
  const openBookmarks = useWindows((s) => s.openBookmarks);
  const openConsole = useWindows((s) => s.openConsole);
  const openInvites = useWindows((s) => s.openInvites);
  const { requests: waiting } = useWaitingInvites();
  const chatRequests = waiting.filter((r) => invitationKindOf(r.space) === "chat").length;
  const inviteCount = waiting.length;
  const { conversations } = useConversations();
  const unreadChats = useUnreadCount(session?.did ?? null, conversations);
  const chatBadge = chatRequests + unreadChats;
  const ui = useUi();
  const ctx = useCtxMenu();

  const layerRef = useRef<HTMLDivElement>(null);
  const [positions, setPositions] = useState<Positions>({});
  const [selectedIcon, setSelectedIcon] = useState<string | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [layerSize, setLayerSize] = useState<{ w: number; h: number } | null>(null);

  const storeId = session?.did ?? "anon";
  useEffect(() => {
    setPositions(loadPositions(storeId));
  }, [storeId]);

  useEffect(() => {
    const el = layerRef.current;
    if (!el) return;
    const measure = () => setLayerSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Clicking outside an icon clears the selection. The layer is
  // pointer-events-none, so listen on the document.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-desk-icon]")) return;
      setSelectedIcon(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, []);

  // "Clean up icons" in the desktop context menu resets the layout.
  useEffect(() => {
    const onCleanup = () => {
      setPositions({});
      savePositions(storeId, {});
    };
    window.addEventListener("os:cleanup-icons", onCleanup);
    return () => window.removeEventListener("os:cleanup-icons", onCleanup);
  }, [storeId]);

  /** App icons plus one drive for all other spaces. */
  const items: { key: string; kind: "drive" | "notes" | "journal" | "calendar" | "tasks" | "bookmarks" | "contacts" | "chats" | "invites" | "console" }[] = [
    ...(session
      ? [
          { key: "notes", kind: "notes" as const },
          { key: "journal", kind: "journal" as const },
          { key: "calendar", kind: "calendar" as const },
          { key: "tasks", kind: "tasks" as const },
          { key: "bookmarks", kind: "bookmarks" as const },
          { key: "contacts", kind: "contacts" as const },
          { key: "chats", kind: "chats" as const },
          { key: "invites", kind: "invites" as const },
          { key: "console", kind: "console" as const },
        ]
      : []),
    { key: "drive", kind: "drive" as const },
  ];

  /**
   * Apps in columns down the left edge and the Spaces drive top right. On
   * narrow screens, one wrapping grid.
   */
  const defaults: Positions = {};
  if (layerSize) {
    if (layerSize.w < NARROW) {
      // Phone: one wrapping grid in item order.
      items.forEach((item, i) => {
        defaults[item.key] = phoneSlot(i, layerSize.w);
      });
    } else {
      // Apps down the left edge and the drive top right. Columns that would
      // overflow the bottom continue in the next column.
      const perColumn = Math.max(1, Math.floor((layerSize.h - 10) / ICON_H));
      let row = 0;
      let col = 0;
      for (const item of items) {
        if (item.kind === "drive") continue;
        defaults[item.key] = { x: 12 + col * (ICON_W + 12), y: 10 + row * ICON_H };
        row += 1;
        if (row >= perColumn) {
          row = 0;
          col += 1;
        }
      }
      defaults.drive = { x: Math.max(0, layerSize.w - ICON_W - 12), y: 10 };
    }
  }

  /** Identifies the error so a dismissed one stays dismissed. */
  const listError =
    spaces.error instanceof Error ? spaces.error.message : "unknown error";

  const moved = (key: string, x: number, y: number) => {
    const next = { ...positions, [key]: { x, y } };
    setPositions(next);
    savePositions(storeId, next);
  };

  return (
    <div ref={layerRef} className="pointer-events-none absolute inset-0">
      {session && spaces.isLoading && layerSize &&
        [0, 1, 2].map((i) => (
          <div
            key={i}
            className="absolute flex w-[118px] animate-pulse flex-col items-center gap-2 p-2"
            style={{ left: Math.max(0, layerSize.w - ICON_W - 12), top: 10 + i * ICON_H }}
          >
            <div className="size-12 rounded-lg bg-panel" />
            <div className="h-2 w-16 rounded bg-panel" />
          </div>
        ))}

      {/* Unsupported hosts get the desktop notice instead. Other errors get a
          window that can be dismissed or retried. */}
      {session &&
        spaces.isError &&
        session.spacesCapable !== false &&
        listError !== dismissedError && (
          <div className="pointer-events-auto absolute left-1/2 top-8 z-10 w-full max-w-sm -translate-x-1/2 px-4">
            <div className="os-window" data-front="true">
              <div className="os-titlebar !cursor-default">
                <button
                  type="button"
                  className="os-wbtn"
                  aria-label="Dismiss"
                  onClick={() => setDismissedError(listError)}
                >
                  <CloseIcon size={7} strokeWidth={3} />
                </button>
                <span className="text-[12px] font-semibold text-ink">Spaces</span>
              </div>
              <div className="p-4">
                <ErrorLine
                  {...failure("Couldn't list your spaces.", spaces.error)}
                  onRetry={() => void spaces.refetch()}
                />
              </div>
            </div>
          </div>
        )}

      {items.map((item) => {
        // Narrow screens use the computed layout, since a position saved on
        // a wide screen would be off the right edge and clipped.
        const narrow = !!layerSize && layerSize.w < NARROW;
        const p = narrow
          ? defaults[item.key]
          : (positions[item.key] ?? defaults[item.key]);
        if (!p) return null;

        if (item.kind === "notes") {
          return (
            <DesktopIcon
              key={item.key}
              style={{ left: p.x, top: p.y }}
              selected={selectedIcon === item.key}
              onSelect={() => setSelectedIcon(item.key)}
              onOpen={openNotes}
              onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
              onMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: openNotes }])}
            >
              {/* Color keeps icons readable on photos. Apps use the accent,
                  which Settings can change. Spaces and folders keep their
                  level colors. */}
              <NoteIcon size={42} className="text-accent" />
              <DeskLabel name="Notes" />
            </DesktopIcon>
          );
        }

        if (item.kind === "journal") {
          return (
            <DesktopIcon
              key={item.key}
              style={{ left: p.x, top: p.y }}
              selected={selectedIcon === item.key}
              onSelect={() => setSelectedIcon(item.key)}
              onOpen={openJournal}
              onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
              onMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: openJournal }])}
            >
              {/* app: accent color */}
              <JournalIcon size={42} className="text-accent" />
              <DeskLabel name="Journal" />
            </DesktopIcon>
          );
        }

        if (item.kind === "calendar") {
          return (
            <DesktopIcon
              key={item.key}
              style={{ left: p.x, top: p.y }}
              selected={selectedIcon === item.key}
              onSelect={() => setSelectedIcon(item.key)}
              onOpen={() => openCalendar()}
              onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
              onMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: () => openCalendar() }])}
            >
              {/* app: accent color */}
              <CalendarIcon size={42} className="text-accent" />
              <DeskLabel name="Calendar" />
            </DesktopIcon>
          );
        }

        if (item.kind === "console") {
          return (
            <DesktopIcon
              key={item.key}
              style={{ left: p.x, top: p.y }}
              selected={selectedIcon === item.key}
              onSelect={() => setSelectedIcon(item.key)}
              onOpen={openConsole}
              onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
              onMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: openConsole }])}
            >
              {/* tool for the whole tree, not one level: accent color */}
              <TerminalIcon size={42} className="text-accent" />
              <DeskLabel name="Console" />
            </DesktopIcon>
          );
        }

        if (item.kind === "tasks") {
          return (
            <DesktopIcon
              key={item.key}
              style={{ left: p.x, top: p.y }}
              selected={selectedIcon === item.key}
              onSelect={() => setSelectedIcon(item.key)}
              onOpen={openTasks}
              onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
              onMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: openTasks }])}
            >
              {/* app: accent color */}
              <TasksIcon size={42} className="text-accent" />
              <DeskLabel name="Tasks" />
            </DesktopIcon>
          );
        }

        if (item.kind === "bookmarks") {
          return (
            <DesktopIcon
              key={item.key}
              style={{ left: p.x, top: p.y }}
              selected={selectedIcon === item.key}
              onSelect={() => setSelectedIcon(item.key)}
              onOpen={() => openBookmarks()}
              onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
              onMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: () => openBookmarks() }])}
            >
              {/* app: accent color */}
              <BookmarkIcon size={42} className="text-accent" />
              <DeskLabel name="Bookmarks" />
            </DesktopIcon>
          );
        }

        if (item.kind === "contacts") {
          return (
            <DesktopIcon
              key={item.key}
              style={{ left: p.x, top: p.y }}
              selected={selectedIcon === item.key}
              onSelect={() => setSelectedIcon(item.key)}
              onOpen={openContacts}
              onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
              onMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: openContacts }])}
            >
              {/* app: accent color */}
              <ContactsIcon size={42} className="text-accent" />
              <DeskLabel name="Contacts" />
            </DesktopIcon>
          );
        }

        if (item.kind === "chats") {
          return (
            <DesktopIcon
              key={item.key}
              style={{ left: p.x, top: p.y }}
              selected={selectedIcon === item.key}
              onSelect={() => setSelectedIcon(item.key)}
              onOpen={openChats}
              onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
              onMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: openChats }])}
            >
              <span className="relative">
                {/* app: accent color */}
                <ChatIcon size={42} className="text-accent" />
                {chatBadge > 0 && (
                  <span className="absolute -right-1.5 -top-1 rounded-full bg-accent px-1.5 font-mono text-[9px] font-semibold text-on-accent">
                    {chatBadge}
                  </span>
                )}
              </span>
              <DeskLabel
                name="Chat"
                sub={
                  chatRequests > 0
                    ? `${chatRequests} ${chatRequests === 1 ? "request" : "requests"}`
                    : unreadChats > 0
                      ? `${unreadChats} unread`
                      : undefined
                }
              />
            </DesktopIcon>
          );
        }

        if (item.kind === "invites") {
          return (
            <DesktopIcon
              key={item.key}
              style={{ left: p.x, top: p.y }}
              selected={selectedIcon === item.key}
              onSelect={() => setSelectedIcon(item.key)}
              onOpen={openInvites}
              onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
              onMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: openInvites }])}
            >
              <span className="relative">
                {/* app: accent color */}
                <InviteIcon size={42} className="text-accent" />
                {inviteCount > 0 && (
                  <span className="absolute -right-1.5 -top-1 rounded-full bg-accent px-1.5 font-mono text-[9px] font-semibold text-on-accent">
                    {inviteCount}
                  </span>
                )}
              </span>
              <DeskLabel name="Invites" />
            </DesktopIcon>
          );
        }

        const count = groups.flatMap((g) => g.volumes).length;
        return (
          <DesktopIcon
            key={item.key}
            style={{ left: p.x, top: p.y }}
            selected={selectedIcon === item.key}
            onSelect={() => setSelectedIcon(item.key)}
            onOpen={openDrive}
            onMoved={narrow ? undefined : (x, y) => moved(item.key, x, y)}
            onMenu={(e) =>
              ctx.open(e, [
                { label: "Open", onSelect: openDrive },
                { label: "Mount a space…", sep: true, onSelect: ui.openMount, disabled: !session },
              ])
            }
          >
            <span className="relative">
              {/* holds spaces, so it uses the space level red */}
              <NetworkDriveIcon
                size={44}
                className={
                  wins.some((w) => w.id === "drive") ? "text-red" : "text-red/75"
                }
              />
              {count > 0 && (
                <span className="absolute -right-1 -top-1 rounded-full bg-sheet px-1.5 font-mono text-[9px] text-mut">
                  {count}
                </span>
              )}
            </span>
            {/* subtitle only when the badge can't show it */}
            <DeskLabel name="Spaces" sub={count === 0 ? "nothing mounted" : undefined} />
          </DesktopIcon>
        );
      })}

      {ctx.element}
    </div>
  );
}
