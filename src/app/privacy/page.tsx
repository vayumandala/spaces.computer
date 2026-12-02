import type { Metadata } from "next";
import { CONTACT_EMAIL, LegalPage, Operator, OPERATOR_PLACE } from "@/components/legal-page";
import { FEEDBACK_HANDLE, hostOf, MODERATION_HANDLE, SITE_NAME, SPACES_DIRECTORY_URL } from "@/lib/site";

export const metadata: Metadata = { title: "Privacy", alternates: { canonical: "/privacy" } };

/**
 * The sign-in directory's host. The setting may be a full address or one
 * relative to this site, and an empty setting turns the directory off.
 */
const directoryHost = hostOf(SPACES_DIRECTORY_URL);

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy" updated="2026-12-01">
      <p>
        {SITE_NAME} is a desktop for your AT Protocol account. What you make in it is stored on your own account&apos;s
        host (your PDS), not on {SITE_NAME}. This page says what reaches {SITE_NAME} and the services it runs, and
        what does not.
      </p>
      <p>
        {SITE_NAME} is run by <Operator />, in {OPERATOR_PLACE}.
      </p>

      <h2>What is stored where</h2>
      <ul>
        <li>
          Your notes, journal, tasks, calendar, bookmarks, contacts, files, chats and settings are records in spaces on
          your PDS. Spaces are access-controlled, not end-to-end encrypted: the operator of a PDS can read what it
          holds. In a shared space, each person&apos;s records sit on their own PDS, and the space&apos;s owner decides
          who can read it.
        </li>
        <li>
          On your first full sign-in, {SITE_NAME} writes one public record to your account,{" "}
          <code>computer.spaces.profile/self</code>, holding only the time it was made. Like every public record it is
          visible to anyone, so it shows that your account has used {SITE_NAME}. You can delete it with any repo tool.
        </li>
        <li>
          Your browser keeps your sign-in, unsent drafts and window layout in its own storage. Signing out removes
          them, except drafts that could not be saved, which wait for your next sign-in, and display settings such
          as the theme.
        </li>
      </ul>

      <h2>The syncer</h2>
      <p>
        {SITE_NAME} runs a service, the syncer, that tells your open desktops when a space changes and carries invites
        between people. It never receives the contents of your records or files. It does keep:
      </p>
      <ul>
        <li>which accounts are connected, and for which spaces, while they are connected;</li>
        <li>
          invites waiting for someone to open their desktop: who invited whom, to which space, for up to seven days;
        </li>
        <li>
          the member list of each chat whose owner uses {SITE_NAME}, and who was removed from it, so it can tell
          members about new messages;
        </li>
        <li>
          if you turn on notifications: your device&apos;s push address, what decides which pushes it gets (who may
          invite you, the accounts you blocked, the chats you muted), and which chats your account showed it can
          read in the last seven days;
        </li>
        <li>short-lived request counts by account and network address, to limit abuse.</li>
      </ul>
      <p>
        Notifications are delivered through your browser&apos;s push service (Apple, Google or Mozilla, depending on
        the browser). A notification reads &quot;New invite&quot; or &quot;New activity&quot; and nothing more. It
        carries the chat&apos;s address so that a tap can open it, encrypted so the push service cannot read it.
      </p>
      <p>
        The syncer&apos;s own logs name no accounts and no network addresses. The server in front of it logs failed
        requests, and those lines can include a network address and a browser version.
      </p>

      <h2>Other services</h2>
      <ul>
        <li>
          The app is served by Cloudflare. Like any web host, its request logs include your network address and the
          pages asked for.
        </li>
        <li>
          Bookmark icons are fetched by {SITE_NAME}&apos;s own server, so the bookmarked site never sees your address;
          it sees only a request for its icon.
        </li>
        {SPACES_DIRECTORY_URL && (
          <li>
            While you type a handle to sign in, what you have typed is sent to the account directory
            {directoryHost ? ` at ${directoryHost}` : ""} to suggest matches.
          </li>
        )}
        <li>
          To find an account&apos;s host, your browser asks public directories: slingshot.microcosm.blue,
          Cloudflare&apos;s DNS service, plc.directory and, for a did:web account, the account&apos;s own domain. At
          sign-in it can also ask bsky.social. After sign-in it asks Bluesky&apos;s public API for your display name
          and picture. Each of them sees your network address and the account being looked up.
        </li>
        <li>
          Reading a shared space fetches each member&apos;s records from that member&apos;s own PDS, so that PDS sees
          your network address too.
        </li>
      </ul>

      <h2>Reports and feedback</h2>
      <p>
        A report goes to the moderation account, {MODERATION_HANDLE}, as a chat message, with what you chose to send
        along: the message text, copies of files, or access to the chat. Feedback goes to {FEEDBACK_HANDLE} the same
        way. These are kept to act on them. Copies sent with a report stay in the report chat after the originals are
        deleted. Both accounts are on a PDS that {SITE_NAME} runs. After a report you can also write to the reported
        account&apos;s host from your own mail app; {SITE_NAME} does not send that message for you.
      </p>

      <h2>What {SITE_NAME} does not do</h2>
      <ul>
        <li>No advertising, no analytics, and nothing sold or shared for marketing.</li>
        <li>No access to your records beyond what your browser does with your own sign-in.</li>
      </ul>

      <h2>Deleting</h2>
      <p>
        Deleting a record, a space or your account on your PDS removes it there. What others already read or copied
        cannot be recalled. Signing out on a device turns its notifications off. To have the syncer forget your account
        altogether, ask {FEEDBACK_HANDLE} or write to <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
      </p>

      <h2>Questions</h2>
      <p>
        Write to <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>, send feedback from the desktop, or message{" "}
        {FEEDBACK_HANDLE}.
      </p>
    </LegalPage>
  );
}
