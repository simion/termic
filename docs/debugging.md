# Debugging Termic

For anyone with a wrong state, a wrong notification, a dead terminal or a
sandbox that denies too much, and for the agent they point at it. The logs are
always on, so the evidence is already on your disk when you notice.

## Let your agent do it

Paste this into any agent, in a Termic task or outside one, with the first line
filled in:

```
Something went wrong in Termic: <what you saw, in which task, at what time>.
Read https://github.com/simion/termic/blob/main/docs/debugging.md and find out
why from the logs on this machine. Only read: change no files and restart
nothing. Quote the log lines that prove it, with their times, and tell me what
you checked that was fine. If it is a Termic bug, search the open and closed
issues, then draft a report for me following that page's "Reporting it". Do not
post it.
```

An agent in an `enforce` sandbox cannot read the logs. Use one outside it.

## Where the logs are

| | Folder |
|---|---|
| macOS | `~/Library/Application Support/termic/logs/` |
| Linux | `~/.local/share/termic/logs/` (or `$XDG_DATA_HOME/termic/logs/`) |
| Windows | `%LOCALAPPDATA%\termic\logs\` |
| a server (termic-server) | `~/.termic-server/` on the server |
| `tauri:dev` and the e2e suite | the OS temp folder, `-dev` and `-e2e` in the name |

Up to 2.5.2 the first two files below were in the OS temp folder instead.

| File | What it holds |
|---|---|
| `termic-workstate.log` | every state a tab took or was refused, every hook report, and what became of each phone notification |
| `termic-debug.log` | the app: terminals, sandbox and proxy, servers, phones, pairing, pushes, git |
| `panic.log` | crashes, with their backtrace. Missing means none |

Times are **UTC**. Each file moves to `<name>.1` at 8 MB (`panic.log` at
512 KB), so look in both.

## A state or a notification is wrong

Find the task's lines around the time you saw it:

```sh
cd ~/Library/Application\ Support/termic/logs
grep -h 'task="fix-login"' termic-workstate.log.1 termic-workstate.log 2>/dev/null | grep -v row-badge | tail -60
```

Read them in order. The line that matters is usually the one BEFORE the wrong
state.

| Line | Says |
|---|---|
| `spawn` | which agent, and whether its hooks are installed (`hooksInstalled`) |
| `hook-osc osc=hook;C` / `;D` | a hook reported working / done |
| `set` | a state change: `from`, what was asked (`req`), why, what it became (`eff`) |
| `refused`, `downgrade` | a state was asked for and not given, and by which rule |
| `hook-delegated` | the agent stopped with work still running, and what Termic made of it |
| `session-reported` | the agent's session id changed |
| `ceiling-backstop`, `delegated-grace` | Termic guessed: nobody reported the end |
| `done-repeat`, `done-unasked` | a done that rang nothing, and why |
| `push-held`, `push-cleared`, `push-done`, `push-skip` | a finished turn on its way to phones: held, dropped and why, handed on (by task and tab id) |

What each shape usually means:

- **`hook;D` in the middle of a turn.** Something else reported into this tab.
  Look for a `session-reported` just before it with another agent's id: an
  agent run by this one did exactly that until 2.5.2.
- **No `hook-osc` lines at all.** The hooks are not installed, or the agent
  does not run them: Settings > Agents, "Show recent hook reports".
- **`ceiling-backstop` or `delegated-grace`.** No done arrived. The question is
  why the agent did not report one.
- **The last `set` is right and the row is wrong.** A display bug: look at the
  `row-badge` lines after it.
- **No push on the phone.** `push-cleared` or `push-skip` in the state log says
  why. After `push-done`, the `[push]` lines in `termic-debug.log` say what
  happened next: `not yet` (you were using this computer), `no phone is away`,
  `sent to`, or the relay's answer.
- **A server's task.** The same files on your computer, if the task was open
  here. Otherwise `daemon.log` on the server.

[agent-states.md](agent-states.md) has the rules behind every state, and
[agent-hooks.md](agent-hooks.md) what each agent reports.

## Something else

| Symptom | Look at |
|---|---|
| a sandboxed agent is denied something | the task's Sandbox panel, then [sandbox.md](sandbox.md) |
| a terminal will not start or ends | `termic-debug.log` at that second |
| phone or other computer will not connect | `[remote]` and `[peers]` lines in `termic-debug.log`, [remote.md](remote.md) |
| a server's terminals | `[server-pty]` lines |
| a `termic://` link does nothing | `[deeplink]` lines, [ipc.md](ipc.md) |
| the app vanished | `panic.log`, then Console.app crash reports on macOS |
| an agent's own conversation | its transcript: `~/.claude/projects/`, `~/.codex/sessions/` |

## Before you report it

1. Update. A bug that was fixed last week is the most common one.
2. Check it is not the agent: the same step in a plain terminal.
3. Search the [issues](https://github.com/simion/termic/issues?q=is%3Aissue),
   closed ones too.
4. Find the log lines. A report with the ten lines that show it is usually
   fixed the same day; without them it starts with a question.

## Reporting it

Open an [issue](https://github.com/simion/termic/issues/new) with:

1. Termic's version, your OS and its version, the agent and its version.
2. What you did, what you expected, what happened, and when (with the time zone).
3. The log lines, from a little before to a little after, not the whole file.
4. What you or your agent ruled out, and the cause if you found it.

**Clean the lines first. Issues are public, and the logs hold task and project
names, folder paths with your user name, host names and addresses, and session
ids.** Replace each with a placeholder, the same one everywhere it appears:
`/Users/u`, `fix-login`, `git.acme.com`, `192.0.2.1`. Conversations and file
contents are not in the logs; do not paste them from a transcript either.

A security problem does not go in an issue: use
[a private report](https://github.com/simion/termic/security/advisories/new).
