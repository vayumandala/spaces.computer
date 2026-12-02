"use client";

/** The vāyumaṇḍala mark: the alchemical Air sign in a ring over an animated canvas. */

import { useEffect, useRef } from "react";

function hexToRgb(hex: string): [number, number, number] {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const tint = (rgb: number[], amt: number) => rgb.map((c) => Math.min(255, c + amt));

export function VayuLogo({
  size = 30,
  label = false,
  color = "#3b9eff",
  ink = "currentColor",
  className,
}: {
  size?: number;
  label?: boolean;
  /** The atmosphere behind the mark. */
  color?: string;
  /** The ring and glyph. */
  ink?: string;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasSize = Math.round(size * 3.4);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const S = canvasSize;
    const cx = S / 2;
    const cy = S / 2;
    const [r, g, b] = hexToRgb(color);
    const layers = [
      { r: 0.34 * S, color: [r, g, b], op: 0.09, phase: 0.0, sp: 0.7 },
      { r: 0.24 * S, color: tint([r, g, b], 30), op: 0.13, phase: 0.5, sp: 1.1 },
      { r: 0.15 * S, color: tint([r, g, b], 60), op: 0.2, phase: 1.0, sp: 0.9 },
    ];
    let raf = 0;
    const draw = () => {
      ctx.clearRect(0, 0, S, S);
      const t = Date.now() / 1000;
      for (const L of layers) {
        const breathe = Math.sin(t * 0.3 + L.phase) * 0.08;
        const radius = L.r * (0.92 + breathe);
        const flicker =
          0.7 + Math.sin(t * L.sp) * 0.15 + Math.sin(t * L.sp * 2.3) * 0.15;
        for (let bl = 0; bl < 3; bl++) {
          const rr = radius + bl * (S * 0.075);
          const grad = ctx.createRadialGradient(cx, cy, rr * 0.4, cx, cy, rr);
          const op = L.op * flicker * (1 - bl * 0.3);
          grad.addColorStop(0, "transparent");
          grad.addColorStop(0.5, `rgba(${L.color.join(",")},${op})`);
          grad.addColorStop(1, "transparent");
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(cx, cy, rr, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      const coreR = S * 0.06 + Math.sin(t * 0.4) * (S * 0.01);
      const cg = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR);
      cg.addColorStop(0, `rgba(${tint([r, g, b], 60).join(",")},0.6)`);
      cg.addColorStop(0.3, `rgba(${tint([r, g, b], 30).join(",")},0.2)`);
      cg.addColorStop(1, "transparent");
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
      ctx.fill();
      raf = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [canvasSize, color]);

  return (
    <span
      role="img"
      aria-label="vāyumaṇḍala"
      className={className}
      style={{ display: "inline-flex", alignItems: "center", gap: "0.6em", verticalAlign: "middle" }}
    >
      <span
        style={{
          position: "relative",
          display: "inline-grid",
          placeItems: "center",
          width: size,
          height: size,
        }}
      >
        <canvas
          ref={canvasRef}
          width={canvasSize}
          height={canvasSize}
          style={{
            position: "absolute",
            left: "50%",
            top: "50%",
            transform: "translate(-50%, -50%)",
            width: canvasSize,
            height: canvasSize,
            pointerEvents: "none",
          }}
        />
        <span
          aria-hidden
          style={{
            position: "relative",
            zIndex: 1,
            width: size,
            height: size,
            border: `1px solid color-mix(in srgb, ${ink} 55%, transparent)`,
            borderRadius: "50%",
            display: "grid",
            placeItems: "center",
            fontSize: Math.round(size * 0.5),
            lineHeight: 1,
            color: ink,
            paddingBottom: Math.max(1, Math.round(size * 0.06)),
          }}
        >
          🜁
        </span>
      </span>
      {label && (
        <span style={{ fontSize: Math.round(size * 0.52), letterSpacing: "0.01em", color: ink }}>
          <b style={{ fontWeight: 700 }}>vāyu</b>maṇḍala
        </span>
      )}
    </span>
  );
}
