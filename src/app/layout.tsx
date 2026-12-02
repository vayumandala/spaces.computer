import type { Metadata, Viewport } from "next";
import { Inter, JetBrains_Mono, Space_Grotesk } from "next/font/google";
import { Providers } from "@/components/providers";
import { LINK_PREVIEW_IMAGE, SITE_NAME, SITE_ORIGIN } from "@/lib/site";
import { ACCENTS, ACCENT_KEY, THEME_KEY } from "@/lib/appearance-keys";
import { staleGuardScript } from "@/lib/stale-build";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});
const jetbrains = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-jetbrains",
  display: "swap",
});
const grotesk = Space_Grotesk({
  subsets: ["latin"],
  variable: "--font-grotesk",
  display: "swap",
});

// What it is comes first: a desktop for a person's spaces. The apps on it come second.
const tagline = "a desktop for your AT Protocol spaces";
const description =
  "A desktop for your AT Protocol spaces. Open any space you are in and browse its records as files. Mini spaces apps included.";

export const metadata: Metadata = {
  // Link previews need the picture's full address.
  metadataBase: new URL(SITE_ORIGIN),
  // Search results show the title, so the home page's says what the site is.
  // Link previews keep the bare name, with the description under it.
  title: {
    default: `${SITE_NAME} · ${tagline}`,
    template: `%s · ${SITE_NAME}`,
  },
  description,
  openGraph: {
    type: "website",
    siteName: SITE_NAME,
    title: SITE_NAME,
    description,
    images: [{ ...LINK_PREVIEW_IMAGE, type: "image/png", alt: SITE_NAME }],
  },
  twitter: {
    card: "summary_large_image",
    title: SITE_NAME,
    description,
    images: [{ ...LINK_PREVIEW_IMAGE, alt: SITE_NAME }],
  },
  manifest: "/manifest.webmanifest",
  icons: {
    other: [
      { rel: "icon", url: "/favicon-96x96.png", sizes: "96x96", type: "image/png" },
    ],
  },
};

export const viewport: Viewport = {
  themeColor: "#05060a",
  // The on-screen keyboard resizes the page instead of scrolling it (Chrome
  // on Android). Safari is handled in Desktop.
  interactiveWidget: "resizes-content",
};

// Applies the saved theme and accent before paint. With nothing saved, the
// system theme and default accent apply. Keys and preset names come from
// lib/appearance-keys.ts, which Settings also uses.
const themeScript = `try{var d=document.documentElement;var t=localStorage.getItem("${THEME_KEY}");if(t==="dark"||t==="light"){d.dataset.theme=t}var a=localStorage.getItem("${ACCENT_KEY}");if(a&&${JSON.stringify([...ACCENTS])}.indexOf(a)>=0){d.dataset.accent=a}}catch(e){}`;

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${inter.variable} ${jetbrains.variable} ${grotesk.variable}`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        {/* Reloads once when a deploy has replaced this page's scripts. See lib/stale-build.ts. */}
        <script dangerouslySetInnerHTML={{ __html: staleGuardScript }} />
      </head>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
