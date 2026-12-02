/** A plain reading page: the privacy policy and the terms. */

import Link from "next/link";
import { SITE_NAME } from "@/lib/site";

/** Who runs spaces.computer. A fork replaces these along with both pages. */
export const OPERATOR = "vāyumaṇḍala";
export const OPERATOR_URL = "https://vayumandala.com";
export const OPERATOR_PLACE = "New Jersey, USA";
export const CONTACT_EMAIL = "hello@spaces.computer";

/** The operator's name, linked to its own site. */
export function Operator() {
  return <a href={OPERATOR_URL}>{OPERATOR}</a>;
}

export function LegalPage({
  title,
  updated,
  children,
}: {
  title: string;
  /** The day this text last changed, YYYY-MM-DD. */
  updated: string;
  children: React.ReactNode;
}) {
  return (
    <main className="h-dvh overflow-y-auto bg-[var(--bg)] px-4 py-10 text-ink">
      <article className="mx-auto flex max-w-[680px] flex-col gap-4 text-[14.5px] leading-relaxed [&_h2]:mt-6 [&_h2]:text-[16px] [&_h2]:font-semibold [&_li]:ml-5 [&_li]:list-disc [&_ul]:flex [&_ul]:flex-col [&_ul]:gap-1.5 [&_a]:underline">
        <nav className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] uppercase tracking-wider text-mut">
          <Link href="/">{SITE_NAME}</Link>
          <Link href="/privacy">privacy</Link>
          <Link href="/terms">terms</Link>
        </nav>
        <h1 className="text-[22px] font-semibold">{title}</h1>
        <p className="font-mono text-[11px] text-faint">Last changed {updated}</p>
        {children}
      </article>
    </main>
  );
}
