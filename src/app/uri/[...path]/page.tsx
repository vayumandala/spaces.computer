import { redirect } from "next/navigation";
import { identifierFromRouteSegments, linkPath } from "@/lib/spaces/uri";

/**
 * A link in the shape Copy link used to give:
 * /uri/at:space/authority/type/skey[/author/collection/rkey]. The address
 * sits in the path, so the server sees it. The browser is sent on to the
 * shape that keeps it after the #, which is the one the desktop opens.
 */
export default async function UriPage({
  params,
}: {
  params: Promise<{ path: string[] }>;
}) {
  const { path } = await params;
  const uri = identifierFromRouteSegments(path);
  redirect(uri ? linkPath(uri) : "/");
}
