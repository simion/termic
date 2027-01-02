# Remote control: phones, other computers, servers

**Status: reference.** A phone, another Termic, or this
Termic itself driving agents on another machine, over one protocol: the
stream. Pairing (how two Termics come to trust each other) is
[peers.md](peers.md); what is left and what comes next is
[plans/remote-control.md](plans/remote-control.md) and
[plans/termic-server.md](plans/termic-server.md).

```
 phone app ──┐                                ┌── termic-server (a Linux box)
             ├─ stream ─> Termic desktop ─ stream (ssh stdio) ─┘
 other Termic┘  (WebSocket, sealed)     └─ stream (WebSocket) ─> other Termic
```

- **A phone** pairs by scanning a QR code on the desktop and is a remote
  control of it: tasks, transcript, answers, prompts, the live terminal.
  It runs nothing. The phone app is not part of this repo.
- **A paired computer's tasks** show in this Termic's sidebar under its
  name; a task opens in the main area with its terminal drawn by the local
  xterm.
- **A server** (`ssh user@host`) runs `termic-server`, a small daemon that
  holds agents so they keep working while the laptop sleeps. Its tasks
  show in the sidebar like a paired computer's. Crate:
  [termic-server/](../termic-server/).
- **Agents** reach any of them with `termic --peer <name>` / MCP
  `peer_call`, which now travel over the stream too.

No relay, no accounts: a phone reaches the desktop on the same network or
over the user's own VPN (Tailscale).

## Code

To run it on real machines and check it by hand: [remote-testing.md](remote-testing.md).


| Piece | Where |
|---|---|
| Messages, session crypto, WebSocket and stdio framing, transcript and screen readers | `termic-remote/` (shared by the app and termic-server) |
| The desktop as host: the `/stream` route, sessions, snapshots, terminal, answers | `src-tauri/src/remote_server.rs`, routed in `peers.rs` |
| Phones and the QR pairing, live-connection registry, `--peer` over the stream | `src-tauri/src/peers.rs` |
| The desktop as client: links to paired computers and servers, server setup (probe, trust, install) | `src-tauri/src/remote_client.rs` |
| Encrypted push to away phones, entitlement check, the relay client | `termic-remote/src/{push,entitlement,relay}.rs`, and the desktop's use of them in `src-tauri/src/` under the same names |
| A phone straight to a server | `termic-server/src/phones.rs`, `spawns.rs`, `create.rs` (new tasks), `talk.rs` (voice); `ServerPhoneDialog.tsx`; what a desktop leaves there: `src/lib/serverKit.ts`, `server_projects::server_kit` |
| Used by the desktop and by termic-server alike: cutting a worktree, driving an agent's voice, naming a session | `termic-remote/src/{worktree,voice,session_title}.rs` |
| The direct path (WebRTC over the relay's setup) | `termic-remote/src/direct.rs` (feature `direct`) |
| Desktop UI | `src/components/remote/*`, `src/components/settings/RemoteSection.tsx`, `src/lib/remote.ts` |
| Headless host | `termic-server/` |

## The stream

One long-lived connection, client to host.

- **Transport.** A WebSocket at `ws://<host>:<peer port>/termic-peer/v1/stream`
  (React Native speaks it natively), or length-prefixed frames over the
  stdio of `ssh -T <box> termic-server bridge`.
- **Handshake: Noise** (WebSocket only; over ssh the channel is ssh's),
  `Noise_NNpsk0_25519_ChaChaPoly_SHA256` by `snow` (`termic-remote/src/noise.rs`;
  the phone's side is `termic-mobile/app/src/noise.ts`, checked against snow):

  ```text
  host   -> client  host salt (16 B, clear)
  client -> host    'N' || client id (16 B) || [psk, e]   48 B
  host   -> client  [e, ee]                               48 B
  prologue          "termic-noise-v1|" host id "|" client id "|" host salt
  psk               the pair key
  frames            Noise transport messages: 1 flag byte (1 = last chunk) ||
                    up to 65518 B of the message, Noise's own nonces
  ```

  Every connection mixes in an ephemeral exchange, so the pair key alone opens
  no recording (forward secrecy). A wrong key, another host or a first message
  from another connection is refused; a dropped, repeated, reordered or changed
  frame ends the connection.
- **Moving to it.** A host that speaks Noise says so in its welcome (`noise1`),
  and in the pairing link (`n=1`). A client that learns it remembers it, starts
  that connection over with Noise, and from then on accepts nothing less:
  falling back when refused is what a downgrade attack would ask for. Pairing
  again is what resets it, so a computer put back on a Termic without Noise
  has to be updated or paired again. A host still answers clients without it.
- **Before Noise** (a client or host that has none yet; `seal.rs`, to be
  removed: docs/tech-debt.md 6):

  ```text
  host   -> client  host salt (16 B, clear)
  client -> host    client salt (16 B) || client id (16 B raw), clear
  keys              HKDF-SHA256(ikm = pair key, salt = host salt || client salt,
                                info = "termic-stream-v1|" dir "|" host id "|" client id)
                    dir = c2s / s2c
  frames            ChaCha20-Poly1305, nonce = 4 zero bytes || u64 counter per direction
  client -> host    sealed hello   (opening it is the client's proof)
  host   -> client  sealed welcome (opening it is the host's)
  ```

  Both sides add randomness, so a recorded connection replays nothing;
  one key per direction, so nothing reflects; both ids in the keys; the
  implicit counter makes a dropped, repeated or reordered frame fail the
  next open, which ends the connection. Any failure closes with **4001**
  and no detail.
- **Messages** are JSON tagged by `t` (`termic-remote/src/wire.rs`, whose
  tests pin every shape). Client: `hello`, `call` (any termic-proto
  Request, run through `dispatch_authenticated` like the CLI and MCP),
  `term_open` / `term_input` / `term_close` / `resync`, `term_size` (to
  a host offering `resize` only), `keys`,
  `interrupt`, `transcript`, `chat_open` / `chat_close`, `away` / `back`, `ping`. Host: `welcome`, `tasks`, `reply`,
  `call_progress` (phones only: a `new` call's creation log, the
  worktree add, copy and setup lines the desktop shows while creating),
  `term_reset` / `term_data` / `term_resize` / `term_closed`, `ack`,
  `transcript`, `chat`, `pong`, `error`.
- **Versions.** Additive: unknown types and fields are ignored, the hello
  and welcome carry a version and capabilities (`tasks`, `call`,
  `terminal`, `keys`, `transcript`, `chat`, `chat_tab`, `away` (to phones) from a desktop, and `resize` from a termic-server,
  whose PTYs have no screen of their own so the viewing pane sizes
  them; from a termic-server to a phone also `new_task`), and fields added after v1 are
  optional. A client uses only what the welcome lists.

Three rules keep it cheap:

- **Only what a client shows streams.** One terminal per connection; task
  state is a snapshot, small. A client that does not ask for `tasks` in
  its hello (a one-off `--peer` call) gets no snapshots and costs the host
  no task list or git diffs.
- **Behind means resync, never replay.** Past 1 MiB of terminal output
  queued for a client, live output for it is dropped and it gets the PTY
  ring again once its queue drains.
- **No cost when nobody is connected.** Snapshots are driven by the
  agent-state cache's own change signal while a client is connected;
  diff stats are refreshed every 60 s and for a task whose state moved.

### What a task row carries

`state` is `inactive` for a stopped task too, though it keeps its tab for
the resume (`computeAgentStates`): reported "idle", a phone went on
offering Stop. One that is starting has no PTY yet either, but is mounted,
and stays `idle`. `since_ms` is kept per CONNECTION: the same finished turn
carries another stamp on the next one, so a client must not use it to
recognise a turn across a reconnect.

`id, name, project, agent, branch, state, tabs, diff, created,
is_main_checkout`, plus `since_ms` (when the state last changed),
`activity` (while working: the agent's status line) and `question` (while
waiting). The last two come from **reading the agent's screen**: the PTY
ring replayed through a terminal emulator (`vt100`) at the PTY's size
(`termic-remote/src/screen.rs`). A question is a numbered menu counting
from 1 (a permission prompt; or AskUserQuestion, whose options carry a
description line each and may sit on both sides of a rule), or a `❯` list
with a confirm footer; anything else is not one, and clients fall back to
"look at the terminal". Pinned against the shapes Claude, Codex (0.154)
and Antigravity (agy 1.5) draw: their command approvals and folder-trust
prompts. The title is the dialog's question line (not a `Reason: ...?`
field, and a question ending mid-line counts), and an option's trailing
key hint (`(y)`, `(esc)`) is not part of its label. Two blank rows end a dialog,
except under a dashed frame: Claude puts a warning and that gap between a
command it cannot vouch for and its question, and asks it even with
permissions bypassed. A question on screen
also makes the row
`waiting`, even when the state detector says idle (Claude at its folder
trust prompt). Each option carries the keys
that pick it (arrows from the highlighted option, then Enter).

**Answers are bound to their question.** `keys` may carry the question's
id; the host re-reads the screen and refuses (`ack` "stale") if that
question is no longer there, so an answer never lands on whatever came
next. `interrupt` lets the host pick the key per agent (Esc for claude and
codex, Ctrl-C otherwise). The key never passes through the window's
keyboard, so the host also emits `remote://interrupt` (by PTY) and the tab
ends the turn as it would for a watched Escape
(`src/lib/remoteInterrupt.ts`); without it a hooks agent stopped from a
phone read "working" until its next prompt (docs/agent-hooks.md,
"Interrupts").

**One agent tab's chat.** A desktop listing `chat_tab` takes a `tab` (a
tab id from the task row's `tabs`) on `transcript` and `chat_open`, and
reads that tab's agent and session instead of the task's main one
(`cli_server::as_tab`). The phone shows chips above the chat when a task
has more than one agent tab with a chat, and aims what the chat sends at
the picked tab too (`send`'s `tab`, `keys` and `interrupt`'s `tab`). A
termic-server has one agent per task and ignores the field.

**The open chat is pushed** to a client that sees `chat` in the welcome:
`chat_open {task}` makes the desktop read the task's turns every second
(a server task's every 3 s, over its connection) and send a `chat`
message only when they changed: `{task, drop, keep, turns}`, which turns
the client's last list into `prev[drop..drop+keep]` followed by `turns`
(`wire::chat_delta`; the window slides and the last turn grows, so it is
usually one or two turns). The first one carries the whole list; one that
does not fit the client's list makes it send `chat_open` again, as a
reconnect does. `chat_close`, or another `chat_open`, ends it. An open chat
is a visit: opening it marks the task read, and so does each later finish
while a phone app that takes notices is in front (not after `away`). Before,
the phone asked for the whole `transcript` every 5 s while an agent
worked: 100-250 KB each time for a long session, which used up the relay's
hourly budget in about 25 minutes and queued taps behind it. A client
without `chat` (an older desktop) still asks with `transcript`.

**A phone keeps its connection in the background** when the welcome has
`away`: going to the background it sends `away`, and the desktop treats
it as gone for notifications (pushes go to it, agents' `notice`s do not)
while the connection stays. On return it sends `back` and a `ping`; an
answer within 1.5 s means the app is live at once, with nothing to
reload, and none means a new connection. Back after more than 60 s it
reconnects straight away (the desktop drops a silent connection at
75 s). Before, the phone closed the connection on every app switch and
reconnected from scratch on return, several seconds over the relay. A
desktop without `away` still gets the connection closed, so its notices
never go to a phone that is not showing them. The phone also dials the
relay together with the direct addresses, not 1.5 s after them, when its
last connection came through the relay.

**The plan** (an agent's `termic plan`, src-tauri/src/plans.rs)
rides in each task's row as `todos: [{text, status}]`, left out when
empty, so a change reaches the phone with the next task snapshot and it
never asks for it. The phone shows it in a Plan tab after Chat and
Terminal when the welcome has `todo` (an older computer has no
`termic plan`, so no tab), with how to get one while the list is empty. The wire keeps
the names it shipped with (`todos`, `todo`) from before the plan was
called a plan, so phones already installed keep reading it.

**Accounts** (GH #278): with `accounts` in the welcome, the task menu
has Account…, which calls `account` (CLI protocol v34) with `op`
`show`, `use {name}` or `auto {on}`. `use` writes the task's account
and, when its agent runs, asks the window to restart it there
(`account_restart` RPC), which resumes the conversation. An account
that is not signed in is refused: the phone cannot run a login. `auto`
is the agent's automatic switch, for every task of it.
A task on a server uses the SERVER's credentials, never this computer's:
the same call is passed on to it. Keeping several there and signing in to
one (`credentials`, capability `credentials`, termic-server only) works
from a desktop and from a phone connected straight to it:
[agent-accounts.md](agent-accounts.md) "On a server".

**Usage** (capability `usage`): each task row carries its agent's plan
usage as the footer shows it, `usage: {session?, weekly?, account?,
updated_ms}` with `{used, resets_at}` windows, from the webview's push
(`TaskAgentState.usage`, lib/cliAgentState.ts `taskUsage`). A limit the
agent does not report is absent: some Claude plans have only the weekly
one. The phone draws a ring in the task header and a Usage sheet.

**Transcripts** (the phone's chat) come from each agent's own session
log, read by `termic-remote/src/transcript.rs` into the same turns
(prompt, reply, one line per tool call). A tool call also carries a
bounded `detail` (4000 characters) that the phone shows when the call is
opened: an edit's `-`/`+` lines (Claude's Edit, MultiEdit and Write;
Codex's apply_patch patch, or the patch string inside an `exec` script,
which is how newer Codex edits; agy's edit_file `Target`/`Replacement`
and write_file `Content`), else what the call returned (Claude's
tool_result by `tool_use_id`; Codex's function_call_output or
custom_tool_call_output by `call_id`, a string or `input_text` items,
its "Output:" header dropped; agy's result step, type 132, call id at
`[5,4,1]` and the terminal's output at `[140,2,3,10,3,4]`). A slash command, a skill or a `!`
command is a user turn as it was typed (`/rename x`, `!ls`), with what it
printed as its `detail`; Claude writes them as "user" or "system" lines,
and records nothing for one it runs mid-turn (`/rename`) or one that only
opens a panel (a bare `/goal`, `/usage`): the phone opens the terminal for
those. `/goal x` is the turn "Goal set: x" (Claude's own words when it is
queued), a cleared goal is `/goal clear` and a met one the tool turn
`Goal`, both from the `goal_status` line. A server task's log is on the
box, so the desktop reads it there through `exec` (`task_host.rs`, as
`termic result` does): Claude's file, and Codex's rollout found by a
script on the box (`CODEX_ROLLOUT_SH`, the same lookup as below).
Antigravity's chat is a SQLite file, which a box need not be able to
read, so it is fetched whole (`cat` over `exec`) and read on the
desktop; only by the conversation id its hooks reported, since scanning
the box's conversations would mean fetching all of them:

- Claude (and its clones): its JSONL under
  `<config dir>/projects/<cwd as a dir name>/`, where the config dir is
  the agent's `CLAUDE_CONFIG_DIR` from Settings (a clone with no env of
  its own inherits its parent's), falling back to `~/.claude`. Server
  tasks read the box's `~/.claude` only. Docker-sandboxed tasks are not
  covered: their container writes under termic's `docker-agents` mount.
- Codex: its rollout under `~/.codex/sessions/YYYY/MM/DD/`. What Codex
  adds to a prompt (`<environment_context>`, the AGENTS.md preamble) is
  dropped; after 0.150 it no longer writes `user_message` events, so the
  response items are read.
- Antigravity: `~/.gemini/antigravity-cli/conversations/<id>.db`, SQLite
  whose steps are protobuf with no published schema (field numbers in
  the reader, read from agy 1.5). Its older `.pb` files are encrypted and
  not read.

The file is the one named by the session id the task's tab recorded
(agent_hooks.rs captures Codex's and agy's); without one, the newest
session started in the task's folder, which a task sharing the project
checkout cannot use, so it gets none. A named account's config dir is
not followed yet: the agent's own dir (above) is read.

**Copy and image paste cross machines.** An agent's copy (OSC 52, Claude's
"copied N chars") lands on the viewing computer's clipboard: the paired
view loads the same `ClipboardAddon` + `Osc52Base64` as a local terminal.
Ctrl+V is the agents' "attach the clipboard image", and an agent reads the
clipboard of the computer it runs on. A paired computer: the viewer sends
its clipboard image (`clipboard_image`, a drive-grant call) to the host's
clipboard, then forwards the Ctrl+V, so the agent attaches it natively; no
image and the keystroke goes as always. A server: a headless box has no
clipboard, so the image is copied into a temp file there
(`server_paste_image`, over `exec`) and that path is pasted, the Docker
route.
A phone sends `clipboard_image` with its `task`: for an ordinary local
task the host saves the image as a file instead and replies
`{ kind: "clipboard_image", paste }`, the escaped path to paste (bracketed)
into the agent. Its clipboard read worked reliably only while the app was
in front; a file does not care, and the user's clipboard is left alone.
No `paste` in the reply (an older host, a Docker or server task): the
clipboard and Ctrl+V, as above.

**One screen draws a terminal at a time; the last to take it owns its
size** (tmux's "latest"). One program draws for one width, so a terminal
is one size at a time. Every host offers `resize`: a viewer sends
`term_size` when its terminal is opened, follows its own pane while it
owns the size, and, once another screen takes it, hides its terminal
(`display: none`, so it stops drawing) behind "This terminal is in use on
another screen" with **Continue here**, the only thing that sends
`term_size` again (`RemoteTerminal`; the phone's `TerminalView` does the
same). The host's own pane learns of an outside resize from
`termic://pty-resized` (emitted by the host's `pty_set_size`) and shows
the same overlay (`TerminalPane`), naming the screen that took it: the
event's `by` is the stream client's name (the phone's or computer's),
`termic attach` for the CLI, absent for a size handed back. Its Continue
here resizes behind the overlay and lifts it once the agent's output has
been quiet 200ms (1s at most): lifted at once, the pane showed the other
screen's frame stretched to its own width until the agent redrew. A viewer learns of a resize from
`term_resize`, which the host's forwarder sends when it sees a new PTY
size; it looks per output chunk, so every resize also sends the PTY's
watchers an empty chunk (`PtyFeed::nudge`). Without it, a phone watching
an idle agent was never told the desktop took the terminal back
(checked on the phone app against the e2e desktop: with the nudge off,
the phone's overlay never appears). A desktop host still restores its
size when the viewer closes the terminal (`restore`).

History, because each step was a real bug: 1.25.3 resized with nothing
on the host, which garbled until its window changed size; 2.0.0 drew the
other size scaled and took the size back on any click or key in the
window, so two focused screens traded it on every touch and each trade
blanked and redrew the phone's terminal (the phone also re-asked on its
own after a size change). 2.0.1 makes taking it back a button.
A server, whose PTYs have no screen of their own,
follows the viewing pane (see Servers). xterm's automatic answers to terminal queries are never
forwarded from a viewer (the agent already has a terminal answering).

## Pairing a phone

Settings > Mobile > **Mobile remote control** > **Connect a phone**, or Connect a phone in the sidebar's
remote add menu (the footer's globe, or REMOTE's + once it has rows), shows a QR code.
The card and the dialog's first step link the app: iPhone through the
App Store, Android through
Google Play (`PhoneAppLinks` in `ConnectPhoneDialog.tsx`).

```
https://termic.dev/remote/pair?v=1&h=<host:port>[,<host:port>...]&id=<desktop id>&m=<name>&k=<256-bit key, base64url>
```

- **A web address, so a phone camera works too.** Scanned with the camera,
  it opens Termic Remote when installed (universal links on iOS, app links
  on Android, verified by termic.dev's `.well-known` files) and otherwise
  termic.dev/remote/pair, a static page that opens the app or sends the
  phone to its store. The app's own scanner reads any link ending in
  `pair?` with this query, so phones that predate the change still pair.
  The key stays in the query: nothing reaches termic.dev when the app opens
  it, and the fallback page is static.
- **From a terminal: `termic phone pair`** prints the code and the link, and
  waits. For a computer reached over ssh, with nobody at its screen. It is
  the one place the link is shown as text, so: it asks on `/dev/tty` with no
  flag to skip, it is not an MCP tool, a sandboxed agent and a paired machine
  are refused, and Ctrl+C (the socket closing) withdraws the key within
  seconds. That stops accidents, not an unsandboxed agent set on it, which
  runs as the user and can already do anything the user can; what covers that
  is the notice every pairing raises on the computer. The phone still has to
  reach the computer, so pairing needs the same network or a VPN. `phone
  list / unpair / rename / on / off` are the rest of Settings > Mobile.
- One key, valid for 5 minutes and for **one** phone: the first that
  connects with it is stored (`peers.json` `phones`, the key in hex, 0600
  like pair keys) and the key is spent. "New code" replaces it; closing
  the dialog withdraws it. The camera is the secure channel, so the phone
  needs no code exchange.
- `h` lists every address a phone might reach: private LAN first, then
  Tailscale (100.64.0.0/10), then others, and last this machine's mDNS
  name, `termic-<id12>.local:<port>` (`mdns::host_name`, answered by this
  app's own responder; only when sharing listens on every interface, since
  the name resolves to all of them). The phone tries them all.
- **The router moving the computer does not strand the phone.** The IPs
  in the code go stale when DHCP hands out a new lease; the `.local` name
  does not, and every phone welcome carries the current list (`hosts`,
  `Node::phone_addresses`), which the phone saves over the one it paired
  with. So a phone that reaches the computer once by any path, or by its
  name on the home network, keeps finding it.
- Opening the dialog turns sharing on (a phone has to reach the listener).
- Every new phone raises a desktop notification ("A phone was paired:
  ... Not you? Unpair it in Settings"): a photographed QR code is the
  threat this makes visible.
- A phone is a remote control of this desktop: Drive, minus the verbs no
  paired machine gets (`quit`, `attach`, project add/remove, the peer
  verbs).
- **Unpairing a phone, unpairing a computer, or turning sharing off cuts
  the live connection at once** (the session's socket is shut down), not
  at its next request.

## Paired computers in the sidebar

While sharing is on, this Termic keeps a link (a stream with `tasks`) to
every paired computer, reconnecting with a 2 to 30 s backoff and pinging
every 20 s (the host drops a client silent for 75 s). Their tasks render
under REMOTE in the sidebar (`RemoteMachines.tsx`), from their own store
slice: a remote update never re-renders a local row, and an unchanged
machine list is never written. A remote task opens over the main area
(`RemoteTaskView.tsx`) as its terminal, focused, under one header that
says where it runs ("On <machine>") and offers Archive. The top bar
names the machine in a badge instead of the local task (whose Run and Archive would act on something not on screen), and the
right panel hides, mounted, until you are back. Servers are purple with a
server icon, paired computers blue with a monitor, in the sidebar too; a
server task carries its server's badge in the top bar
(`MachineBadge.tsx`). Nothing else on
purpose: the phone's question card, transcript and composer stand in
for a keyboard, and a desktop has one, so here they would only repeat
what the agent's own screen already shows. A Reply-only pair shows no
tasks.

**Filed like the host files them.** A row also carries how the host's
own sidebar files and marks the task: its task group (`group`, named or
after its lead task, with its accent KEY), its project's folder
(`project_group`; folder colours live in the webview's localStorage, so
the desktop pushes them to the host with `remote_set_folder_colors` on
every change), `pinned`, the display order (`project_order`, `order`),
the PR as last read (`pr`: number, state, title, url, provider; no live
checks), each tab's labels (`tabs[].props`, from `termic prop`) and the
host profile its project belongs to (`profile`: slug, name, `#rrggbb`
accent; absent on a host with no profiles). `project_list` names each
project's profile slug the same way. The phone shows one profile at a
time, picked from a row of coloured pills under its top bar. All
optional: termic-server has none and sends none, and an older client
ignores them. Clients lay them out the same way (`layoutRemote` in
src/lib/remote.ts: folders at their first project, a group gathered at
its first member), keep the host's order rather than re-sorting, and map
the accent key to their own palette.

**REMOTE, inline.** Other computers are listed at the end of the project
list, in the same scroll (`remote-inline` in Sidebar.tsx), so local work
keeps the top. The update card floats over the end of the list, which
pads its bottom by the card's height so nothing is stuck behind it. Each
computer's projects nest one step in under it, the idle ones folded into
its own Inactive projects (a server project by the local activity rule, a
paired computer's when every task's agent is stopped). Unreachable
computers gather in one "N offline" line at the bottom, never hidden; a
single one is itself. A computer you switched off is not offline: it
keeps its own row and switch, and a click on its row connects it. REMOTE
has its own display menu (`remoteDisplay` in prefs: each project's New
task row under its tasks on or off, for server and paired projects alike,
while the headers' + always show on hover; the connect switch on the row,
shown unless hidden (`hideSwitch`); counts on a folded computer, Inactive
projects, offline gathered or each); Connect and Disconnect are also in
the computer's ⋯ menu. Every fold, local and remote, opens and closes
through the same animated `Expand` (ui/Expand.tsx).

**Folded like the host folds them.** A row says what the host's sidebar has
folded shut: its project (`project_collapsed`), its task group and its
folder (`collapsed` on `group` and `project_group`), from the folds the
desktop pushes with `remote_set_sidebar_folds`. A desktop viewing a paired
computer, and the phone, open on that state. A fold made on the viewing
desktop holds only while the host keeps the state it was made against
(`hostFold` in src/lib/remote.ts, session-only): once the host changes that
fold, the host's state wins and the local one is dropped, or it would come
back the moment the host returned to the old state.

**Every tab, not only the agent.** `tasks[].tabs` lists the task's whole
strip as the host's webview reports it (`cliAgentState.ts`): each tab's
`kind` (`agent`, `shell`, `terminal`, `run`) and whether a PTY is `live`
(both absent from an older host, which sent agent tabs only: read as an
agent, openable). The desktop's remote view shows a tab strip when there
is more than one and opens the picked one with `term_open {task, tab}`;
a tab that is not running cannot be picked. Only agent and run tabs can
be opened from another machine: a plain shell or a custom terminal keeps
no retained output and is not addressable by id (TerminalPane's `role`),
on purpose, so the host marks it `viewable: false` and clients show it
disabled ("Opens only on that computer"). A tab's strip is only known
once that computer's window has loaded the task; before that a row has
no tabs and clients open its default agent.

**Acting on a remote task.** The row's context menu (only on a machine
that is online and lets this one drive) renames it in place, pins or
unpins it, moves it into another group in its project, founds a new
group (the first accent no group in that project uses) or removes it
from its group. Each is the host's own verb over `call`
(`remoteTaskRequest`: `rename`, `pin`, `group --join/--color/--leave`),
so the host applies it exactly as its sidebar would and the next
`tasks` snapshot carries the result. It also has the local row's Copy
branch name, Stop task (while its agent runs: `stopRemoteAgent`) and
Archive task (behind the same confirm as the task view's button:
`archiveRemoteTask`; the row shows a spinner until the host answers,
through the same `archivingTasks` store a local archive uses, keyed by
machine and task). On a paired computer it also offers New tab (the same
agent, `tab` with kind `default`, or one of the host's usable agents,
asked with `agents` when the submenu opens), Restart agent on a stopped
task (`open`), Duplicate worktree (the paired computer's New task dialog
from this task's branch) and Copy agent CLI briefing
(`buildRemoteAgentBriefing`: the block addresses the task with
`--peer <its machine id>` and the reply with `--peer <this machine's id>`,
ids so a rename on either side does not break it). Not offered: Schedule
(the schedule dialog is local-only), YOLO (no host verb sets it), and
Spotlight, sandbox and the startup command, which change the other
machine's own setup. A server's row in this list skips pins and groups:
termic-server has neither. `pin` is a CLI verb for this
(`termic pin [TASK] [--off]`, MCP `task_pin`, protocol v26).

**Needs-you alerts.** When a snapshot shows a known task on an online
machine start waiting (with its question as the body, when read) or go
from working to done, the desktop rings as it does for a local tab
(`remoteAlerts`, then `notify`): only with Desktop notifications on,
never for the remote task open in a focused window, once per task per
8 s. The first snapshot, a new task and a reconnect say nothing, so a
machine coming online does not ring for everything already waiting.
The store keeps the last 20 (`useRemote.alerts`).

`--peer` calls use a fresh short stream connection each (as `/call`
used to), with the same grant checks, signature rewriting, reply
contacts and protocol-version refusal. `/call` is gone.

## Servers

Settings > Servers > **Add a server** (also in
the sidebar's remote add menu) is a checklist; nothing
is saved until it passes:

1. **Reach** `ssh -T -o BatchMode=yes -- <dest> ...`: the user's own ssh,
   config and keys; Termic stores no credential and never prompts. Every
   failure is one sentence with its fix (`explain_ssh`). A first-seen host
   key shows its fingerprint (`ssh -G` + `ssh-keyscan` + `ssh-keygen -lf`)
   and **Trust** records it with `StrictHostKeyChecking=accept-new`; a
   CHANGED key is refused with no one-click fix, by design.
2. **System** `uname -sm`.
3. **Installed** `~/.termic/bin/termic-server version`, else **Install on
   server**: the build for that system (a static musl build first) is
   piped through the same ssh into a temp file, run once to verify, then
   renamed into place. No sudo, nothing outside `~/.termic`, no internet on
   the box. Beside it, the same install from the server's own shell:
   `curl -fsSL https://termic.dev/install-server.sh | sh` (the website
   repo's `public/install-server.sh`), which takes the build for `uname
   -sm` from the release (the release workflow attaches the four builds,
   `termic-server-version.txt` and `termic-server-SHA256SUMS`), checks its
   sha256, runs its `version`, and renames it into `~/.termic/bin`.
4. **Connect** and load tasks.

**Versions that work together** (`termic-remote/src/compat.rs`). A
minimum per side, never a 1:1 match: most releases change nothing on the
wire, and an exact match would make every release a breaking one for
every server and paired computer. `REQUIRES_SERVER` is the oldest
termic-server this desktop works with; `REQUIRES_DESKTOP` the oldest
desktop this build works with, both as a paired computer and as the
desktop driving a termic-server built from the same tree. A host's
welcome carries its `needs` (its `REQUIRES_DESKTOP`); the connecting
desktop checks itself against it and the host's version against its own
floor (`remote_client::incompatible`) and, on a mismatch, refuses with
one sentence naming which machine to update. A paired computer's calls
are judged the same way on the host (`peers::peer_compatible`, from the
`app_version` in its hello), falling back to the old equal-CLI-protocol
rule only for a Termic too old to send a version. Versions compare by
`major.minor.patch`; a `+hash` build suffix is ignored, and an
unreadable version counts as older than every floor. The release skill
checks the wire diff each release and proposes a bump; a floor never
exceeds the app's own version (`this_build_works_with_itself`).

**Keeping termic-server current** (`remote_client::auto_upgrade`).
`scripts/build-termic-server.mjs` stamps each build with the app's
version plus a hash of every source file it is built from
(`TERMIC_SERVER_VERSION`, `termic-server util::version`), and writes that
version next to the builds (`termic-server-version.txt`), where the app
reads it: it cannot run a Linux build to ask. Unchanged code hashes the
same, so a release that did not touch the server restarts nothing. On
every connect, a server whose welcome carries an OLDER version than the
carried build (`upgrade_plan`, see "Versions that work together" below)
gets the carried build through the Install upload (renamed over the old file; the
running daemon keeps executing it, agents untouched), once per app run
and version. Then the daemon is restarted onto it with `quit` over the
open connection, no new ssh: `quit` previews the agents a restart would
stop, and commit records the PTYs it ends (`restarted_claims` in
`state.json`), hangs them up without telling the connected desktops
(their PTYs did not exit, the box restarted), answers, and exits; the
link's reconnect runs `bridge`, which starts the new binary. The box
starts no agent itself: the desktop's reattach is answered `restarted`
(below) and it starts each again, resuming its session. Before the
first `tasks` snapshot of a new connection the desktop does not restart
a box at all (`tasks_seen`): an empty list then means no news yet, and
a restart would land mid-turn. Only a REQUIRED update (the server is below
`compat::REQUIRES_SERVER`) restarts by itself; any other waits for
**Restart now** or the box's next restart, and the old build keeps
serving meanwhile. The restart waits until no agent is
mid-turn (no row working or waiting, `restart_when_settled`, checked
after the install and on every change to the server's rows), since an
in-flight turn is what a restart loses; meanwhile the server's row says
the update is installed and offers **Restart now** (`server-update-<id>`).
A box is never downgraded: a desktop on an older Termic connects to the
newer server as it is, unless the server's floor refuses it. There is no
self-update on the box, by
decision: a box chasing the latest release would fight a desktop that is
not on it (docs/plans/termic-server.md). A
server added with its own `command` is left alone. Who else can send a
box `quit`: this desktop's own authenticated CLI (`termic --peer <box>
quit --yes`, the same reach that can already `stop` its agents), never a
paired computer (it may not chain a call on to a third machine,
`peers.rs`).

Servers live in `<global data dir>/servers.json` (machine-wide, like
pairing). A destination starting with `-` or containing whitespace is
refused, and `--` precedes it on every ssh command line.

**A server's projects are ordinary projects.** On connect and on
every change to its task list, `server_projects.rs` mirrors the box's
projects and tasks into the desktop's store, keyed by the box's own ids:
a project gets `server` (the servers.json id) and its `root_path` is the
path on the box. The normal sidebar draws them; names, pins, order and
groups are shared through the box (below, `org`), and the box owns what
exists. A task that left the box is marked archived, never deleted.

**Why it is shaped this way** (decided 2026-11-22, when the box's own
agent engine was removed):

- **The box knows processes, not tasks.** Its surface is `exec`,
  daemon-owned PTYs with a ring, the queued-prompt drain, the hook-OSC
  reader that gives a state with nobody attached, and the folder fence.
  No agent registry, argv, resume, worktree creation or task verbs. What
  both sides compute identically lives in `termic-proto` /
  `termic-remote`, never copied.
- **`TaskHost` is the seam** (`task_host.rs`): every task operation picks
  Local or Server once; a server PTY emits the same `pty://` events, so
  TaskView, TabBar and NewTaskDialog have no remote branch.
- **No invisible local server.** Running termic-server on the Mac would
  mean a daemon (CLAUDE.md), moving sandbox, Docker, secrets and macOS
  permissions into it, and a hop on every terminal byte.
- **A box looks the same to every desktop on it.** It stores plain
  records (projects, tasks, `org`); every write goes to the box, which
  pushes it to every connected desktop. No offline edits: a disconnected
  laptop's server projects are read-only, so nothing piles up to merge.
  What stays per desktop is how it is viewed: collapsed folders, the
  open task, tabs, splits.
- **The desktop owns the task engine.** Adding a server, projects and
  tasks from a computer stay desktop actions. A phone may connect to a box
  with no desktop around ("A phone straight to a server" below); the tasks
  it starts are made by the server, from what a desktop left there.
Opening one shows the server's terminal in the main area (one at a time:
a connection carries one terminal); its row's state and fade come from
the server's rows (`data-remote-state`); New task on its project opens
the server's dialog with the project picked; archive goes to the box.
Server projects are not config-synced (another machine has its own
servers). The sidebar has two top-level sections, each a filled header with a
fold: PROJECTS (this computer's) and REMOTE (`RemoteSidebarSection` in
`RemoteMachines.tsx`), the sidebar's half of Settings > Mobile and Pair computers and
Servers. REMOTE
is drawn only once it has a row (a server or a paired computer; phones
have none), since most people never add one and an empty header was
noise. Its + menu, Add a server, Connect a phone, Pair a computer (which
opens Settings > Mobile), is on a globe in the sidebar footer
while the section is hidden (`RemoteFooterButton`). Under it, servers first (one row per
server with its state, its switch and a menu, right-click too, for Add
project, Server settings and Remove, and its projects drawn under it by
the sidebar's own `renderProject`; New task is on each project row, not
on the server, which holds several projects), then paired computers
(other Termic apps, drawn from what they report, Unpair in their menu).
Phones get no rows: they have no tasks to show. Every server and paired
computer row has the same menu (its ⋮ and right-click) with Connect /
Disconnect: a disconnected machine keeps its row, reads "Disconnected",
folds its projects away and runs no link until switched back on,
remembered in `remote-off.json` in the global data dir
(`remote_client::set_connected`, `supervise` skips it). Its icon carries
the connection: green, amber while connecting, faded otherwise. Add a
server is also linked from Add project. Settings' rail lists projects the same way. A server belongs to
the profile whose window added it (`ServerRecord.profile`, a window
label); one added before that field keeps its projects where they are.

**Add project on a server** is the local Add project dialog
(`NewProjectDialog`, opened with `openNewProject(serverId)`), reading and
adding on the box: its repos folder is the server's own
(`ServerRecord.repos_dir` in servers.json, also set in Settings > Remote
on the server's row), discovery runs on the box through `exec`
(`server_discover_repos`: folders holding `.git` up to three levels down,
`~` the box's home), and each add is the server's `project_add`, the
dialog waiting for the mirror to list it. Browse, clone, multi-repo and
hiding a repo are this machine's and are left out there; a folder the box
refuses as a repo is offered as a plain folder, without "make it a git
repo", which would run git here. A server project's `+` opens its New
task dialog directly (`ProjectNewTaskRoot`): its menu held one item.

**Running things on the box.** termic-server offers two general
primitives, and the desktop sends its existing code through them rather
than growing a verb per feature:

- `exec { cwd, argv, env, stdin, timeout_ms }` -> `{ code, stdout (b64),
  stderr }`: a program under the login shell's PATH, only inside a
  registered project or one of its worktrees (canonicalized, so `..`
  cannot leave), 120 s default timeout, output capped. The desktop host
  answers it with Unsupported.
- `project_add { path, clone }`: with `clone`, git clones the URL into
  `path` first (inside home, not existing yet), then registers it; the
  server dialog's add-project field takes a URL for this, and the CLI
  has `termic project add --clone <url> <path>` (with `--peer`).
- `pty_open { pid, cwd, argv, env, cols, rows, seen? }`, `pty_input`,
  `pty_resize`, `pty_kill`, answered by `pty_data { pid, data, at? }` and
  `pty_exit` (a kill by `pty_killed`, once the process is gone, which is
  what lets a pane restart its agent in place; cap `pty`): extra terminals
  beside the agent's, fenced the
  same way, no argv being the box's login shell, 64 running at once. With
  cap `pty_keep` they belong to the daemon, not the connection: a shell or
  a run script keeps running while the laptop sleeps or the network drops.
  On every new connection the desktop sends `pty_open` again for the PTYs
  it had open there, with `seen` (bytes of output it already has), and the
  box attaches and sends only the rest, its first `pty_data` carrying `at`
  (where that backlog starts). A `seen` beyond everything the PTY wrote
  means the client watched an earlier process under the claim (another
  desktop restarted it), so it gets the whole ring rather than a clamp
  that drops this process's first bytes. Live output is flow-controlled:
  past `BEHIND_BYTES` queued for the client the box stops queueing and
  remembers the offset, then sends the missed stretch from the ring once
  the queue drains (`next_chunk` in session.rs). `seen` also means attach only: a PTY that
  ended meanwhile answers `pty_exit` instead of running its command
  again. One a `quit` ended (a restart onto a new build) answers it with
  the reason `restarted` (`wire::PTY_RESTARTED`, from `restarted_claims`
  in `state.json`), once: the desktop's pane then starts it again, an
  agent resuming its session, instead of showing it exited. Without it
  every upgrade left each server agent on its exited banner. An older box without `pty_keep` hangs them up when
  the connection ends, and the desktop reports that as before. The
  desktop host refuses `pty_open`.
- **The id on the box is a claim.** A server task's tabs are ordinary
  desktop tabs whose PTYs run on the box (TaskView, TabBar and TerminalPane
  draw them; `pty_spawn` routes by cwd to `server_pty_spawn`). A task's
  default agent opens as `<task>:agent` there, any other tab as
  `<task>:<tab>`, so an open of a running one attaches: a restarted desktop
  finds its agent still running, and two desktops share one agent. The
  desktop's own id (`<claim>/<8 hex>`, the `pty://` event name and the
  PtyManager slot key) is a handle, unique per spawn: several handles may
  share a claim for a moment (the webview does not await a kill before a
  respawn, a spawn can be cancelled), live output reaches every handle,
  an attach's backlog only the handle waiting for it, and the box's PTY
  ends with the last handle's kill. A kill reports no exit to its asker.
  Server PTYs get a PtyManager slot whose writer and master forward to the
  box, so the CLI, the phone host and logs reach them as local ones; the
  env is `task_spawn_env`, shared with local spawns. Quitting the desktop
  leaves them running (cleanup only signals local pids).

`server_projects.rs` keeps an index of the folders that live on a server
(project roots and task worktrees), longest first, and the desktop's
funnels consult it:

- `git_bytes` / `git_raw` (lib.rs): the git panel, diff, stage, commit,
  push, the finder's listing.
- `task_dir_list`, `task_file_read`, `task_file_write`,
  `task_file_writable`: the file tree and the editor (a write goes to a
  temp file and is renamed over). A relative path that could climb out of the task is refused before it
  is sent.
- `repo_config::load` / `save`: a server repo's `.termic.yaml`.
- forge.rs `cli_command`: gh, glab and az run on this Mac from home, with
  `GH_REPO` from the box's origin remote; PR status and create name the
  branch (and `-R` for glab), read on the box. Azure passes its scope
  explicitly already. GitHub was checked against a real repo; GitLab and
  Azure for server tasks were not.
- `pty_spawn` / `pty_write` / `pty_resize` / `pty_kill` / `pty_attached`:
  a terminal in a server folder opens there and its output arrives as the
  same `pty://` and `pty-exit://` events (held until the pane attaches,
  as locally), so AuxTerminal has no remote branch. This Mac's bare login
  shell becomes the box's own.

What that gives a server task: the right panel (files, editor, Git
tab; no watcher on the box: the tree rereads when its agent finishes a
turn, and Refresh rereads on demand), shell tabs in its view that
outlive switching tasks, Run and Stop (the run script in a shell tab),
Prompts (through `send`), a Setup tab running the setup script when the
task is made from the dialog, Send to main (the diff applied and
untracked files copied with a tar pipe, both on the box), Open with (VS
Code or Cursor opening the worktree over SSH by its Remote-SSH URL),
custom run commands from Run's menu, and Archive (the archive script
runs in the worktree on the box first). The sandbox controls
are hidden for server tasks: the macOS sandbox does not reach the box.

**Several desktops on one box** see the same projects and tasks (the box's
records) and the same sidebar organisation. A task's name, pin, order and
group go to the box on every write of the task record that changes them
(`save_task` -> `server_projects::push_org_if_changed`, a `task_put` with
`org`), stamped with the write time; the box keeps `org` opaque, puts pin,
order and group in its `tasks` snapshot, and so every connected desktop
resyncs. The mirror takes the box's `org` only when it is newer than what
that desktop last wrote or took (`newer_box_org`): a resync already under
way when you pin something does not unpin it. Folders, colours of the
project and anything else stay per desktop.

`termic-server` itself: [termic-server/README.md](../termic-server/README.md).
It answers the same messages, keeps tasks in `~/.termic-server/state.json`,
listens only on a 0600 unix socket in a 0700 directory, and runs agents
through the user's login shell so their PATH matches an interactive login.
Its PTYs have no screen, so it offers `resize`: an open task's terminal
fills the desktop pane and the PTY follows it (debounced, 4x20 to
300x500), every watcher getting `term_resize`. A newer desktop talking
to an older server sees no `resize` and draws at the server's 120x40.
Its session takes any connected reader and writer
(`session::serve_conn`) and its id is 32 hex, so a phone can later pair
with a server directly (docs/plans/remote-control.md, step 3).

## A phone straight to a server

A phone paired with a server itself: the laptop can be closed, off or
elsewhere. To the phone the server is one more computer in its list
(`Welcome.kind` `server`), speaking the same sealed stream as a desktop.
Code: `termic-server/src/phones.rs` (who is paired, the port, the relay,
pushes), `spawns.rs` (starting an agent again), `session.rs` (the phone's
session), and in `termic-remote` what it shares with the desktop: `net.rs`,
`relay.rs`, `pairing.rs`, `push.rs`, `entitlement.rs`.

**Three ways to pair**, all ending in the same record:

- **On the phone**, in the list of machines under a computer's tasks:
  "Connect this phone directly" on a server's row. The phone asks the
  desktop (`server_phone`), which asks the server over its ssh link
  (`phone add`, with the phone's own id), and the link that comes back is
  used at once. No code to scan: both hops are already proven, and a phone
  can only ask for itself (`run_stream_call` takes the id from the
  connection, never from the request).
- **On the desktop**, the server's menu > Connect your phone
  (`ServerPhoneDialog.tsx`, `phone offer`): a QR code good once, for five
  minutes, and the phones the server has, with Unpair.
- **On the server**, `termic-server pair` prints the code; `phones` lists,
  `unpair <phone>` removes. For a server with no desktop at hand.

The link is the desktop's plus `r=`, where the server waits on the relay,
so a phone with Termic Remote Pro can make even its first connection from
another network.

**How the phone reaches it.** At home or over a VPN: straight to the
server's addresses, free. Anywhere else: the relay, which the server dials
OUT to, so no port is opened on a router. Container bridges (`docker0`,
`br-<12 hex>`, `veth*`, ...) are left out of the addresses
(`net::container_interface`): a box with a dozen Docker networks would
offer a dozen dead ones. A phone on the relay then moves to a direct path
(WebRTC, "Direct path" below), which a server answers as a desktop does.

**What listens, and when.** A TCP port (the first free from 23620, then
kept in `phones.json`) on every interface, only while a phone is paired or
a code is on offer; it closes with the last unpair. It answers the
stream's WebSocket upgrade and nothing else, and a connection that does
not prove a pair key within 10 s is dropped. `phones.json` is 0600. A
firewall on the server has to let that port in for the home path; the
relay needs nothing.

**What a phone may do there**, next to what it does through a computer. The
two are kept in step on purpose: `phone_may` (`session.rs`) names every
command with no catch-all, so a new one does not compile until somebody
decides whether it works here too. Change this table with it.

| | Through a computer | Straight to a server |
|---|---|---|
| List, read, send, answer, terminal, stop, start, rename, pin, archive, send pictures | yes | yes |
| New task: worktree, main checkout, existing branch, base, prompt or a library one, YOLO, creation log | yes | yes |
| New task: with chosen credentials | yes | yes, the server's own |
| Switch a task's credentials | yes | yes |
| Add credentials and sign in to them | no, on the computer | yes |
| New task: from a pull request, sandboxed | yes (not for a server's project) | no |
| Groups: make, join, leave, name | yes | yes |
| A task named by its agent's own title | yes | yes |
| Dictate and call | Claude, Codex, Antigravity on a Mac; Claude on a server | Claude |
| Relay, direct path (WebRTC), notifications | yes | yes |
| More agents or terminals in a task, run scripts, plans | yes | not yet |
| Pictures and videos an agent shows | yes (not from a server's agent) | no |
| `exec`, adding projects, `quit`, other phones | no | no |

A server from before new tasks says nothing of `new_task` in its welcome, and
the phone then hides + and the groups.

**New tasks with no desktop** (`create.rs`). The server has no agent table and
gets none. The desktop leaves what its own starts would use, the **kit**
(`Command::Kit`, kept in `kit.json`, 0600 since an agent's environment can
hold a key):

- each agent's command line and environment, built by the same
  `spawnArgsForCli` a tab here uses (`src/lib/serverKit.ts`), with
  `{UUID}`, `{WORKSPACE_NAME}`, `{WORKSPACE_PATH}`, `{BRANCH}`, ... left
  for the server to fill in;
- the prompt library (a phone is sent the titles, never the texts);
- each project's default agent, base branch, files to copy, folders to link,
  setup script and whether to fetch first (`server_kit` in Rust).

It is sent when a server connects and whenever any of it changes, by every
desktop with a project there; the last one sent wins, whichever desktop or
profile it came from. Until one has been, `new` says to open Termic on a
computer once.

The worktree is cut by `termic_remote::worktree`, the code the desktop uses
(it only runs git through a trait: here, or over ssh), into the folder the
desktop would pick. The setup script runs beside the agent as `<task>:setup`.
The first prompt is typed once the agent takes one, and if it asks something
first ("Trust this folder?"), only after a person has answered. A desktop that
connects later gets the task with its session id and YOLO, so it goes on in
the same conversation.

**Starting an agent with no desktop.** Only the desktop knows how an agent
is started, so the server keeps the last start of every `<task>:agent`
(`spawns.json`, 0600: argv, folder, environment) and replays it, with the
one change that continues the conversation: Claude's `--session-id` becomes
`--resume` once that session exists. Codex, Antigravity and OpenCode
continue "the latest in this folder", so only in a worktree of the task's
own; in a shared checkout they start fresh. A task never started since the
server learned this says so.

**After a reboot** nothing but ssh used to start the daemon, which would
leave a paired phone with nothing to reach. While a phone is paired the
user's own crontab holds one `@reboot` line, marked as termic-server's and
removed with the last phone. No cron: it is logged, and the phone waits
for the next desktop connection.

**Notifications** are sent by the server itself (`announce`), by the same
sealed push as the desktop's: a question after it has stood for 3 s, a
finish after 10 s, to phones with Pro that do not have the app in front.
A phone paired with a desktop too would hear of everything twice, so a
desktop tells each server which phones it notifies itself (`phone covers`,
on every connect and change), and the server stays silent about those
while that desktop answers: it waits up to 25 s to hear from it, since a
laptop whose lid just closed still looks connected.

Tests: `termic-server/tests/e2e.rs` (pairing, the port, what is refused,
driving a task with no desktop) and `remote.e2e.ts` (the dialog). Test
seams: `TERMIC_SERVER_PHONE_BIND=127.0.0.1:0`, `TERMIC_SERVER_NO_RELAY=1`.

## Push

A phone in a pocket has no stream: iOS suspends the app seconds after it
leaves the screen. Push is how "needs you" reaches it. Apple's and
Google's sender keys cannot ship inside the app, so termic.dev sends the
push; what it says is sealed to the phone first, so termic.dev, Apple and
Google carry ciphertext they cannot read.

- **The phone** asks for nothing on its own. "Notify me when away" in its
  Settings is the one place that shows the system prompt. Once allowed it
  registers its device token with `POST https://api.termic.dev/v1/push/register`
  and gets back an opaque `handle` (the token sealed with a key only
  termic.dev holds, so the desktop never sees the device token). Then, on
  every connect after the welcome and whenever its entitlement token is
  refreshed, it sends `push_reg { handle, key, ent }` over the sealed
  stream: `key` is a random 32-byte push key (base64url) the phone keeps
  for this computer, `ent` its entitlement token (empty without one). An
  empty handle unregisters. An older phone's `push_token` still parses and
  is ignored: a raw device token is useless without the sender keys.
- **The desktop** keeps the last `push_reg` on the phone's pairing
  (`peers.json` `phones[].push_reg`; an older record's `push` is dropped).
  Every unread edge the notifiers see (src/hooks/useAttentionNotifier.ts,
  and a paired computer's alerts in src/lib/remote.ts) goes to `pushPhones`
  (src/lib/ipc.ts) and on to `phones_push` (src-tauri/src/push.rs) with
  its task id and whether it is a needs-you. A paired computer's task goes
  without an id (a tap opens the list): only this computer's own tasks and
  its servers' are in the list it gives phones. This is separate from the
  desktop banner: Desktop notifications can be off and phones still hear.
  It is held back while the person is at this computer: the machine must
  go without input for a delay first, one for a needs-you (default 30 s)
  and one for a finished turn (default 2 min); 0 is right away, -1 never.
  The two values are per phone: each `PhoneRecord` in `peers.json`
  (`notify_attention_s`, `notify_done_s`), falling back to the machine-wide
  pair of the same names from before they were per phone, then the
  defaults (`Node::notify_prefs_for`). They are set on the phone's own card
  in Settings > Mobile (Settings > Notifications only points there), and
  a phone reads its own as `{"t":"notify_prefs","attention_s","done_s"}`
  after its welcome and sets them by sending the same shape back; a change
  made on the desktop is sent to the phone if it is open. The idle time is
  the whole system's (macOS `CGEventSourceSecondsSinceLastEventType`,
  Windows `GetLastInputInfo`), so typing in a browser beside Termic counts
  as being here; Linux falls back to Termic's own last input
  (`sinceLastInput` in src/lib/userPresence.ts). A push held back this way
  is not sent later. "Watching" a task (selected, in a focused window)
  silences only the desktop banner, never the phone: a window left
  frontmost while you walk away says nothing about whether you are there,
  so a watched task's needs-you and done still reach phones
  (src/lib/phonePush.ts), and only the idle delay holds them back. Each
  phone's own switch decides whether it registers
  at all.
  For each paired phone that is not connected right now AND
  whose entitlement checks out with `push` (src-tauri/src/entitlement.rs:
  ed25519 signature against the built-in `ENT_PUBLIC_KEY`, `exp` in the
  future, `push` in `ent`), it POSTs `https://api.termic.dev/v1/push`:

  ```json
  { "handle": "...", "ent": "...", "kind": "attention" | "done",
    "collapse": "<22 chars>", "c": "<this computer's id>", "ct": "<b64url>" }
  ```

  - `ct` = `b64url(nonce(12) || ChaCha20-Poly1305(push key, json) || tag(16))`
    over `{"title","body","task"}`: the desktop banner's own lines
    (title "project · task", body the question or permission text the
    notification carries) and the task id. A random nonce per push.
  - `collapse` = the first 22 characters of base64url(SHA-256(push key ||
    task id)): one per phone and task, so a newer push replaces the older
    one, and opaque to termic.dev.
  - `c` tells the phone which computer's push key opens it.
  - `kind` is `attention` for a needs-you (an agent's attention or bell
    mark, a paired computer's waiting task), `done` otherwise.
  - A 410 means the device is gone: that phone's registration is dropped
    (only if it still holds that handle). Anything else is logged under
    `[push]` and never retried: the phone sees the change when it opens.
  - A phone without a valid `push` entitlement gets nothing.

## Switching machines on and off

`termic peer connect [machine] [--off]` / MCP `peer_connect`, and Settings >
Machines in Termic Remote: the sidebar row's switch (`remote-off.json`),
remembered. A phone may; a paired computer may not (`drive_denied`).

## Pictures and files

`termic show <file>... --caption "..."` / MCP `show_user` (cli_server.rs
`handle_show`, shown.rs): an agent shows the user files. Each is COPIED into
`<global dir>/shown/<task id>/` (a temporary screenshot is overwritten by the
next), 20 MB each or 100 MB for a video (a phone holds other files whole in
memory), at most 100 files or 400 MB per task, oldest out, gone with a hard
delete. The desktop draws them in the task's Shown tab; phones are told as
`termic notify` tells them (never past a delay of the user's).

- **In the chat** a shown call is a turn of its own, placed by time, with
  `files: [{id, name, mime, size}]` and the caption as its text, which is
  what an older phone draws. Claude's own `SendUserFile` becomes the same
  turn: its result records each file's path, and the desktop copies it when
  the transcript is read.
- **The bytes** are asked for with `{"t":"file_get","id","task","file","at"}`
  and come as `{"t":"file_data","id","data","size"}`, 192 KB a piece, the
  client asking for the next one. By ID, looked up in the task's index: no
  message carries a path, in either direction.
- **Videos** (mp4, mov, webm) are cards in the chat. Before a tap the phone
  asks only for the pieces with the index and the first frame, its thumbnail
  (`file_get` answers from any `at`); tapped, it fetches the rest to disk and
  plays it full screen.
- **`show` itself is refused to phones and paired computers** (`drive_denied`):
  it reads a path on this machine. A caged agent cannot run it (no control
  socket), and a path out of a caged or Docker task's transcript is never
  opened.
- **The hint.** A prompt sent from a phone writes `<global dir>/hints/<task>`
  before it is typed; claude's `UserPromptSubmit` hook (the working script)
  prints it for the model and removes it, so the agent knows the user is on
  their phone. `$TERMIC_HINT` names the file. Unread, it goes after 10 minutes.
  Checked against a real Claude, with and without it. Other agents' hooks do
  not print it yet.
- Server tasks: not yet. termic-server drops the files from its transcripts.
  Nor can an agent there show one: a server has no `termic show`, and Claude
  Code 2.1.358 offers no `SendUserFile` on a box.

## Agents notifying the user

`termic notify "<message>"` / MCP `notify_user` (cli_server.rs `handle_notify`,
push.rs `agent_notify`). For when the agent stops blocked on the user (once,
saying what it needs), when the user asked to be told (`--asked`), or for news
they would want now; never for finished work or a question, which Termic
already notifies. An agent's notify also stands in for that task's "work done"
push: one sent in the 2 minutes before a turn ends holds that push back
(push.rs `phones_push`), so a blocked agent reaches the user once. The reply carries what reached whom, and one sentence saying
what the automatic notifications will do (`--status` sends nothing and returns
only that).

- **Desktop:** the banner, if desktop notifications are on; a toast over a task
  being looked at.
- **Phones:** one with the app open that said so (`notice` in its hello) gets
  `{"t":"notice","title","body","task"}`; the others a push. Not `asked` and the
  user at the computer: held, by the "needs you" delay. That delay set to never,
  or anything the phone turned off, is never overridden.
- **What a phone allows** it says itself, in `push_reg` `state`: `on`, `off`
  (the app's switch), `denied` (the phone's settings), `no_pro`, `unavailable`.
  Kept per phone (`notify_state`). An older app sends none, and is judged
  by whether it has a handle and Pro.
- **Limits:** one line, 500 characters, 10 s apart, 20 an hour per task.

## Relay

When no direct address works (the phone is on cellular, another network,
behind a carrier NAT), the phone reaches the computer through termic.dev's
relay, which splices two WebSockets and copies bytes it cannot read: the
sealed handshake runs end to end, exactly as on the LAN.

- **When**: while mobile remote control is on AND a phone is paired, Pro or not,
  unless the user turned the relay off in Settings > Mobile ("Reach this
  computer away from home", on by default; `peers.json` `relay_off`):
  off is off for every phone, Pro included (`Node::relay_wanted`). A
  phone is then told so with an empty `relay` message (no address, no
  servers; `Node::relay_message`), sent at once to open phones too, and
  says "Relay turned off on this computer" instead of offering Pro. Every paired phone is told the relay address
  after its welcome, so a phone that buys Pro while away from home already
  knows where to dial and gets through at once, with no trip home first.
  A free phone gets nothing through the relay: it checks each phone's
  token as it connects. Re-checked when sharing is switched, when a phone
  pairs or is unpaired, when a phone registers, and on every 25 s ping.
- **What the host does** (termic-remote/src/relay.rs, shared by the desktop and termic-server): keeps one control
  socket open to `wss://relay-eu-central.termic.dev/v1/host?addr=A`,
  where A is 16 random bytes (base64url) made once and saved in
  `peers.json` `relay_addr`, never the instance id. It pings every 25 s
  (Cloudflare drops a socket idle for 100 s) and reconnects with
  exponential backoff (1 s to 60 s, 50-150% jitter). For each
  `{"t":"incoming","conn":C}` it opens `/v1/accept/C` and serves it with
  `remote_server::serve_conn`, the same handshake and session as a LAN
  connection (`serve` is the LAN upgrade in front of it), registered as
  live so unpairing or sharing off cuts it the same way.
- **TLS**: rustls with the platform verifier (the OS trust store, as the
  credential broker's upstream), the in-house WebSocket (`termic_remote::ws`)
  on top. The TLS session is shared by a reader that blocks on the raw TCP
  without the session lock and a writer that takes it per frame, so no
  side polls.
- **The phone** is told after the welcome, while the relay is on:
  `{"t":"relay","addr":A,"servers":["wss://relay-eu-central.termic.dev"]}`
  (also at once when its own `push_reg` is what turned the relay on). It
  saves it with the computer and dials `/v1/connect?addr=A&t=<token>` when
  the direct addresses fail.
- Log lines, under `[relay]`: `control socket open`, `control socket
  closed` / `control socket: <error>`, `no paired phone has the relay now,
  closing`, `off`, `accept <conn>: <error>`. A phone that came through the
  relay logs `[remote] <phone> (Phone) connected from the relay`.
- All of this is the Rust side: the webview's CSP is unchanged.

## Direct path

A phone that came through the relay moves, when it can, to a path straight
to this computer: WebRTC, with ICE punching both NATs. No VPN and no port
forwarding; the same round trip as a VPN (43 ms against the relay's 180 ms
from a phone on LTE in one measurement). Where punching fails, the phone
stays on the relay.

- **Who**: only a phone whose connection came through the relay
  (`Via::Relay`; on a server `Session.relayed`), so only a Pro phone. Its welcome carries the `p2p` cap and
  its `relay` message `stun` (`stun:stun.termic.dev:3478`, termic.dev's
  STUN; a DNS-only name, since the proxied ones cannot carry UDP; none in
  the e2e build). A phone on the LAN is neither offered it nor answered, and a
  computer never uses it (`Node::stream_authorized` refuses `Via::Direct`
  for anything but a paired phone).
- **Setup**: the phone sends `{"t":"p2p_offer","id":I,"sdp":S}` over the
  sealed connection (every candidate gathered, no trickle); the desktop
  answers `{"t":"p2p_answer","id":I,"sdp":A}` or `{..."error":E}`
  (termic-remote/src/direct.rs, str0m). Its one UDP socket offers a host
  candidate and a server-reflexive one from STUN.
- **The path**: when the data channel opens, the desktop serves it with
  `remote_server::serve_conn` like any connection (`Via::Direct`): the
  sealed handshake runs over it from the start, so the channel is only a
  pipe. The phone moves onto it, then closes the relayed one. A frame can be
  bigger than a data channel message, so frames travel as chunks of at most
  16 KiB, byte 0 being 1 on the last (`direct::chunks` / `Joiner`).
- **Threads**: one per path. It blocks on its UDP socket with str0m's own
  deadline; a frame to send wakes it with a one-byte datagram from a second
  socket, so nothing polls. Unpairing or sharing off cuts it like the others
  (`Kill::Direct`), with an SCTP shutdown so the phone sees it at once.
- **Shown** in Settings > Mobile as "Connected now, directly (away from
  home)" (`PhoneView.via_direct`).
- **Round trip**: on any connection to a host whose welcome has the `rtt`
  cap, the phone reports what its last `ping` to `pong` took,
  `{"t":"rtt","ms":N}`, after each pong. Its card in Settings > Mobile shows
  it (`PhoneView.rtt_ms`, the newest live connection's; redrawn only on a
  change of 5 ms or more). A host without the cap is never sent it: an
  unknown message ends the connection there.
- Log lines: `[direct] <phone>: path open`, `[direct] ended: <why>`,
  `[direct] no answer from STUN: host candidate only`. The phone's
  connection logs `[remote] <phone> (Phone) connected from a direct path`.

## Voice

A phone talks to a task's agent through the agent's OWN voice: the phone
never recognises speech. Three agents have one, each driven with its own
keys (`termic_remote::voice::Agent`, screens read by `screen::voice_of`):

| Agent | Dictation | Call | Hang up |
|---|---|---|---|
| Claude Code | `/voice hold`, its push-to-talk key held | `/voice call` | ctrl+x h |
| Antigravity (`agy`, 1.6.1) | `/voice dictate`; Enter inserts, Esc discards | `/voice live` | F7 |
| Codex (0.179) | none | F8 (its `/voice` conversation) | F8 |

**Termic never recognises speech itself, anywhere: no Apple or Android
speech recognizer on the Mac or the phone, no Whisper.** Voice only drives
the agent's own voice mode. An agent without dictation (Codex) gets no
dictation from Termic; that is a decision, not a gap to fill.

An agent on a server hears through the server itself (below, "On a
server"); the computer the phone is paired with is macOS only for now: the
capability `voice` is advertised to a driving
phone only by a Mac, and the phone shows its mic and call button only
then, on a Claude task; on an Antigravity task with `voice_agy` too, and
on a Codex task with `voice_codex` (the call button only: Codex has no
dictation). The desktop footer drives the same three (`VoiceButtons.tsx`).

- **Termic Remote Voice** (`src-tauri/macos-audio/`) is a HAL plug-in: a virtual
  48 kHz microphone that plays what Termic feeds it (custom property
  `tfed`). No speaker. `build.rs` compiles it into the app; Settings >
  Mobile's "Talk to your agents from your phone" switch installs or
  removes it in `/Library/Audio/Plug-Ins/HAL` behind an administrator
  prompt (`voice_device_set`); a phone's request on a Mac with it off is
  refused with a pointer there, and an outdated copy is updated (password
  on the Mac) and the phone told to try again. While a session runs it
  is the Mac's default input; the old default comes back at the end
  unless the user picked another device meanwhile.
- **Claude's voice on a call** comes from Claude Code's own processes
  (`voice_audio::Tap`, a child process running `ClaudeVoice`): a Core Audio process tap of the PTY's
  process tree (refreshed every 250 ms, as a helper that plays may start
  later), muted on the Mac while tapped, read through a private aggregate
  device clocked by the Mac's speakers. The Mac's default output and
  every other app's sound are left alone. Taps need macOS 14.2: an older
  Mac adds `voice_no_call` to `voice` and the phone hides its call
  button (dictation still works). The first tap asks for macOS's
  "record system audio" permission (`NSAudioCaptureUsageDescription`).
  A tap takes about a second to start; it opens when Claude Code starts
  listening, before Claude first speaks. `a_tap_hears_one_process_and_only_it`
  (ignored; plays a sound) checks it end to end against `say`.
- **The capture is a process of its own** (`--termic-voice-tap <pids>`, 16 kHz
  PCM on its stdout), so it can be killed. While macOS asks "would like
  access to record your system audio", every Core Audio call on the tap
  blocks until someone answers, `AudioDeviceStop` included. In Termic's own
  process that hung the call's thread for good: the caller, away from the
  Mac, heard nothing, the call never ended, and every later one was refused
  until a restart. With no "ok" from the capture in 6 s the call ends and the
  phone is told to allow it at the Mac.
  `may_record_system_audio` checks first, so that is the rare case: a call
  without the permission does not start, and has macOS ask. The same row as
  the microphone's asks for it at setup (`voice_system_audio_permission`).
  Reading and asking go through TCC's own private calls, looked up at run
  time, because macOS has no public ones.
- **A phone takes over from itself** (`claim`): one closed mid-call is back
  before the Mac has noticed it left. Its old session is hung up first, and
  says nothing to the phone. Another phone is refused, by name.
- **The microphone permission** is Termic's own: Claude Code runs under
  Termic, so macOS asks about Termic the first time it records. Left to
  the first dictation, that prompt sits on a Mac nobody is at and Claude
  Code records silence ("Claude Code heard nothing" on the phone). So the
  pairing dialog's success state asks for it (`voice_mic_permission`,
  AVCaptureDevice) with an Allow button, or links to System Settings once
  it was denied.
- **Wire**: the phone sends `voice_start {task, tab?, mode: "dictate" |
  "call"}`, then `voice_audio {data}` (16 kHz mono s16le, base64) and
  `voice_stop {action: "keep" | "cancel"}`; the host answers
  `voice_state {state: "live" | "ended" | "error", message?}`,
  `voice_text {text, done?}` and, on a call, `voice_audio`. One session
  per Mac: there is one default input.
- **Dictation** (`remote_voice.rs`) turns on `/voice hold` if Claude
  Code's settings do not already have it, then holds the push-to-talk key
  by typing a space every 40 ms (a held key's repeat). The input box
  fills as Claude Code hears; changes go to the phone every 200 ms. On
  `keep` it waits for the box to settle, empties it and sends the text
  with `done`. The phone sends it (hold to talk: release sends, sliding
  left past 90 pt cancels) or puts it in its composer (tap, tap again:
  the user sends).
- **A session holds an `NSProcessInfo` activity** (`voice_audio::Awake`,
  user initiated and latency critical). With the screen locked, or no
  Termic window in view, macOS naps the app and stretches its timers: the
  40 ms repeat was measured at 235 ms (47 ms with the activity), so
  Claude Code read typed spaces, not a held key, and never opened the
  microphone ("Claude Code heard nothing").
- **A call** types `/voice call` (Claude Code's echo-cancelled two-way
  mode), streams Claude's voice (the tap, above) back to the phone, and hangs up
  with ctrl+x h when the phone does. The phone runs iOS voice processing,
  so Claude's voice from its speaker is not heard back. A call already
  running at the desk is hung up and started again: Claude Code keeps the
  devices it opened, so taken over as is it went on listening to the Mac's
  microphone while its voice played there too, and heard itself.
- **Antigravity** streams the words into its box while it records
  (`● Recording 00:04  enter or f5 to insert`), and after Enter shows
  `Finishing up...` until the last words are in; the session sends each
  change to the phone, then empties the box as for Claude. Its command
  menu takes an Enter written together with the text as its first match
  (`/voice dictate\r` ran `/voice`, a call), so the command is typed, the
  box read until it shows the whole of it, and Enter sent 300 ms later.
  A call's status row reads `● Live 00:08 · speaking · f6 mute · f7 hang up`.
- **Codex** shows `voice ● listening    f9 mute    /voice stop` over its
  input while a call is up (`connecting` first). F8 toggles, so the hang-up
  is only sent while that row is there. Its voice plays from its own
  process only because Termic starts it with `--no-daemon`: attached to the
  shared `codex app-server` daemon, the daemon plays it, outside the tab's
  process tree, and the tap hears silence.
- **A call in the chat**: Codex writes each side of a call to its rollout
  as `realtime_item` / `transcript_segment` (role user or assistant), and
  hands its main thread a `<realtime_delegation>` message that is left
  out. agy hands its agent a person's prompt `<talker_agent_context>` of
  `[<time>] user: "..."` and `[<time>] talker: "..."` lines, repeating
  some of the last block's, so each line is read once by time and speaker.
  A call's first prompt puts `<voice_instructions>` before it, agy's own
  words, left out (`transcript.rs`).
- **Calls on the desktop** (`src/lib/voiceCalls.ts`, macOS): one timer reads
  the last rows of every agent tab once a second, whoever started the call,
  and `CallBadge.tsx` draws a red phone on its sidebar row (a struck-out
  microphone while muted; a click toggles it). Dictating from the footer
  mutes every other call first and unmutes only those afterwards. The mute
  keys TOGGLE (ctrl+x m, F6, F9), so the screen is read before one is sent:
  all three name the state in the call's row, and shorten that row to fit, key
  hints first, so it is read by how it starts (measured down to 34 columns in
  Claude Code 2.1.355, agy 1.6.2 and Codex 0.179). A state
  just sent wins over the screen for 2 s, until the agent has redrawn.
  Dictation started from the keyboard, or in another app, is not seen.
  The footer never asks for an empty input box: a held Space (Claude Code)
  and F5 (Antigravity) add to a draft, F6 and F8 start a call around one, and
  for Claude Code's typed `/voice call` a draft is stashed first (ctrl+s;
  Claude Code restores it by itself). The phone's dictation still empties
  the box, and a draft at the desk with it.
- **End to end**: `agy_voice_end_to_end` and `codex_call_end_to_end`
  (`remote_voice.rs`, ignored) run the real agent in a PTY behind the stub
  host and drive it through the same `start` / `audio` / `stop` a phone's
  messages reach, with `say` speech fed in as the phone's microphone. They
  check the dictated words, that a cancel sends none, that the agent's
  voice comes back on a call (voiced samples, not silence) and that the
  call is hung up. Route the Mac's output to BlackHole first if nobody
  should hear the answer.
- **On a server** (Claude Code on Linux only), through the desktop or straight
  (then the server runs the desktop's own driver, `termic_remote::voice`,
  itself: `termic-server/src/talk.rs`). The box has no sound, so
  termic-server makes some (`termic-server/src/voice.rs`). Claude Code opens
  the default ALSA device; an agent's PTY is started with `ALSA_CONFIG_PATH`
  naming `~/.termic-server/voice/asound.conf`, whose default device is a
  plugin of ours (`termic-server/voice/termic_pcm.c`, a 7 KB `.so` carried in
  the server build): two FIFOs, paced by the clock, that never block. No
  root, nothing outside `~/.termic-server`, and only `claude` gets the
  variable, so a shell keeps the box's real sound. The box needs
  `libasound.so.2`, and for dictating with no sound card at all (a VPS)
  `arecord` from alsa-utils: with no card in `/proc/asound/cards` Claude Code
  records through that instead of opening the device itself, while a call
  opens it either way. What is missing, the phone is told to install. The Mac
  drives Claude's commands and reads its screen over the PTY as for its own
  agents, with the capability `pty_voice`: `voice_start` with the PTY's id as
  the task, `voice_audio` both ways, `voice_stop`. Two things happen on the
  box instead: the held key is typed there (a network stall of 100 ms would
  read as letting go), and a dictation's key is released only once the
  microphone's queue was heard (`voice_state ended`), so its last words are
  not cut. On a call a microphone more than 0.4 s behind skips ahead to the
  newest 0.1 s, or one hiccup would delay every answer after it. An agent
  started by an older termic-server has no such device until it is started
  again; updating the server restarts them anyway. Termic Remote Voice and
  the system-audio permission are not involved.
  Two traps: ALSA's own `type file` plugin over `null` does not work (it
  keeps no time, and its `infile` is silence once playback and capture are
  separate devices), and a plugin that only wakes pollers after `start` is
  never written to, since a player polls for room first.
- **Reading Claude Code's screen**: Claude Code repaints only the cells
  that change, so a replay of the retained output tail (`screen_of`)
  shows little more than the level meter once the last full frame has
  left the 256 KB ring, which a few minutes of the meter does. A voice
  session subscribes to the PTY and keeps one live `screen::Screen` for
  its whole length, and sends ctrl-L (a full repaint) if the box is not
  on it at the start.
- Log lines, under `[voice]`: `<phone> dictates|calls in <task>`, then
  `ended: X s of microphone, peak N; Y s of the agent, peak M`. A peak of 0
  means the phone sent silence.
- Testing on the iOS simulator: its microphone needs macOS's permission
  for `SimulatorTrampoline.xpc` (until it is answered, the app's audio
  engine hangs in `inputNode`). It listens to the Mac's REAL microphone
  until told otherwise, and a scripted run once dictated the room to
  Claude Code (cancelled, but the audio had already gone to be
  transcribed). First set the built-in microphone's input volume to 0,
  then pick BlackHole under Device > Sound > Input (Xcode 27: Device Hub,
  whose menu ignores a scripted click unless the app is in front and the
  menu was opened), and check with Core Audio's process list
  (`kAudioProcessPropertyDevices`) that the app holds BlackHole before
  anything listens. "Use System Settings" follows the Mac's default input,
  which is Termic Remote Voice during a session, so it hears itself.

## Not done / known limits

- termic-server builds: `scripts/build-termic-server.mjs` builds static
  musl binaries for Linux x86_64 and aarch64 (cargo-zigbuild) and, on a
  Mac, macOS aarch64 and x86_64, into `src-tauri/resources/termic-server/`,
  which `tauri.conf.json` bundles. The release workflow's `server-bins`
  and `server-bins-mac` jobs build them, every build job bundles all four,
  and `build-mac` signs the macOS ones with the Developer ID first
  (notarization refuses an unsigned Mach-O in the bundle); one installed
  over ssh keeps the linker's ad hoc signature, which is enough (no
  quarantine on a file copied by ssh). Install looks in the bundle (in
  debug builds, only in `TERMIC_SERVER_BIN_DIR` when set). A box the
  desktop does not reach stays on its build until it does.
- Windows: a Windows desktop is a host and a client like any other, using
  Windows' built-in OpenSSH for servers; servers themselves run Linux or
  macOS (`termic-server` is unix only). Details in
  [windows.md](windows.md); compiled for Windows, not yet driven on one.
- What a phone connected straight to a server does not have yet is the table
  in "A phone straight to a server". Through the desktop it drives a
  server's tasks too (the server's connection carries one terminal at a
  time, so the phone and the desktop opening different server tasks take
  turns), not a paired computer's.
- Push and the relay need an entitlement on a paired phone; without one
  the phone notices changes only while open, and only on a network where
  it reaches the computer directly.
- A paired computer's tasks have no file tree, editor or diff in the
  desktop view (a server's do: see "Servers").
- Voice is macOS only. On Windows and Linux there is no Termic Remote Voice
  yet, and the phone hides its mic and call button.
- The other screen readers here (questions on a phone) still replay the
  output tail, and can miss Claude Code's screen the same way after a
  long stretch of small repaints (see "Voice").
- On the phone, the screen reader understands Claude's, Codex's and
  Antigravity's prompts; other agents' fall back to Approve (Enter) /
  Deny (Esc) with the terminal in view.
- Test seams (debug builds only): `TERMIC_DEBUG_PHONE_PAIRING=<file>`
  keeps a phone pairing on offer and writes its link there;
  `TERMIC_SERVER_BIN_DIR` as above; `TERMIC_SSH_BIN`, the e2e suite's
  stand-in for ssh (`e2e/fixtures/fake-ssh.sh`, a real termic-server on the
  runner for the host `termic-e2e-local`).
