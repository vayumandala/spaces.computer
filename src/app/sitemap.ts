import type { MetadataRoute } from "next";
import { SITE_ORIGIN } from "@/lib/site";

/** The pages worth finding: the desktop and the two reading pages. */
export const SITEMAP_PATHS = ["/", "/privacy", "/terms"] as const;

export default function sitemap(): MetadataRoute.Sitemap {
  return SITEMAP_PATHS.map((path) => ({ url: `${SITE_ORIGIN}${path}` }));
}
