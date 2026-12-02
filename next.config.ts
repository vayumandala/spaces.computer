import type { NextConfig } from "next";

const dev = process.env.NODE_ENV !== "production";

// The one address the app lives at. Sign-in returns here and the syncer
// accepts requests only from here, so any other name for the site has to
// send people on, not serve the app a second time.
const siteOrigin = (process.env.NEXT_PUBLIC_SITE_ORIGIN?.trim() || "https://spaces.computer").replace(/\/+$/, "");
// The www name as a pattern for a request's host. Next compares the host
// without its port and reads the value as a regular expression, so the name
// is taken without a port and its dots are escaped.
const wwwHost = `www.${new URL(siteOrigin).hostname}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The app reads from any PDS and opens connections to the syncer and other
// hosts, so connect, image and media sources cannot be an allowlist; the
// policy pins everything else. Next emits inline bootstrap scripts, and
// next/font self-hosts its fonts, so no font host is needed. PDFs preview in
// an iframe on a blob: URL.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "media-src 'self' https: data: blob:",
  "font-src 'self'",
  `connect-src 'self' blob: https: wss:${dev ? " ws:" : ""}`,
  "frame-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  // Records reference blobs on arbitrary PDS hosts; next/image cannot
  // whitelist them, so images are served as plain <img>.
  images: { unoptimized: true },
  poweredByHeader: false,
  async redirects() {
    // www is the name people type out of habit. A browser treats it as a
    // different site, where a sign-in that returns to the main address
    // could not finish.
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: wwwHost }],
        destination: `${siteOrigin}/:path*`,
        permanent: true,
      },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          // Atmosphere, in Sanskrit (vāyumaṇḍala); header values are ASCII.
          { key: "X-Powered-By", value: "vayumandala" },
        ],
      },
      // The worker is checked for a new version on every load, never held back by a cache.
      { source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache" }] },
    ];
  },
};

export default nextConfig;
