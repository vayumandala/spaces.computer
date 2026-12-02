import type { MetadataRoute } from "next";
import { SITE_ORIGIN } from "@/lib/site";

/**
 * Crawlers may read the pages in the sitemap. They are kept out of the
 * record explorer, which has an address for every record on the network,
 * and out of the sign-in and data addresses, which hold nothing to index.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/api/", "/auth/", "/uri/"] },
    sitemap: `${SITE_ORIGIN}/sitemap.xml`,
  };
}
