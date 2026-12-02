import { loadLexiconDoc } from "@/lib/lexicon/registry";

/** A single lexicon doc (or null) for the composer's schema skeletons. */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ nsid: string }> },
) {
  const { nsid } = await ctx.params;
  let decoded = nsid;
  try {
    decoded = decodeURIComponent(nsid);
  } catch {
    // keep as-is
  }
  try {
    const doc = await loadLexiconDoc(decoded);
    return Response.json({ doc });
  } catch (e) {
    return Response.json(
      { doc: null, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
