"use client";

/**
 * Contact for the reported account's host operator, shown after a report is
 * sent. Looked up only on request, because the lookup contacts the reported
 * account's host (and, for a did:web, its domain) and would reveal the
 * report. Used by chat and shared folder reports.
 */

import { useState } from "react";
import { hostContact, operatorMailto, type HostContact, type ReportInput } from "@/lib/moderation";

export function HostContactLine({ subject, sent }: { subject: string; sent: ReportInput }) {
  const [state, setState] = useState<"idle" | "asking" | { did: string; value: HostContact }>("idle");
  const ask = async () => {
    setState("asking");
    const value = await hostContact(subject);
    setState({ did: subject, value });
  };
  const contact = typeof state === "object" && state.did === subject ? state.value : null;

  if (!contact) {
    return (
      <span className="text-[12px] leading-relaxed text-mut">
        <button type="button" className="os-link cursor-pointer" disabled={state === "asking"} onClick={() => void ask()}>
          {state === "asking" ? "looking up their host" : "contact their host"}
        </button>
      </span>
    );
  }
  const mailto = contact.email ? operatorMailto(contact.email, sent) : null;
  if (!contact.email || !mailto) {
    return (
      <p className="text-[12px] leading-relaxed text-mut [overflow-wrap:anywhere]">
        {contact.host === "unknown" ? "Their host could not be found." : `${contact.host} lists no contact address.`}
      </p>
    );
  }
  return (
    <p className="text-[12px] leading-relaxed text-mut [overflow-wrap:anywhere]">
      Operator of {contact.host}: {contact.email}{" "}
      <a className="os-link" href={mailto}>
        email the operator
      </a>
    </p>
  );
}
