"use client";

/**
 * Freezes animated wallpapers when prefers-reduced-motion is on. An
 * animated image (such as a GIF) is drawn once to a canvas and that frame
 * is used instead. Other images pass through unchanged.
 */

import { useEffect, useState, useSyncExternalStore } from "react";

const REDUCE = "(prefers-reduced-motion: reduce)";

function reduceMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia(REDUCE).matches;
}

function subscribeReduce(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const mq = window.matchMedia(REDUCE);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

const serverReduce = () => false;

/**
 * Whether the system's reduced-motion setting is on. This follows the OS
 * setting and updates live when it changes.
 */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReduce, reduceMotion, serverReduce);
}

/** Formats that can animate. Other formats pass through. */
const ANIMATED = new Set(["image/gif", "image/webp", "image/apng"]);

/** The image's MIME type, from a data URL prefix or the blob behind a blob URL. */
async function mimeOf(url: string): Promise<string | null> {
  const data = /^data:([^;,]+)[;,]/.exec(url);
  if (data) return data[1].toLowerCase();
  if (url.startsWith("blob:")) {
    try {
      const blob = await (await fetch(url)).blob();
      return blob.type.toLowerCase() || null;
    } catch {
      return null;
    }
  }
  return null;
}

async function firstFrame(url: string): Promise<string | null> {
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx || !canvas.width || !canvas.height) return null;
  ctx.drawImage(img, 0, 0);
  try {
    return canvas.toDataURL("image/png");
  } catch {
    return null; // tainted canvas (cross-origin), so leave it animated
  }
}

export function useStillWallpaper(url: string | null): string | null {
  const reduce = useReducedMotion();
  const [still, setStill] = useState<string | null>(null);

  useEffect(() => {
    // Clear the previous wallpaper's frame so it isn't shown for the new one.
    setStill(null);
    if (!url || !reduce) return;
    let cancelled = false;
    void (async () => {
      const mime = await mimeOf(url);
      // Only freeze formats that can animate.
      if (!mime || !ANIMATED.has(mime)) return;
      const frame = await firstFrame(url);
      if (!cancelled) setStill(frame);
    })();
    return () => {
      cancelled = true;
    };
  }, [url, reduce]);

  return reduce && still ? still : url;
}
