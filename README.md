# spaces.computer

[spaces.computer](https://spaces.computer) is a desktop for your AT Protocol
spaces. Open any space you are in and browse its records as files. Mini
spaces apps included. It runs in your browser, and each person's records and
uploads stay on their own personal data server (PDS).

![The spaces.computer desktop with Notes, Calendar, Journal, Tasks, Bookmarks, a chat, the Spaces browser and the Home folder open](docs/images/desktop.png)

## Accounts

You can explore the desktop while signed out. To use a space, you need an
account on a PDS with AT Protocol spaces enabled. Spaces are in public beta.
An account on a host without them can sign in but cannot read or write space
records.

## On the desktop

- **Spaces** lists the spaces you own or have mounted. To open one by
  address, choose **Mount a space** from the Spaces menu (Cmd+K or Ctrl+K).
  Inside a space, collections appear as folders and records as files.
- Each chat, shared calendar, shared task list and shared folder is its own
  space. Each writer owns the messages, events, tasks and files they add.
  Settings controls which invitations you receive.
- Your home space holds your notes, journal, bookmarks, contacts, and your
  own calendar and tasks. Notes can also turn Pebble voice notes into tasks
  and calendar events.

## Privacy

The space owner controls membership. The operators of the PDSes that hold
the records can read them. Spaces have no end-to-end encryption. In a
members-only space, a removed member can still read with a credential they
already hold until it expires. They keep any copies they have made.
Full-access sign-in writes a dated public record,
`computer.spaces.profile/self`, showing that the account has used
spaces.computer. The [privacy page](https://spaces.computer/privacy) lists
who can read what and which services the app contacts.

## Run locally

Run these commands from the repository root with Node 22.

```sh
npm ci
npm run dev
```

Open <http://127.0.0.1:3000>. Local sign-in uses a loopback OAuth client.
You can run `npm test` without an account.

## Repository guide

| Path | Contents |
| --- | --- |
| [src/app](src/app) | Desktop entry points, OAuth callback, and API routes |
| [src/components](src/components) | Desktop, app windows, and dialogs |
| [src/lib/spaces](src/lib/spaces) | Space credentials, record reads and writes, and app data |
| [src/stores](src/stores) | Session and window state |
| [services/syncer](services/syncer) | Relay for invitations, change notices, and push notifications |
| [lexicons](lexicons) | Record schemas |

For abuse and vulnerability reports, see [Security](SECURITY.md).

The code uses the [MIT License](LICENSE). Branding and third-party material
are covered in the [notice](NOTICE.md).
