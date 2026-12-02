import type { Metadata } from "next";
import { CONTACT_EMAIL, LegalPage, Operator, OPERATOR_PLACE } from "@/components/legal-page";
import { FEEDBACK_HANDLE, MODERATION_HANDLE, SITE_NAME } from "@/lib/site";

export const metadata: Metadata = { title: "Terms", alternates: { canonical: "/terms" } };

export default function TermsPage() {
  return (
    <LegalPage title="Terms" updated="2026-12-01">
      <p>
        By using {SITE_NAME} you agree to these terms. If you do not agree, do not use it.
      </p>

      <h2>What it is</h2>
      <p>
        {SITE_NAME} is software that works with your AT Protocol account. It is run by <Operator />, in{" "}
        {OPERATOR_PLACE}. Your data lives on your account&apos;s host, under that host&apos;s own terms. {SITE_NAME}{" "}
        is in beta: it changes, it can break, and features can be removed.
      </p>

      <h2>Your content</h2>
      <p>
        What you write is yours. {SITE_NAME} claims no rights in it. You are responsible for what you write and share,
        and for having the right to share it.
      </p>

      <h2>Not allowed</h2>
      <ul>
        <li>Anything illegal, including sexual content involving minors.</li>
        <li>Harassment, threats, or sharing someone&apos;s private information without their consent.</li>
        <li>Spam, or invites and messages sent in bulk to people who did not ask for them.</li>
        <li>Disrupting {SITE_NAME} or its syncer, or getting around its limits.</li>
      </ul>
      <p>
        Report what breaks these rules from the chat or folder it is in, or to {MODERATION_HANDLE}. {SITE_NAME} can stop
        relaying an account&apos;s invites and live updates, and can report illegal content to the authorities. It
        cannot delete what is stored on someone else&apos;s host; that host&apos;s operator can.
      </p>

      <h2>No warranty</h2>
      <p>
        {SITE_NAME} is provided as is, without warranties of any kind. Keep your own copies of anything you cannot
        lose. To the extent the law allows, {SITE_NAME} is not liable for lost data, lost access, or any indirect
        damage from using it.
      </p>

      <h2>Law</h2>
      <p>These terms are governed by the laws of {OPERATOR_PLACE}.</p>

      <h2>Changes</h2>
      <p>
        These terms can change. The date above says when they last did; using {SITE_NAME} after a change means you
        accept it.
      </p>

      <h2>Questions</h2>
      <p>
        Write to <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>, send feedback from the desktop, or message{" "}
        {FEEDBACK_HANDLE}.
      </p>
    </LegalPage>
  );
}
