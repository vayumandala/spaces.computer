"use client";

/**
 * Adds a count to the tab title and a badge to the favicon when something
 * is waiting (chat requests, unread chats). Both reset when the count is
 * zero.
 */

import { useEffect } from "react";
import { SITE_NAME } from "@/lib/site";

const TITLE = SITE_NAME;
const SIZE = 64;

/** Every icon link on the page, with its original href. */
function iconLinks(): { link: HTMLLinkElement; original: string }[] {
  return [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')].map((link) => ({
    link,
    original: link.dataset.originalHref ?? (link.dataset.originalHref = link.href),
  }));
}

/** The base icon with a count badge drawn on, as a data URL. */
async function badgedIcon(count: number, accent: string): Promise<string | null> {
  const img = new Image();
  img.src = "/favicon-96x96.png";
  try {
    await img.decode();
  } catch {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, SIZE, SIZE);
  // Accent circle in the bottom right with the count. Above nine, a plain dot.
  const r = 15;
  const cx = SIZE - r - 2;
  const cy = SIZE - r - 2;
  ctx.beginPath();
  ctx.arc(cx, cy, r + 2, 0, Math.PI * 2);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = accent;
  ctx.fill();
  if (count <= 9) {
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 22px ui-monospace, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(count), cx, cy + 1);
  }
  return canvas.toDataURL("image/png");
}

export function useAttention(count: number) {
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = count > 0 ? `(${count}) ${TITLE}` : TITLE;
    const links = iconLinks();
    if (count === 0) {
      for (const { link, original } of links) link.href = original;
      return;
    }
    let cancelled = false;
    const accent =
      getComputedStyle(document.documentElement).getPropertyValue("--c").trim() || "#0c6d87";
    void badgedIcon(count, accent).then((url) => {
      if (cancelled || !url) return;
      for (const { link } of links) link.href = url;
    });
    return () => {
      cancelled = true;
    };
  }, [count]);
}
