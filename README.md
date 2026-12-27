# remaude

**Your Claude Code sessions, from any browser.** remaude runs Claude Code on your
own machines and puts every project, chat and background agent into one web app —
on the desktop, or on your phone from anywhere.

It is not a viewer and not a wrapper around a terminal: each chat is a live
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript.md)
session, and the UI is built on its structured event stream. You can start work at
your desk, approve a permission request from the bus and read the finished report
in bed.

Working software, in daily use. To run your own instance, see [DEPLOY.md](DEPLOY.md).

## Highlights

- **Every chat in one sidebar.** Hosts → projects → chats → live subagent rows,
  with honest status: thinking, waiting for you, waiting for permission, done.
- **Talk while it works.** Messages sent mid-turn steer the running session; the
  host makes sure they get answered in words, not only in the model's thinking.
- **Phone-first.** Installable PWA, push notifications, voice dictation, thumb-sized
  controls, keep-the-screen-awake switch.
- **Documents, not just chat.** Reports and plans the model writes land in an
  inbox; you read them in a full-window viewer and comment on any fragment,
  Confluence-style, and the chat answers in that thread.
- **Several machines, several people, several accounts.** One browser talks to
  all your hosts at once; chats, projects or whole hosts can be shared with a
  colleague; one machine can run sessions under different Claude accounts.
- **No open ports.** Hosts dial out to a small relay on your own VPS. No port
  forwarding, no static IP, works behind CGNAT.

## Features

### Conversation
- Streaming of both reasoning and answer; interrupt; steering messages mid-run.
- Tool calls collapse into chips that load their output on demand; one toggle hides
  tools altogether. Subagents and background agents are grouped and tracked live.
- **Threads**: reply to a specific message, and the answer is filed under it instead
  of the main feed.
- Markdown with tables, links to sections and neighbouring files; any file named in
  a reply opens with a click.
- Permission cards (allow / deny) and modes up to `bypassPermissions`; model and
  reasoning effort per chat.
- In bypass mode, the few requests that still trip Claude Code's safety checks get a
  **second opinion** from a separate small session first: obviously harmless
  clean-ups go through, the rest reach you with its reasoning. It never says no
  for you.
- Attach anything: paste images, pick from the phone's gallery or camera, upload
  files of any size (sent in chunks).
- **Voice input**: a mic button transcribes speech into draft cards you can review,
  stack and send as one message.
- Per-chat drafts that survive reloads; drafts in a shared chat are per person.
- Save a whole conversation as one readable markdown document.

### Projects and sessions
- A project is a folder on the host, picked in the UI (from a phone too); new
  folders can be created right there.
- Resume any past session from disk — including ones started in VS Code or the
  CLI — with its full history. Full-text search across saved transcripts.
- Chats sleep when nobody uses them and wake on the next message, so dozens of
  chats cost no processes. Optional auto-close for idle one-off chats.
- Open chats survive host restarts and reboots.
- Drag chats between projects; rename and close without touching anything on disk.
- **Instructions per machine and per project**, edited in the UI and added to the
  prompt of every chat in scope. A project can pin which Claude account it runs
  under and restart its sessions in one click.

### Files and documents
- An attachments panel per chat or project: image gallery with zoom, document
  inbox, and a file explorer for the project. The inbox follows `.remaude/` on
  disk, subfolders included, so a file is there whatever made it.
- Inline comment threads on documents are stored next to the document
  (`*.comments.json`), so the discussion travels with the repository.

### Remote access and infrastructure
- Google sign-in with an allowlist, plus trusted devices (see below).
- Connecting a machine takes one invite link — open it, or `curl` it, on that
  machine. Windows and macOS (one-line installer).
- Sharing: a chat, a project or a whole host with another account. Guests read
  and write, see the shared items next to their own, but cannot control the host;
  the model is told who is speaking.
- Push notifications ("waiting for permission", "done", with the actual reply) and
  tab-level signals; no pushes to a device you are already looking at.
- Claude usage limits (5-hour, weekly, per-model) and context fill in the header;
  signing back in to Claude from the UI when the login expires.
- Host autostart (Task Scheduler / launchd) with a watchdog; restart from settings.
- **Server mode**: one button moves the host out of the desktop session, so the
  machine keeps answering with nobody logged in.
- **Notification folder**: any program on the machine can reach your phone by
  dropping a small JSON file into `~/.remaude/notify/`.
- **Project extensions**: a project can ship its own panels in `.remaude-ext/` —
  HTML in a sandboxed frame, fed by a command the host runs after the owner
  allows it. See [docs/extensions.md](docs/extensions.md).
- Daily backups of transcripts and host state to S3 (see below).
- **Old subagent transcripts**, most of what long sessions weigh, can be cut to the
  task and the final answer: a button in the computer's settings, or daily if
  switched on there (off by default; `subagentDays` in `host.json`, 30).

## How it works

```
┌──────────────────────────┐
│ Browser: desktop / phone │
│ (installable PWA)        │
└────────────┬─────────────┘
             │ HTTPS / WSS
             ▼
┌──────────────────────────┐   your own domain — the single entry
│ Relay (VPS + Caddy,      │   point. Auth, routing, push;
│ automatic TLS)           │   never stores chat content.
└────────────▲─────────────┘
             │ outbound WSS (the host dials out —
             │ no port forwarding, DDNS or static IP)
┌────────────┴─────────────┐
│ Host (Windows / macOS):  │
│ Agent SDK sessions,      │
│ transcripts, files       │
└──────────────────────────┘
```

- **Host** (`src/host`) — a Node process on each of your machines. It runs the
  sessions, reads transcripts, serves files, and also serves the UI itself on
  `127.0.0.1:7699`, so it works with no relay at all.
- **Relay** (`src/relay`) — Google OAuth, the tunnel between browsers and hosts,
  pairing and Web Push. Remote browsers go through the *same code path* as local
  ones, so the feature set is identical at home and away.
- **Web** (`src/web`) — vanilla JS, no build step.

A chat is a live `query()` whose input is an open async iterator — that is what
makes mid-turn messages possible. Everything on screen comes from the SDK's
structured events (`tool_use` / `tool_result`, stream deltas,
`parent_tool_use_id`), never from parsing text. The SDK behaviour remaude relies
on, verified with live probes, is written up in
[docs/agent-sdk-notes.md](docs/agent-sdk-notes.md).

**Data model:** account (Google) → hosts → projects → chats → subagents.

## Security model

Three independent locks:

1. **Account** — Google OAuth plus an allowlist (or a share from an owner).
2. **Device** — trusted once it arrives from the same public IP as the owner's
   host (i.e. at home), or once a one-time code is entered on an already trusted
   device.
3. **Host** — bound to an account by the token it receives when its invite link is
   redeemed. The host never sees Google credentials; the relay maps the token to
   an account.

Transcripts contain everything, secrets included, so nothing is reachable without
auth and there are no public links. The relay terminates TLS and could technically
see traffic: it is your own server — a deliberate trade-off instead of end-to-end
encryption.

## Getting started

Full instructions are in [DEPLOY.md](DEPLOY.md). In short:

1. Stand up the relay on a small VPS with your domain (Caddy handles TLS).
2. Sign in with Google, press **Add host**, and open the invite link on the machine
   that should run sessions.
3. Pick a project folder and start a chat.

### Backups

What a machine holds that no repository does lives in two folders:
`~/.claude/projects` (every transcript) and `~/.remaude` (inbox index, threads,
read marks, drafts, project list).

```
powershell -ExecutionPolicy Bypass -File scripts\backup.ps1 -Install   # daily, 04:30
powershell -ExecutionPolicy Bypass -File scripts\backup.ps1            # now
powershell -ExecutionPolicy Bypass -File scripts\backup.ps1 -Restore   # onto a fresh machine
```

They go to a private, encrypted, versioned bucket `s3://remaude-backup-<aws-account>`;
the relay's ssh key, the OAuth secret and logs stay behind.

Each run leaves a line in `~/.remaude/backup.log`, `ok` or `FAILED`. The daily
cleanup of subagent transcripts waits while there is no `ok` from the last two
days. A transcript it cut stays whole in the bucket as an old version for 30 days;
`-Restore` does not bring old versions back.

## Not there yet

- **LAN mode** — traffic goes through the relay even at home. The host already
  serves the UI; what is missing is an opt-in bind to the LAN interface.
- **Revoking access from the UI** — removing a trusted device or unpairing a host
  still means editing `relay-state.json` on the server.
- **Relay state backups** and session cookie rotation.
- **Single-file binaries and a tray icon** — for now it is an installer plus
  OS-level autostart.

## Repository layout

```
src/host/     host: SDK sessions, WS protocol, transcripts, relay link
src/relay/    relay: OAuth, tunnelling, push, pairing
src/web/      UI (vanilla JS, no build step) and the macOS installer
scripts/      deployment, autostart, server mode, backups
docs/         extension format, Agent SDK notes
experiments/  offline tests (test-*.mjs), live SDK probes, browser checks
```

Contributing notes for humans and agents alike are in [CLAUDE.md](CLAUDE.md).
