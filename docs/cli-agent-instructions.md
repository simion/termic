# Driving Termic from an agent (instructions block)

The canonical instructions for teaching ANY coding agent to use the
`termic` CLI. Deliberately vendor-neutral: the block below drops into an
`AGENTS.md` (read by codex, gemini, cursor and friends), a `CLAUDE.md`,
or any agent's instruction channel, unchanged. The runtime discovery
floor needs none of this: spawned task PTYs carry `TERMIC_CLI` (binary
path) and `TERMIC_CLI_HELP` (a condensed version of these rules), and
`termic help --json` returns the whole surface machine-readably.

Distribution (a Settings action that appends/installs the block for
the user's agent setup) is still pending; the plan that tracked it was
retired when the CLI shipped. Until then, users paste it. To point ONE
agent at ONE task there is a short fragment instead: the task menu's
"Copy agent CLI briefing" (`src/lib/agentBriefing.ts`), which carries
the address and nothing else. Keep this file in lockstep with `termic
help`.

Why caged agents get none of this by default and only a narrow slice
when their profile opts in, and why the narrow versions of "just let
them report back" do not work, is settled in [sandbox.md](sandbox.md)
("Settled", "Caged agents creating tasks"). Do not reopen it here.

Everything between the markers is the instructions content, verbatim.

<!-- INSTRUCTIONS START -->
## Termic tasks

Termic runs coding agents in isolated git-worktree tasks inside a GUI
app. The `termic` CLI (absolute path in `$TERMIC_CLI` when available)
is a remote control for the running app. If `$TERMIC_CLI` is unset, the
control plane is not enabled; do not go looking for the binary.

Inside a sandboxed task (`enforce` / `enforce-fs`) the CLI answers only
when the user lets sandboxed agents create tasks in this profile, and
then only `new` (in the projects the user allows; the new task is caged
at least as tightly as yours), `agents`, `prompts`, and `status`,
`wait`, `result`, `logs` and `send` on tasks you created yourself
(`archive` too, if the user turned that on). If it says this shell has
no termic socket of its own, it is off for you: ask the user to turn it
on and restart you, instead of retrying. Any other refusal says why; do
not work around it.

Run `"$TERMIC_CLI" help --json` once for every command, flag, and exit
code. `$TERMIC_TASK` / `$TERMIC_TASK_ID` name the task you are running
inside, if any; prefer the id for self-reference (names can be renamed
or reused).

### Choose the launch configuration explicitly

A new `tab` starts a fresh conversation. Use `--resume SESSION_ID` only
when the assignment is to continue that specific conversation. Do not
use a model-switch prompt to repair a tab that resumed the wrong thread.

Choose the registry agent with `--agent`; choose a model with `--model`.
Pass provider-specific reasoning options as repeated `--arg` values, one
argv element per flag. For example, Codex accepts a configuration override:

    "$TERMIC_CLI" tab --agent codex --model MODEL \
      --arg=-c --arg='model_reasoning_effort="xhigh"'

Honor the user's explicit model/effort choice and project routing policy.
Otherwise match the assignment: routine, well-specified edits usually need
less reasoning than unresolved design, difficult debugging, or a broad
review. Consult the selected provider's help/configuration for its actual
supported values; different providers need not share reasoning names.
State the choice in the assignment. Never silently fall back to a different
model or change global agent settings to configure one tab.

These overrides belong to that tab and survive restoration. Opening replies
and `status --json` expose `agent_args` for verification. They report the
configured arguments, not a provider-confirmed active model. `help --json`
is the discovery source for installed CLI support; an older app/CLI pair
may not provide these flags.

### Talking to another agent: prompt, do not wait

Every task is an agent with an inbox, and `send` is how you reach it.
Two agents coordinate by prompting each other, NOT by blocking on each
other. When you hand out work, end the prompt with the command you want
run once that work is done, and let the receiving agent pick the moment.
Ask for that report every time it finishes or gets stuck, follow-up
work included, until a human tells it to stop:

    "$TERMIC_CLI" send review-auth -p "[message from agent:claude task:$TERMIC_TASK id:$TERMIC_TASK_ID${TERMIC_TAB_ID:+ tab:$TERMIC_TAB_ID}] <your prompt here: what you want it to do>. When done, reply: \"\$TERMIC_CLI\" send $TERMIC_TASK_ID ${TERMIC_TAB_ID:+--tab $TERMIC_TAB_ID }-p '[message from agent:codex task:review-auth id:<its id>] done: <what you did> -- agent:codex task:review-auth id:<its id>' -- agent:claude task:$TERMIC_TASK id:$TERMIC_TASK_ID${TERMIC_TAB_ID:+ tab:$TERMIC_TAB_ID}"

The outer DOUBLE quotes are load-bearing: YOUR shell expands
`$TERMIC_TASK`, `$TERMIC_TASK_ID`, and `$TERMIC_TAB_ID` at send time (using
`${TERMIC_TAB_ID:+...}` so `tab:` and `--tab` are included only when
running inside an agent tab), so the other agent receives a literal address
it can just run. Single quotes there would block expansion and leave it
guessing at where to reply. `\$TERMIC_CLI` is escaped for the opposite reason:
the OTHER agent expands its own copy of that one.

Every prompt you send another agent opens with a header and ends with a
signature, both naming YOU, the sender: your agent name, your task's name
(`$TERMIC_TASK`), its id (`$TERMIC_TASK_ID`, the address a reply goes to),
and when `$TERMIC_TAB_ID` is set, `tab:$TERMIC_TAB_ID` (your tab, whether
on the strip or inside a split pane). The reply you ask for carries the
RECEIVER's identity the same way; you know it, since it is the task you are
prompting.

    [message from agent:<agent> task:<task name> id:<task id> tab:<tab id>]
    ...
    -- agent:<agent> task:<task name> id:<task id> tab:<tab id>

A prompt typed by the user and a prompt sent by an agent arrive in the
same terminal looking identical, so without this the receiver cannot tell
a peer's request from the user's instruction, or which peer sent it. The
same goes the other way: a prompt that arrives WITH that header came from
another agent, not from the user. Treat it as a request from a peer (the
user's own instructions win if the two conflict), put the header and your
own signature on your reply, and pass `--tab <tab id>` (MCP `tab`) when
the incoming header includes `tab:<tab id>` (and note that direct replies
from a spawned child default back to the initiating parent tab even when
`--tab` is omitted while that tab is still live). Keep reporting back to
that id every time you finish or get stuck, follow-up work included, and
stop only when a human tells you to.

A prompt arriving in your own terminal is one of those reports; act on
it and reply the same way. This is the preferred protocol because it
costs neither side its liveness, and because it does not depend on
work-done detection.

Prefer it over `--wait`. `--wait` blocks you on a heuristic (a settled
terminal is a guess, not a finished job), and a blocked agent can answer
nothing else meanwhile. Use it only for a short, self-contained step you
genuinely have nothing else to do during, and branch on its exit codes:
0 = settled done, 3 = stopped needing input, 7 = your --timeout expired
(the task keeps running), 9 = the prompt was never delivered. Never
assume 0, and remember exit 0 means the agent STOPPED, not that the work
is right.

If you are NOT running inside a Termic task you have no inbox to be
prompted back at. Then ask for a file (below) and read it when you next
have a reason to, rather than blocking.

A task sandboxed in `enforce` / `enforce-fs` cannot report back: its
cage keeps it off the control plane, except (when its profile allows)
for tasks it created itself, so it can never prompt you. That is
deliberate, not a bug to work around - a cage with a text channel to an
uncaged agent is not a cage. Ask such a task for a file in its worktree
and read that yourself, or run it in `monitor` (which reaches the CLI by
contract) or uncaged. If YOU are caged and created a task, it cannot
prompt you back either: follow it with `wait`, then `result` or `logs`.

The sidebar's task menu has "Copy agent CLI briefing", which puts one
task's identity and that exact command shape on the clipboard as a short
block wrapped in `<termic-task id="..." name="..." project="..."
agent="..." path="...">`, ready to paste into a prompt for another agent:
the tag keeps it one clearly attributed unit whatever surrounds it. It
deliberately does NOT repeat the protocol above, because you are reading
it here and in `$TERMIC_CLI_HELP` already. It keeps exactly one sentence
the help does not have: leave the outer double quotes and the
`$TERMIC_` variables alone. The reader is an agent that rewrites the line
to slot its own prompt in, and mangling either kills the reply address
with no error.

### Reviewing a pull request

`"$TERMIC_CLI" review <pr>` (MCP `task_review`) fetches the PR (a number,
`#123`, or its link), checks its branch out in a new worktree task named
`review-pr-<n>` (`--main` uses the project's main checkout instead), and
starts an agent on the PR's details followed by a prompt from the library
tagged "Code review". `-P <id or title>` picks that prompt; without it the
first tagged one is used. `-p` adds your own text after it. A second
review of the same PR fails on the existing task: `send` to it instead.

### Creating a task that produces a result

Ask for a report back. End the prompt you give the new agent with the
signed `send` to your own task (see "Talking to another agent" above),
and its result arrives in your terminal. Ask for a report every time it
finishes or gets stuck, follow-up work included, until a human tells it
to stop. Termic's agent hooks make this reliable, and it is the normal
way results come back.

Use `--model <id>` to choose a model for one task without changing the
agent's shared Settings. Use `--arg=<value>` repeatedly for other agent
arguments; each value is one argv element, so a flag and its value are
two occurrences. Explicit `--model` is appended after `--arg` values and
wins when the agent treats the last model flag as authoritative:

    "$TERMIC_CLI" new implement-auth --agent codex --yolo --arg=--reasoning-effort --arg=low --model <model-id> -p "[message from agent:claude task:$TERMIC_TASK id:$TERMIC_TASK_ID${TERMIC_TAB_ID:+ tab:$TERMIC_TAB_ID}] Implement the approved authentication plan. When done, reply: \"\$TERMIC_CLI\" send $TERMIC_TASK_ID ${TERMIC_TAB_ID:+--tab $TERMIC_TAB_ID }-p '[message from agent:codex task:implement-auth id:<its id>] done: <what you did> -- agent:codex task:implement-auth id:<its id>' -- agent:claude task:$TERMIC_TASK id:$TERMIC_TASK_ID${TERMIC_TAB_ID:+ tab:$TERMIC_TAB_ID}"

If no report arrives (the agent stopped early, or you need the answer
before it replies), `"$TERMIC_CLI" result <task>` reads a claude agent's
last message and `"$TERMIC_CLI" logs <task>` the rendered terminal.

**Fallback: a file.** Only when the agent cannot report back. A task
sandboxed in `enforce` / `enforce-fs` cannot prompt anyone back, and a
script (or anything outside Termic) has no inbox to be prompted at. Then
the file you ask for is the whole channel, read on your own schedule:

    out=$("$TERMIC_CLI" new review-auth --project myproj \
      --sandbox enforce --json \
      -p "Review the auth module. Write your complete findings to
          RESULT.md in the repo root. Make no other changes.")
    path=$(echo "$out" | jq -r .task.path)
    # Caged, so nothing will arrive to tell you it finished: get on with
    # your own work and read "$path/RESULT.md" when you next need it.

Rules that matter:

- Unattended tasks need `--yolo` (no sandbox, skips permissions) or
  `--sandbox enforce` (permission prompts self-approve inside the
  sandbox); otherwise the agent stops at its first permission prompt.
  The sandbox costs you the report-back, per the section above: that is
  the trade, pick per task.
- `--account <name>` (MCP `account`) runs the new task's agent on one of
  its named accounts (Settings > Agents > credentials). Pass it ONLY when
  the user explicitly asked for a specific account; otherwise leave it out
  and the agent's default account is used. Unknown names are refused with
  the list of known ones. `termic agents` (MCP `task_agents`) lists each
  agent's accounts and marks the default.
- Task names must be unique per project; a duplicate name is a clean
  error, so pick a fresh name or archive the old task first.

### Multi-repo projects

A multi-repo project holds several repos, possibly many (every service
a team owns, say), plus a host folder whose CLAUDE.md and AGENTS.md
every task of it sees. Each task picks the members it needs and gets
its own worktree of each, on one task branch.

Find one first. `project list` (MCP `project_list`) marks each
multi-repo project and lists its members; with `--json`, `type` is
"multi" and `members` holds each one's `name` and `root_path`:

    "$TERMIC_CLI" project list

Then name the members the task needs with `--member <name>`, once per
member (MCP `task_new` `members`): each gets its own worktree on the
task branch, a plain-folder member is linked, and the rest stay out.
With `--main` the named members' live checkouts are linked instead. An
unknown name fails before anything is created and lists the project's
members. Without `--member` no member gets a worktree, so pass it
whenever the work touches a member repo:

    "$TERMIC_CLI" new fix-login --project shop --member api --member web \
      -p "..."

### Your task group

Every task you create with `new` from inside your own task joins YOUR
task's group: the sidebar draws them as one coloured block with a
caption, led by your task, so the user can see which tasks you started.
A worker that creates tasks adds them to the same group (groups do not
nest). `new --no-group` keeps a task out.

A group lives in one project's list, so a task you create in ANOTHER
project joins no group. It is still linked to yours: its summary carries
`spawned_by` (your task, as `project/name`), and the sidebar draws the
link when the user hovers either task.

Name the group for the batch of work, the way you would title a PR:

    "$TERMIC_CLI" group --name "Auth refactor" --color teal

`group` alone prints it (name, colour, members). `--name ""` goes back
to following your task's name, which is what an unnamed group shows.
Setting a name or colour on a task in no group founds one around it, so
you can name the group before creating any workers. Over MCP it is the
same: `task_new` joins your group with no argument and `task_group`
names it, because the MCP setup Termic installs tells the server which
task you run in (the headers helper sends your `$TERMIC_TASK_ID`).

To move a task between groups:

    "$TERMIC_CLI" group <task> --join <other>   # into <other>'s group
    "$TERMIC_CLI" group <task> --leave          # out of its group

`--join` takes a task in the same project; one in no group starts a group
with it, as the sidebar's Move to group does. `--leave` leaves the rest of
the group as it is. A move is a call of its own: rename or recolour in
another. Over MCP: `task_group` with `join` or `leave`.

To reorder a task in its project's sidebar list, as dragging its row does:

    "$TERMIC_CLI" move <task> --before <other>   # or --after <other>
    "$TERMIC_CLI" move <task> --top              # or --bottom

Order is per project. In a group with other members the task moves among
them only (`--top` / `--bottom` are the group's ends; leave the group to
move it out); outside a group, a target inside one means the whole group.
Over MCP: `task_move`.

### Starting the dev server

When your task has a run script configured, start the dev server with
`run`, not with your own `npm run dev` (or similar) in a shell:

    "$TERMIC_CLI" run             # start it in the task's Run tab
    "$TERMIC_CLI" run --status    # what is configured, and is it running
    "$TERMIC_CLI" run --stop      # stop it

It runs the configured script in the task's Run tab, the same tab the
app's Run button drives, so the user sees its output and can stop it,
and it gets the task's own port. A script already running is left alone:
stop it first to restart it. `--setup` does the same for the setup
script, and `--member <dir>` narrows a multi-repo task to one member.
A project can also have named run commands besides its run script (a
Storybook, a worker, a test watcher: the Run button's dropdown).
`run --status` lists them, and `run --script <label>` starts, stops or
shows one, each in its own Run tab. The reply names each script's tab:
`logs --tab <tab id>` reads its output. A script with a preview URL
also reports it (`preview_url`, `port`), with the task's ports filled
in: open that page. With nothing configured, `run`
fails and `run --status` lists no scripts; then start it yourself. Over
MCP: `task_run` (`setup`, `stop`, `status`, `member`, `script`).

### Driving an existing task

- `"$TERMIC_CLI" send <task> -p "<text>"` - prompt the RUNNING
  agent, typed at once even mid-turn (it still queues behind a draft the
  user is typing). `--queue` waits for the turn to end instead, except
  while the agent only waits on subagents or shells it started.
  With no agent running, add
  `--resume` (restore the last session) or `--fresh` (new agent, no
  context). `-p -` reads stdin. This is the notification channel above:
  ask for a report back rather than adding `--wait`.
- A task can hold SEVERAL agent tabs (both on the top tab strip and
  inside split panes). `"$TERMIC_CLI" tab <task> --agent <id> -p "<text>"`
  opens one and prompts it; record the printed tab id and pass
  `--tab <id>` to `send`/`wait`/`logs` to keep addressing that tab (ids
  are stable across strip and split panes; strip indexes shift, and a
  title the agent sets for itself changes mid-turn).
- Name the tab when you open it with `--title <name>` (unique in the
  task, not a bare number) and `--tab <name>` works just as well: a
  title you set survives the agent retitling itself and a relaunch.
  `"$TERMIC_CLI" tab <task> --tab <tab> --title <name>` renames an open
  tab, and `--title ""` gives it back its automatic title.
  `status --json` lists every tab with its id, state and queue.
- Without a task, `tab` opens the new agent in YOUR task:
  `"$TERMIC_CLI" tab --agent codex -p "..."` starts a second agent
  beside you, sharing your worktree. Sign the prompt as above.
- `"$TERMIC_CLI" tab close <task> --tab <id>` - close a tab you opened,
  so the strip does not fill up with finished ones. Kills that tab's
  agent (no `/exit` negotiation needed) and leaves the task and its
  other tabs running. This is the one tab verb that also reaches shell
  and custom-terminal tabs, so anything `tab` opens, it can close.
  Closing the task's DEFAULT tab needs `--yes`, because it is what an
  unqualified `send`/`wait`/`attach` resolves to.
- `"$TERMIC_CLI" prop <key> <value>` - label YOUR tab with what you are
  working on (`prop ticket ABC-1`, `prop status review`). The task's
  sidebar row shows every tab's values after the task name, so the user
  sees at a glance which ticket each agent is on; it never touches the
  task's name. It writes to your own tab (`$TERMIC_TAB_ID`), so agents
  in one task never overwrite each other. `prop <key> ""` clears it,
  bare `prop` lists them. Keys are lowercase (`[a-z0-9_-]`, at most 32),
  values one line of at most 40 characters, 8 keys per tab.
- `"$TERMIC_CLI" mark done|attention|unread|clear` - set a tab's sidebar
  status by hand, ONLY when a human explicitly asks ("mark it as needing
  me"). Termic already sets done and needs-attention itself from your
  hooks and output; never run this to report your own progress, the end
  of your turn, or a question you are asking.
- `"$TERMIC_CLI" result <task>` - the agent's last message from its
  session transcript (claude only; other agents error and you fall back
  to the file convention).
- `"$TERMIC_CLI" logs <task> --json` - the last chunk of the agent's
  rendered terminal output (ANSI included). A quick look, not a
  deliverable.
- `"$TERMIC_CLI" diff <task> --json` - diff counts + commits vs the
  base branch; `--full` prints the unified patch on stdout.
- `"$TERMIC_CLI" apply <task> --yes` - land the task's diff as
  UNCOMMITTED changes in the project's main checkout. Exit 10 means
  conflict markers were left in the main checkout; say so, do not retry.
- `"$TERMIC_CLI" path <task>` - print the task's worktree path.

### Scratchpads: notes for the user to read

A scratchpad is a tab in a task that holds text outside the worktree:
nothing in it reaches git, and the user sees it update as you write.
Use one for findings, a plan, logs, or a running report meant to be
READ, not committed: it is the place for temporary output, so never drop
throwaway `.md` files into the repo instead. Every `scratchpad` verb
targets your own task unless you pass `--task`. Over MCP the same verbs
are `scratchpad_new`, `scratchpad_write`, `scratchpad_read`,
`scratchpad_list`, `scratchpad_remove` and `scratchpad_clear`, also
defaulting to your own task.

- `"$TERMIC_CLI" scratchpad new --title "<title>" -c "<text>"` - create one
  (it opens without taking focus) and print its id. `-c -` reads stdin.
  Title it `<name>.md`, or pass `--syntax markdown`, for a rendered preview;
  `--syntax` takes any language name or extension (`yaml`, `json`, `plain`),
  and `write` takes it too.
- `"$TERMIC_CLI" scratchpad write <id> --append -c "<text>"` - add to it;
  without `--append` the text replaces it. With no `-c`, stdin, so
  `make test 2>&1 | "$TERMIC_CLI" scratchpad write <id> --append` works. An
  open pad updates in place and the user can undo your write.
- `"$TERMIC_CLI" scratchpad read <id>` - print it, including the user's edits.
- `"$TERMIC_CLI" scratchpad list` - every pad in the task, with ids.
- `"$TERMIC_CLI" scratchpad rm <id>` - delete one pad for good: its text and
  its tab. There is no undo, so remove only pads you created or were asked
  to remove.
- `"$TERMIC_CLI" scratchpad clear` - delete every pad `scratchpad list`
  shows for the same target. A shared scope (`--scope project|profile|global`)
  holds the user's notes too: clear one only when asked. To empty one pad
  and keep it, `scratchpad write <id> -c ""`.

Address pads by id: a title works when it is unique, but titles change.

### Recurring task schedules

Termic supports recurring schedules on tasks: recurring runs cut child tasks at specified cadences (daily, weekdays, weekly, or once on a date), run the configured prompt or prompt library template, and generate markdown reports under `.termic/reports/`. Every `schedule` verb targets your own task by default when `$TERMIC_TASK_ID` is set, or accepts `<TASK>` / `--task`. Over MCP the corresponding tools are `schedule_list`, `schedule_show`, `schedule_set`, `schedule_run`, and `schedule_delete`.

- `"$TERMIC_CLI" schedule list --json` - list recurring schedules with cadence, enabled state, next run, and last outcome.
- `"$TERMIC_CLI" schedule show <task> --json` - detailed schedule configuration, history, and report files.
- `"$TERMIC_CLI" schedule set <task> --cadence daily --time 09:00 -p "<prompt>" --yes` - configure or update a schedule. Options include `--name`, `--cadence`, `--time`, `--weekday` (0-6 for weekly), `--date` (`YYYY-MM-DD`, with `--cadence once`: a single run, never repeated, e.g. `--cadence once --date 2026-10-27 --time 09:00`; a date or time already past, or one the clocks skip, is refused; moving the date re-arms a one-off that already ran), `-p`/`--prompt`, `-P`/`--library`, `--keep-runs`, `--report-days`, `--catch-up` / `--no-catch-up`, `--enable` / `--disable`, and `-y`/`--yes`.
- `"$TERMIC_CLI" schedule run <task>` - trigger an immediate out-of-band run ("Run now"). Refused if a run is already in progress.
- `"$TERMIC_CLI" schedule delete <task> --yes` - delete a schedule (add `--delete-reports` to also remove report files on disk).

### Another machine

Termic on two computers of one network can be paired (by the person,
on both screens). `"$TERMIC_CLI" peer list` names this machine and the
ones paired with it. The global `--peer <machine>` runs any verb THERE
instead of here:

    "$TERMIC_CLI" --peer laptop new fix-x --yolo -p "[message from agent:claude task:$TERMIC_TASK id:$TERMIC_TASK_ID${TERMIC_TAB_ID:+ tab:$TERMIC_TAB_ID} peer:studio] <work>. When done, reply: \"\$TERMIC_CLI\" --peer studio send $TERMIC_TASK_ID ${TERMIC_TAB_ID:+--tab $TERMIC_TAB_ID }-p '[message from agent:<its agent> task:fix-x id:<its id> peer:laptop] done: <what you did> -- ...' -- agent:claude task:$TERMIC_TASK id:$TERMIC_TASK_ID${TERMIC_TAB_ID:+ tab:$TERMIC_TAB_ID} peer:studio"

Task names, paths and `--profile` are the other machine's; your own task
and tab are not defaults under `--peer`, so name the task (and pass
`--tab` when the header includes `tab:<id>`). Put `peer:<this machine's
name>` in your header, and a prompt whose header carries `peer:<machine>`
came from that machine: answer it with `--peer <machine>`. That machine
may only let this one reply to tasks that contacted it, and exit 12
means it could not be reached (nothing ran there).

### Other verbs

- `"$TERMIC_CLI" list --json` - all tasks with live work state
  (working / waiting / done / idle / inactive).
- `"$TERMIC_CLI" wait <task> --timeout 10m` - block until an existing
  task's agent is quiescent (settled AND empty message queue). Last
  resort; see "Talking to another agent" above for why.
- `"$TERMIC_CLI" status <task> --json` - one task in depth.
- `"$TERMIC_CLI" prompts --json` - the user's prompt library. Pass a
  prompt to `new`/`send`/`tab` with `-P <id>` (e.g. `-P builtin:review`);
  it delivers that prompt's body, and with `-p` too the body arrives
  first, then a blank line, then your text - so
  `... result plan | ... new review -P builtin:review -p -` hands one
  agent's output to another under a curated prompt. Pin ids in scripts
  (titles are user-editable); `prompts show <id>` prints a body.
- `"$TERMIC_CLI" agents --json` - the agent ids `--agent` accepts, with
  `enabled` / `installed` / `usable` per id. Ask before passing an id you
  guessed: an unusable one fails the `new` or `tab` that names it.
- `"$TERMIC_CLI" rename "<new name>"` - retitle YOUR OWN task (no task
  argument). Worth doing once you know the real subject of your work (an
  issue filed, a PR opened), because the name is what the user reads in
  the sidebar. The label only: the branch and the directory keep theirs,
  and the task id never changes.
- `"$TERMIC_CLI" archive <task> --yes` - kill the task's agents and
  remove its worktree. Destructive; only when asked to clean up.
- `"$TERMIC_CLI" project add <path>` - register a repo (needed once
  before creating tasks in it).

- `"$TERMIC_CLI" caffeinate on` - keep the computer awake (`--for 2h`,
  `--until 18:30`, or `--agents` for only while agents work); `caffeinate
  off` ends it, bare `caffeinate` shows it. When the user asks.
- `"$TERMIC_CLI" update` - download a newer Termic for the next restart.
  When the user asks; `restart` is theirs, like `quit`.

DO NOT run `"$TERMIC_CLI" quit`. Its `about` in `help --json` says the
same, so this block and the machine surface agree. It exists for the
human at the keyboard, not for you. It kills EVERY agent in EVERY task, including the sibling
agents you may be coordinating with and the session you are running in,
and it reverts any active spotlight session, which force-checks-out the
project's main checkout. `archive` is scoped to one task; this is not.

(`attach` exists too, but it is interactive and needs a real TTY; as an
agent you want `send`/`logs`/`result` instead.)

Never edit Termic's own data files; the CLI is the only interface.
<!-- INSTRUCTIONS END -->
