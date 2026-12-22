# UI

The sidebar coffee mug opens [Caffeinate](caffeinate.md), with duration
(including ∞, until turned off), deadline and automatic agent-work modes, and
a Keep display on toggle. Its indicator reflects native power
state, with separate closed-lid status and errors. All original footer icons
retain their order and stay directly accessible; Coffee leads the row, before Theme.
The footer retains the shared bottom-bar height in expanded and compact modes.

Profile-wide **Agent customizations** live in Settings → Agents & Terminals,
above the per-agent controls. The block opens and initializes the current
profile's folder, shows its actual path, explains the file layout, and offers
the default for projects without an explicit override. Project settings keep
the inheritance override. See [customizations.md](customizations.md).

## Conventions

- Colors are `@theme` CSS vars in `index.css`. Accent terracotta `#d97757`, dark surfaces `#0a0a0a`-`#181818`. Never hard-code hex outside `@theme`.
- Ink on a solid **status/accent fill** must come from that fill's own `-fg` token, never `text-white`. On a `--color-accent` fill (count badges, filled CTAs, review-comment buttons, editor search checkmark) use `--color-accent-fg`; on a `--color-ok` fill (the AgentsSection toggle tracks) use `--color-ok-fg`. A switch knob on either fill takes `--color-accent-knob` / `--color-ok-knob`, which default to those inks: in Claude (id `claude-contrast`) the ink is the page colour, so the knob read as a hole, and the theme sets both white. Do not reuse one for the other: a theme may pair a light accent with a dark ok. The accent is not guaranteed dark (cobalt sky 1.9:1, matrix green 2.5:1, rosepine rose 1.7:1 against white), so light-accent themes override the token to a dark ink. `--color-accent-deep` stays dark in every theme, so white text on it is fine, which is why the `:hover` states that drop to accent-deep flip back to white.
- `CliIcon cli={...}` + `CLI_BRAND_COLOR[cli]` for claude/gemini/codex (orange/blue/green).
- Tooltips default `delay: 0`. Override per-call.
- `cn()` from `@/lib/utils` for class composition.
- **Dialog mode switches ride the TITLE line** (`titleAction` on `AppDialog`, spread `dialogTitleAction` onto the control). "Import a worktree", "From a GitHub issue" (named per-forge: GitLab issue, Azure DevOps work item), "Blank task instead" and "New worktree instead" change what KIND of thing the dialog is making, which is chrome, not a field, and as form rows they cost a `gap-4` row each on every open of a dialog most of whose opens have nothing to do with them. The title line is mostly empty, so they are free there. Two rules for anything you put in that slot: it is inside the window drag region, so it must carry the `data-tauri-drag-region="false"` + `WebkitAppRegion: "no-drag"` opt-out that `dialogTitleAction` provides (without it the control is not clickable at all), and the labels stay SHORT because worktree mode can show two switches at once. The row wraps rather than truncating, so the pathological case degrades to the row it used to cost instead of clipping.
- **Focus indicator: one rule, `src/index.css`, `@layer base`.** A single `:where(a[href], button, summary, input, select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])):focus-visible` gives every control a 2px `--color-accent-soft` outline at `outline-offset: -2px`. The negative offset draws it INSIDE the border box, so a control sitting flush against a container edge cannot have it clipped (the sandbox picker's first card, which its dialog autofocuses, was the case that forced this). `:where()` makes it zero-specificity, so any component overrides it just by saying so. Do NOT add a per-component `focus-visible:ring-*`: `src/lib/focusRing.test.ts` fails if one appears. Text fields opt out with `outline-none` and signal focus with a border instead, as do Radix menu items (`data-highlighted`) and dialog containers (Radix focuses the content on open).
- **A resize divider is a 9px grab strip, not the line it paints** (`components/ui/ResizeHandle.tsx`). The element IS the strip: 3px on the panel's side, the border pixel, 5px on the neighbour's, with `anchor` saying which edge of the parent it straddles. The painted 1px line is a child, so what lights up under the cursor and what takes the press are the same region. Do NOT go back to a thin element with a wider hit-area child hanging out of it: hit testing respects an ancestor's clip, and the sidebar's `overflow-hidden` reduced that arrangement to one grabbable pixel (measured, `tabs-layout.e2e.ts` "gives both dividers a grab strip"). For the same reason the sidebar's handle is a SIBLING of its `<aside>`, not a child. The suite's `mouseDrag` dispatches straight at the handle element and so cannot see any of this; the grab strip is measured with `elementFromPoint`.
- All `<input>` and `<textarea>` get `spellCheck={false}` + `autoCorrect="off"` + `autoCapitalize="off"` + `autoComplete="off"`. Developer tool — paths and commands are never English words.

## Settings layout

Left rail + one content pane (`components/settings/Settings.tsx`). Three bands, hairline-separated, then the per-project list:

1. **Opened by choice** (General, Appearance, Agents & Terminals, then MCP & CLI, Mobile, Pair computers, Servers: how agents here drive Termic, what drives it over the network, and where a project's tasks run when not here)
2. **Set once** (Tasks, Notifications, Prompts, Shortcuts, Profiles, Sync)
3. **The perimeter**, what the app is allowed to do (Sandbox, Secrets, Docker Sandbox)
4. `PROJECTS`, the only band with a label, because it is a dynamic list needing an empty state

The bands are what the app looks like and runs, then how it behaves while you work, then what it is allowed to do. Sandbox sits low because of the last one, not because it matters least. General leads by convention rather than by that rule: it is app-level and set-once, but every settings UI opens on General and fighting that expectation costs more than the inconsistency does.

Appearance carries its own sub-tabs (Terminal, Editor, Interface & Sidebar) on the strip Settings → Projects uses. Terminal leads.

Shift+Enter in task terminals sends LF (Ctrl+J, OpenCode's `input.newline`
binding) for OpenCode and agents extending it; other agents retain
backslash + CR. This is automatic, with no user preference. Enter is
unchanged. The scratch shell and settings preview keep their ordinary
xterm keyboard behavior.

A per-project page carries four of those sub-tabs: Scripts & run (Members & scripts on a multi-repo project), Sandbox, Code navigation and More. Code navigation is named by `codeIntelName()`, so it reads Code intelligence once type checking is on, exactly like the panel it opens. It earned a tab rather than sitting under Scripts & run, where it started: it shares nothing with the setup/run/archive scripts that tab exists for, it is the size of a page on its own (arming, languages, the server picker, per-language settings), and it is machine-local `projects.json` while that tab's storage strip is switching between personal and the committed `.termic.yaml`. Its live preview is a real `AuxTerminal`, so it is click-armed: a settings visit must never fork a shell on its own, and the pty dies when the tab unmounts.

Each page owns one domain, and a setting belongs to the page whose domain it changes, not the page that happened to be open when it was written. General is app-level only (repos directory, personal file-tree excludes, remote images in the markdown preview); it is deliberately short. A new setting that needs a fifth thing on General is a sign the domain wants its own rail item.

Sections share `Controls.tsx`: `Toggle`, `ListField`, `Block` (hairline + spacing), `SectionTitle`, and `useBackendSettings()`. Use the hook rather than calling `settingsLoad`/`settingsSave` directly: it caches the whole `Settings` object and merges patches into it, so one page saving one field cannot wipe another page's. Prefs (`store/prefs`) persist on change; backend `Settings` fields either persist on change through `patch()` or use an explicit Save button when the field is a multi-line list.

Deep links (`openSettings(tab, repoId, highlight)`) hard-code a tab name, so moving a setting between pages means updating its callers. Live ones: the markdown-preview banner (`general` + `load-remote-images`), the command palette's settings list, and the shortcuts help dialog.

### The Linux desktop-entry row is absent, not disabled

Settings, General grows a "Desktop entry" block ONLY when `$APPIMAGE` is set
and points at a file that still exists. On macOS, on Windows, on a `.deb` and
in a dev build the block does not render at all.

Absent rather than greyed out because the thing it offers cannot be
half-done: it writes into the user's own `~/.local/share`, and a row offering
that on a build where `Exec=` would point at nothing is how somebody ends up
with a broken launcher entry. `settings.e2e.ts` pins the absence, and checks
the backend agrees rather than the row merely failing to render.

The button is "Create"/"Remove", never a toggle, because the state is read
from the filesystem every time the page opens. A toggle implies we own the
value; we do not, since the user can delete the file and Gear Lever or
AppImageLauncher can write one.

Two places ask, and they do not overlap. The welcome screen carries it as a
checkbox, for a user who is new. The standalone
prompt (`src/lib/desktopEntryPrompt.ts`) covers everyone who is not, and
stands down while `settings.welcomed` is false, because both are modal and
the wizard blocks Escape: without that, a brand new Linux user met a second
dialog stacked on one they could not dismiss.

Either way the question is asked ONCE ever, and the fact that it was asked is
recorded BEFORE the answer: quitting mid-dialog, or a failed write, must not
turn it into something that greets you at every launch. Settings owns it
after that.

The wizard's checkbox is TICKED by default; the standalone prompt still needs
a real click. The difference is deliberate: the prompt interrupts someone
mid-use, while the wizard is a setup flow they opened on purpose, with the
box, its label and what it does all on screen before Finish. Unticked, almost
nobody noticed it. It is never hidden or implied, and Settings → General
reverses it.

### Settings text runs the full width of the pane

**Never put `max-w-prose`, `max-w-md` or any other width cap on body text in a
settings page.** The content pane already sets the measure; a second cap inside
it wraps a paragraph at roughly half the pane's width and leaves an obvious
empty column to its right. Grep says it plainly: no settings section uses a
width utility on text, and every one that ever did was a regression.

It keeps happening because `max-w-prose` is genuinely good advice for a
full-bleed page and is the reflex when writing a description paragraph. It is
wrong HERE, because the pane is not full-bleed: it has already been narrowed
once. The two constraints multiply.

The same goes for `mx-auto max-w-*` on an empty state. Center the BOX, not the
sentence inside it.

If a paragraph genuinely reads too wide, the answer is the pane's own measure
in `Settings.tsx`, once, for every page: not a cap on one paragraph, which
makes that page disagree with the twelve beside it.

### Experimental features

A feature is Experimental when it is off by default **because we are not yet confident in it**, with a stated way out. Off for safety (remote images), off for taste (copy on select), and off as policy (sandbox permission bypass) are none of them experimental: those defaults are permanent, and labelling them experimental makes the label meaningless.

It shows as a badge, on the rail item and next to the page title, not as a separate Labs page. The badge is dropped when the feature graduates: it survived a release with no bug reports against it and has e2e coverage. Graduating drops the badge and gets a changelog line; it does not move the page, because a settings page that moves twice is worse than one labelled honestly. A dedicated Experimental page only earns its place when several features qualify at once, which today they do not (the residents are Sync, Secrets and the Docker sandbox). Graduated so far: the CLI in 0.26.0, dropping the badge and flipping `cli_enabled` to default ON in the same change, since a badge that says "still settling" alongside a setting we ship enabled reads as a contradiction; and Profiles, whose badge came off the rail item and the page title together while the feature stays dormant until a profile is created.

## Settings > Sync (config sync, phase 1)

`components/settings/SyncSection.tsx`, loaded with `React.lazy` from `Settings.tsx` so the prefs registry and `lib/configSync.ts` stay off the app-start path. Experimental badge: nothing happens until a repo is connected, and Disconnect is the way out. The design is [ideas/config-sync.md](ideas/config-sync.md); the commands are in [ipc.md](ipc.md) "Config sync". Only the first profile to connect on a machine chooses a folder; after that every sync creates a profile for each repo folder nobody here follows and uploads each unlinked profile, so the picker appears for exactly two cases and says which (`data-why` on its first line): a profile that shares its name with a repo folder (never matched on a guess, the folder is preselected), or one that was disconnected. "Profiles not on this machine" lists repo profiles deleted here, each with Create here.

The page has three states, top to bottom:

1. **No repo on this machine**: a URL field and Connect. An EMPTY repo binds this profile to a new folder and pushes at once, since there is nothing to apply here. A URL that is not `https://`, `http://`, `ssh://`, `git://`, `file://` or `user@host:path` is refused before anything is cloned (Rust decides, see [ipc.md](ipc.md) "Config sync"), and `sync-action-error` names the forms it takes, in either language.
2. **A repo, this profile not bound**: one radio per folder already in the repo that no other profile on this machine follows (by profile name, its `profiles/<sync-id>` beside it; `sync_bind` refuses a taken one too, or two profiles would overwrite each other's folder) plus "Start a new one for this profile". Preview runs `sync_preview`, a dry run that writes nothing, and lists every change the first connect would make here. Lines that change a YOLO or sandbox default (`SAFETY_PROJECT` / `SAFETY_PREFS` in `config_sync.rs`) sort first and are highlighted in `--color-warn`. Nothing applies until "Apply and connect"; Cancel applies nothing.
3. **Bound**: repo and folder (one grid, so both values share a left edge in either language), Sync now, the last sync time, the last error, and the last run's report. The report names only what the sections below it do not: projects waiting for a folder are one count ("2 projects wait for a folder"), since that section lists them and nothing was applied, and a YOLO or sandbox change is counted as applied but carries no line of its own, since the notices panel and the toast already show it. A safety line always names the change ("Start new tasks in YOLO changed from Default to On"): "YOLO, Default to On" read as if the setting were called that.

Below that, only when there is something to answer: **Sync changed these settings** (what a pull applied that must not pass silently, persisted in `sync-state.json` until Got it, and announced once per set as a sticky toast with Review: a YOLO or sandbox default, or a custom agent deleted on another machine. That removal is applied and announced, not asked, because it deletes no files, unlike `project_remove`, which archives tasks and deletes worktrees; the line says tasks here that use the agent can no longer start it), **Changed on both machines** (one row per conflicting file, "Keep this machine's" / "Take the other one"; once every file has a choice the sync carries on. A conflict is per FILE: git merges by line and keys are sorted, so two machines changing adjacent fields of one project, `default_sandbox` and `default_sandbox_mode` say, conflict although the fields differ. Field-level resolution from the three versions is future work), **Waiting for a folder** (Locate opens a folder picker, Skip moves the row to **Skipped on this machine** with Show again), and **Removed on another machine** (Remove here asks with the same counts as Settings > project > Remove, because `project_remove` archives tasks and deletes worktrees; Keep republishes the project). **Stays on this machine** is always shown: agent env and Docker env never sync, nor do paths, port ranges, logins and tokens.

The launch pull runs from `App.tsx` after `loadAll`, through a dynamic import of `lib/configSync.ts`: one `sync_status` read when sync is not set up, nothing else. A run's prefs come back as keys to write; only keys whose stored value differs are written, then `reloadPrefsFromStorage`, the prompt library and the folder colors each publish only what moved (`selectorFanout.test.ts` pins the no-op case). Other windows hear `termic://sync-changed` (reload projects and themes) and `termic://sync-prefs-written` (reload prefs).

Test ids: `sync-url`, `sync-connect`, `sync-folder-option-<id|new>`, `sync-preview`, `sync-preview-panel`, `sync-preview-list`, `sync-apply`, `sync-preview-cancel`, `sync-now`, `sync-last`, `sync-error`, `sync-result`, `sync-change-safety`, `sync-notices`, `sync-notices-dismiss`, `sync-conflict-<i>`, `sync-waiting-<id>`, `sync-locate-<id>`, `sync-skip-<id>`, `sync-skipped-<id>`, `sync-unskip-<id>`, `sync-removal-<id>`, `sync-remove-<id>`, `sync-keep-<id>`, `sync-never`, `sync-disconnect`, `sync-action-error`. Spec: `e2e/specs/sync.e2e.ts`.

## The new-task launcher's CLI order

The project `+` menu (`sidebar/ProjectActionsMenuItems.tsx`) and the New Task
dialog's Default CLI pills list the same thing: every offered agent, then
Terminal. Both hoist **this project's** default CLI to the front
(`defaultCliFirst` in `lib/agents.ts`, unit-tested), and the menu marks that
row `default`.

Two orders are in play and they answer different questions. Settings → Agents
& Terminals is a global preference ("which agents do I care about, in what
order"), and dragging its pills reorders that list for the whole app. Which
agent a given repo starts with is a per-project answer stored as
`Project.default_cli`, and in a launcher that one wins: the first row is the
one people click without reading, so it has to be the pick they configured,
wherever that agent happens to sit in the registry. Terminal takes part like
any other row (a repo defaulting to a plain shell gets it hoisted too), rather
than being pinned to the tail.

Rows carry `data-launcher-cli="<id>"` so tests can assert the order by id
instead of by display name.

**Recent on top, the rest under More.** The menu's top level holds only the
entries used in the last 7 days (agents, Terminal, Custom command, Review a
pull request) plus the project default; everything else folds into a "More"
submenu ("Used less often"), which also always holds Start a race and
Resume. `lib/launcherUsage.ts` (unit-tested) decides: an entry's last use is
the newest of a task created with that cli (archived included, so launches
from the dialog, CLI and MCP count) and a per-profile stamp written when the
menu itself is picked. The task scan is cached per tasks array, and the menu
is unmounted while closed, so it runs on open and only when tasks changed.
With no history at all nothing folds but Race (a new user sees the whole
list), and a More of one entry is not made.

Each entry has a placement (`launcherVisibility` pref, synced): Auto (the
5-day rule above), Always shown (never folds), Pinned (never folds, and
listed first), In More (always folded). Settings > Agents sets it per
agent with one dropdown that also carries Off, replacing the old Enable
switch (`disabled`); terminal entries are not in the menu and keep the
switch. Only departures from the default are stored. Defaults: Claude,
Codex and Antigravity (`STANDARD_AGENTS`) Always shown, Race In More,
everything else Auto (`launcherVisibilityOf`). An agent Always shown or
Pinned is listed even when not installed: dimmed, "not installed", and it
opens Settings > Agents instead of launching. Other agents show only once
detected. The project default stays on top unless set to In More. More
carries the Layers icon (the ⋯ dots were rejected as a stray glyph).

**The New task button under a project.** The dashed button the empty project
shows sits BELOW the task rows, where a new task lands. The
`newTaskButton` pref (Settings > Appearance, sidebar) decides when a project
that has tasks shows it too: Empty projects (never, the default: the
header's `+` is how a task starts), Auto (while there are two or fewer
projects), or Always (`newTaskButtonShown` in
`store/prefs.ts`). Under tasks it draws as a lone centered `+` on a borderless row the height of a task row (`--task-row-h`)
(`data-variant="quiet"`, labelled by its tooltip), so it does not read as
one more task; the row highlights on hover and while its menu is open. The
dashed "New task" box at full row height is only for the empty project.
While either one shows, the project header's `+` is hover-only (same menu,
one row apart; still a hover away on a long list). The e2e profile pins the pref to Empty projects so specs keep
the header `+` on projects with tasks. Consecutive projects are set apart by a
2px gap and the project header's light band (the `+` row above, a full
task row tall, already leaves the air) (`--color-bg-2` at 50%). Tried and
rejected: whitespace alone (no separation), a full-strength rule (harsh).

## Menu text size is one token

Dropdowns (`ui/Dropdown.tsx`) and right-click menus (`ui/ContextMenu.tsx`)
take their row and label styles from `ui/menuStyle.ts` (13px rows, 11px
caps labels). They hard-coded 14px and 13px before, so the View options
dropdown and a project's right-click menu, opened one after the other,
read as two different apps. A menu that wants smaller text for a hint
line sets it on that line, never on the row.

## The View options menu

The sliders icon on the PROJECTS bar. Three sections, one control style
each: Expand all / Collapse all (actions, which close the menu); SHOW (on/off
switches for the Status section and Inactive projects at bottom, then the Git
icon and PR badge submenus); and "Open agent list on" (pick one: Chevron,
Click on name, Always open, marked by a check, never a fill). Every row is
one line and its explanation is a tooltip: the hint sentences under each row
made the menu twice the height of its content. A setting row
`preventDefault`s its select, so the menu stays open and several can be
flipped in one visit; e2e closes it with Escape after.

## The project row's task filter

The project header carries a filter icon between `+` and ⋮
(`sidebar/ProjectTaskFilter.tsx`, GH #324). It opens a bar
on its OWN line under the header, full width: a text input and a bell.
Inline in the header, the input left a long project name almost no room.
The bell keeps only tasks with a notification and shows how many there
are. Both AND, per project, in
`useUI.taskFilters`, never persisted. The matching is a pure function of
store state (`lib/taskFilter.ts`, unit-tested) evaluated at render, so a
CLI rename or a notification arriving moves a row with no extra wiring.

- **Text matches the task name and each terminal tab's STABLE title**
  (the user's rename, else the default), never `liveTitle`. Agents
  rewrite their OSC title every second, and matching on it made rows
  flap in and out of the list. A task whose tabs are not loaded falls
  back to `persisted_tabs`, titled the way a restore would title them.
- **"Notification" is the tray's classification**, via the shared
  `aggregateTabsState` (`lib/cliAgentState.ts`): waiting or done, with
  working outranking both. The per-project counts therefore add up to
  the tray numeral; a second definition would make the two disagree.
- **The active task is always listed.** Opening a task clears its
  notification, so under the bell the row just clicked would vanish
  from under the cursor. It drops out once another task is selected.
  "No matching tasks" appears only when the list is empty: printed
  under the kept active row, it read as a contradiction.
- **Turning a filter on expands the project once**, through the normal
  collapse state: a filter whose results sit behind a chevron reads as
  "nothing matched". Once, not for as long as it is on: forcing it open
  at render made the chevron dead while a filter was up.
- **The header holds one filter icon, and it follows the header `+`**: drawn
  at rest in the same faint ink, and hover-only exactly while the `+` under
  the tasks shows (that `+` is what spaces the projects apart, so the header
  stays quiet then). Lit while any filter (text or bell) is on, which also
  keeps it drawn. It opens the
  bar it belongs to: the input, then the bell
  with its count. An active filter keeps its bar open; an empty, abandoned
  bar folds away. A filter whose results sit behind a chevron reads as
  "nothing matched", and the stored collapse is left untouched so
  clearing the filter folds it back.
- Escape in the input and its clear button both empty it. The feature
  is absent in compact mode.

## One glyph per meaning

The sidebar grew one feature at a time and each brought its own mark, until
it said some things twice and swapped what a slot meant on hover. The rules
it keeps now (the "Lens" concept of the sidebar rethink):

- **The agent's own title glyph never repeats the icon beside it.**
  `formatTerminalTitle` always strips claude's `✳` (the brand icon says
  "claude"), and strips its spinner frame whenever Termic draws its own
  working badge (the `workingIndicator` pref), whatever the tab's state.
  A frame is one leading symbol that is not a letter, a number or ASCII
  punctuation, followed by a space, because claude has shipped Braille,
  circle (`◐◑◒◓`) and star (`✢✶✻✽`) frames. Matching only Braille left
  `◑` beside the spinner badge; matching any symbol without the space ate
  a title's own `「`, `¿` or `“`. A title that is only glyphs keeps them. It
  takes the RESOLVED icon id, so a cloned agent (`claude-dpf`) is treated
  as the claude it draws as. With the pref off the spinner stays: it is then
  the only working signal.
- **A task row's trailing marks, in order:** the PR (its number, `#367`),
  then ONE fixed slot, always rightmost so it lines up down the tree: work
  state at rest (the badge while collapsed), the task menu on hover. Both
  are fixed, so PR numbers share one right edge down the tree. For one
  release the menu had a slot of its own too, reserved and empty at rest,
  and every row ended 22px short of the sidebar's edge for a button that
  only exists under the pointer. Do not give a hover-only control a
  reserved column. The state layer sits OVER the trigger and is
  `pointer-events-none`: without that it takes every click meant for the
  three dots while invisible, which shipped once.
- **The mode mark is inline after the name**, with the location glyph: the
  sandbox, docker, or a dangerous YOLO, absent when there is none. It used
  to be a trailing slot, and an optional trailing slot cannot line up.
  Right of the PR it pushed that row's number 22px out of line with its
  neighbours; left of the PR its own x followed the number's width, and
  moved again on a row with no PR. Do not put an optional mark in the
  trailing columns. Marks beside the name are ragged by nature, so there
  is nothing there to align.
- **Location glyphs are a choice.** The tree draws a link for the main
  checkout and a branch for a worktree by default, and the glyph's tooltip
  names the branch; the `taskLocationIcon` pref (Settings > Appearance >
  Sidebar, and a submenu in the Projects list options) narrows that to main
  checkout only, worktree only, or none, since whichever one you mostly use
  is noise. Other surfaces (board cards, the dashboard, History, the
  breadcrumb) always show both.
- **The branch name is a separate choice.** The `taskBranchName` pref
  (same two places, its own row, never folded into the glyph setting)
  prints the row's branch after the name, right-aligned inside the name
  column (so PR numbers keep their edge), or on a second line, which is the
  one row that is taller than `--task-row-h`. Off by default: a worktree's
  branch is usually `<prefix>/<task name>`, and printing it doubled the row
  width (GH #73 shipped it always-on and it was walked back the same day).
  A branch-labelled row (GH #260) never repeats it. Main-checkout branches
  refresh when a branch is switched in Termic, at startup and on window
  focus; `loadAll` keeps the live value over the disk copy, which is only
  rewritten when the task opens. The sidebar does not poll Git.
- **The PR mark is a choice too.** A task row with a PR draws its number
  (`#367`) by default, in the state's colour; the `taskPrBadge` pref
  (Settings > Appearance > Sidebar, and a submenu in the Projects list
  options) switches that to the glyph alone, glyph and number, or nothing.
  Every one of them keeps the state colour and the link.
- **An approved PR is ticked.** An OPEN PR whose review verdict is
  "approved" draws a small `--color-ok` check LEFT of its number (so the
  numbers keep one right edge down the tree), whatever the mark's own
  colour, so approved with a failing build is amber and
  ticked. Merged and closed PRs do not: the verdict no longer says
  anything. The verdict is `PrStatus.review`, which all three forges
  already report; GitHub's falls back to the reviews themselves when
  `reviewDecision` is empty.
- **A PR closed without merging is a muted red, struck through.**
  `--color-pr-closed` (err pulled most of the way to faint) and a
  line through the number, on the sidebar mark and the board chip. Never
  `--color-err` itself, which means "broken right now" and is kept off
  this mark entirely (`lib/prBadgeAppearance.ts`). It was plain faint
  for a while, and under the default number-only mark that made a closed
  PR, a draft and a PR nobody had looked up yet the same grey number,
  told apart only by the tooltip. The strike is there so closed does not
  rest on colour alone. It is a drawn line (`.tc-pr-struck`), not
  `line-through`: a font places its strikeout for lowercase, which over
  digits lands below the middle, and `text-decoration` cannot move it.
- **The mark remembers its last status across launches.** The live lookup
  dies with the app and the background pass rebuilds it one subprocess at
  a time, so `usePr.snapshots` (localStorage `prSnapshots`) keeps each
  task's last state, checks and review, and `TaskPrBadge` wears it until
  this session's first poll lands. It feeds the mark ONLY. Board columns,
  status buckets and the merged-PR lifecycle keep reading the live
  `byTask`, because a remembered "open" there would turn a merge that
  happened while the app was closed into a transition seen live. Under "number", a PR whose number is not
  known yet keeps its glyph, since dropping both would drop the link. The
  status section and the dashboard never drew the number.
- **Project names stay all caps**, like folder names. A project groups its
  tasks the way a folder groups projects, and the caps are what set a
  project's header apart from the task rows under it.
- **Headers are FILLS, not borders.** The filter field is the only outlined
  control in the sidebar's head; the status chips are borderless (glyph and
  count, a fill on hover or while on). The PROJECTS header is a filled bar
  (`--color-bg-2`) holding its label at 12px in the icon buttons' colour, so
  label and buttons read as one row; each project header is a lighter band
  (`--color-bg-2` at 50%). Borders on top of fills were what read as clutter.
- **The project header always shows its menu (vertical ⋮), the filter on
  hover.** ⋮ opens the
  project's own right-click menu at the button, which is where Settings
  lives now; the filter (#324) keeps its own icon, pinned while it filters.
- **One nesting style:** a 1px guide line. A project folder's is neutral (or
  its accent, tinted); a task group's is its colour. Different colour, same
  weight, same meaning: these belong together.
- **The nav is one strip of icons,** each with its name as a tooltip and as
  screen-reader text. Four full-width rows took the top of the sidebar
  before anything about your work showed.

## The sidebar's filter bar

The top of the sidebar, under the nav and above STATUS and PROJECTS,
carries the Kanban board's filter bar: the same component
(`BoardFilterBar` with `variant="sidebar"`), the same query language
(`lib/boardFilter.ts`), and the same funnel menu, built by the same code
(`hooks/useTaskQuery.tsx`, which the board calls too). Two bars that look
alike but were built twice drift apart, so there is one of each piece.

- **It scopes both sections.** STATUS (when it is on) and PROJECTS are two
  groupings of the same tasks, so a query hides a task from both or from
  neither. It sits above both, outside their scroller, for the same reason:
  a control under PROJECTS that also filtered STATUS above it read
  backwards, and it scrolled away with the tree. The status chips under it,
  drawn while STATUS is off, write into the same query (see "The sidebar's
  status chips").
- **The sidebar's own query** (`useUI.sidebarQuery`), not the board's.
  The two answer different questions (where am I working, what stage is
  everything at), and the board is often open next to the sidebar.
  Session-only, like the board's.
- **Structure does change here**, unlike the board. A project with no
  matching task hides (one line at the bottom counts them); a narrow
  column full of empty headers is noise. A project named by `project:`
  stays, so an empty one can be found to start a task in. The inactive
  fold is not drawn while filtering. STATUS buckets hide when emptied,
  as they already do.
- **The open task stays listed** in the tree, the #324 rule. STATUS does
  not keep it: the section is a copy and the tree already shows it.
- **Matching projects, folders and task groups render open while
  filtering,** without writing the stored fold. Every fold in the tree goes
  through one call, `setTreeFold` in `src/lib/treeFold.ts`: while the query filters it
  writes a throwaway map in the ui store (`sidebarQueryFolds`), which is
  what the tree draws then, and otherwise the stored fold. Any edit to the
  query drops the throwaway folds, and clearing it puts every stored fold
  back. Chevrons, Expand/Collapse all, the `+` menu, the palette's rename
  and the drops that open their target all go through it. Task rows have no
  throwaway fold, so Expand/Collapse all leaves them alone while filtering.
  A write that went around it either
  rewrote the layout from inside a filter or folded something the tree was
  not drawing.
- **Differences from the board's bar:** the count sits on its own line
  under the input, the menu opens to the right over the main area (it is a
  portal, so it keeps the board's width), there is no Archived chip (the
  sidebar lists no archived tasks), and neither `/` nor ⌘F focuses it.
  Focus is almost always in a terminal, where ⌘F is find, and while the
  board is up both bars are mounted and `/` is the board's.
- **The command palette is its way in:** "Filter sidebar tasks" leaves
  the icon rail if needed and focuses the bar (a pending flag in the ui
  store the bar consumes, so a remount never steals focus), and "Clear
  sidebar filter" shows only while a query is set.
- **It sits nearer what it filters:** more space above the bar (from the
  nav) than below it (to the chips, STATUS or PROJECTS header).
- **It takes over from the per-project filters (#324).** While a query is
  set, every project filter is kept but not applied: its bar is hidden
  (no extra lines while you search) and its header icon stays pinned with
  a slash through it, inert, with "Paused while the sidebar filter is on"
  as its tooltip. Bar and icon come back as they were when the query
  clears. An open bar with nothing in it just closes. Two scopes
  ANDed made a project filter silently hide what the global query was
  looking for.
- **Absent on the icon rail;** a query typed in the full sidebar filters
  nothing there.
- **Cost with no query is nil:** every subscription `useTaskQuery` adds
  goes through `taskQueryNeeds` and selects a constant until the query or
  the open menu reads it, columns are only computed for `status:` or the
  menu, and free text reuses the tab facts the body already holds.
  `selectorFanout.test.ts` pins the gate. A menu left open when ⌘B folds
  the bar away counts as closed.

## Run state in the sidebar

A run tab's controls live in its tab pill (restart + a red Stop while the PTY
is up, a Play once it exits, `TabBar.tsx`). The sidebar's child row for that
tab carries the Stop half as well: a live run is otherwise invisible from any
other task, and the only way to end it is to go back into the task that owns
it.

Both read the same thing, `tab.ptyId`, which TerminalPane clears on process
exit: red Stop while the run is up, quiet Play once it is not.

A COLLAPSED task header carries those same controls itself, inline right after
the name and the terminal count. Collapsing hides the child row that would
otherwise offer them, which is exactly when a run is hardest to notice and to
stop, so `RunTabControl` renders in whichever of the two places is on screen
(never both, so its testids stay unique). Three constraints shape it:

- **Inline, not in the trailing slot.** That column is the status badge and the
  kebab; a third icon there reads as one of them.
- **One button per run tab, capped at `COLLAPSED_RUN_BUTTON_CAP` (3).** A task
  can hold several runs at once (a multi-repo task runs one per member, custom
  run commands add their own, and a setup tab is a third kind), so a single
  button cannot stand for "the" run. Past the cap the header shows none and the
  task expands to reach them, which is what the tab strip makes it do anyway.
- **An instant `Tip`, not a native `title`.** On a collapsed row the button is
  the only thing naming the process it kills, and a tooltip that arrives a
  second later is no use to a cursor already on its way to the click. It holds
  the tab's name alone: a verb in front reads "Run Run" on the tab that is
  actually called Run, and the icon already says stop from start.

Play has a wrinkle Stop does not. The restart travels as a
`termic-run-tab-restart` window event, and the only listener is the tab's
`RunPane`, which exists solely under a mounted `TaskView` — so the row brings
the task up and fronts the run tab first. Whether it then fires the event
depends on what mounting already did: an already-mounted task needs it (its
pane is sitting on a finished run, and only the remount respawns), a task that
was NOT mounted spawns the run as `RunPane` mounts and firing as well would
kill that spawn to redo it, and the exception is a tab restored `idle`, whose
pane shows a play placeholder and waits for exactly this event. The dispatch is
deferred by a `setTimeout`, not a `requestAnimationFrame`: a just-mounted
listener has to be attached first, and rAF is frozen on an occluded window (see
[gotchas.md](gotchas.md)).

## The sidebar's tab rows

Each expanded task lists its main-pane terminal tabs as child rows. Click
activates, double-click renames, and right-click opens a menu with these
entries:

- **New above** is New below with `addTab(..., { beforeTabId })`, so the
  pick lands in the clicked tab's own slot. The pinned-block rule below
  holds the same way: an unpinned tab above a pinned one lands after the
  block.
- **New below** is the "+" menu (`NewTabMenuItems`) minus the scratchpads,
  which get no row, so "below" would mean nothing for them. The pick goes
  through `addTab(..., { afterTabId })` (`resumeClosedTab` takes the same
  option), which inserts right after the clicked tab instead of appending.
  An unpinned tab never lands inside the pinned block at the head of the
  strip: below a pinned tab means the first slot after the block, which
  ends after the LAST pinned main-strip tab (a split-pane tab keeps its
  array slot and can sit between two pinned ones). The sidebar, the tab strip and `persisted_tabs` all read that one list, so
  the slot holds in all three and across a relaunch.
- **Mark as unread** sets `TerminalTab.markedUnread` (`markTabUnread`).
  The task row's menu has it too (GH #473, `markTaskUnread`), which marks
  the task's active terminal tab, else its first one; so does the
  `mark-task-unread` shortcut, which ships unbound. `termic mark` / MCP
  `task_mark` set the same mark, or done / attention, by hand.
  The row draws an orange dot (`TaskWorkBadge reason="marked"`,
  `--color-marked`), and so does the folded task row and every rollup
  that reads `taskWorkBadge`: it ranks under attention and done and over
  working, and no pref hides it, since the user set it by hand. It is
  deliberately not `unread`, which is agent news and feeds the OS
  notification. The tab coming on screen clears it: `setActiveTabId` on
  a tab that was not already showing, or `setActiveTask` on a task that
  was not active, for its active tab. Picking the tab already on screen
  again is not a visit (every sidebar row click re-activates its task
  first), so marking the open tab lasts until you leave it and come back.
  Opening the task on another tab leaves it, which is why a tab row click
  picks its tab BEFORE activating the task (`setActiveTask` reads the
  task's current active tab as seen). A close or a move that hands the
  main pane to a marked tab clears it (`clearShownMark`), and a tab moved
  into a split pane loses it, since a pane tab has no sidebar row to clear
  it from. It is persisted (`marked_unread`), so it survives a relaunch,
  and only agent tabs persist at all. The one exception is the open tab of
  the task on screen: the relaunch shows it again, which reads it.
- **Rename** starts the same inline edit as a double-click.
- **Lock title / Unlock title** toggles `customTitle`. Any rename locks
  the title, and a locked tab drops the agent's OSC 0/2 title in
  `setTabLiveTitle`, so a session renamed inside the agent (claude's
  `/rename`) never reached the tab and the only way out was to submit an
  empty rename. Unlock is `clearTabCustomTitle`, the same path; Lock is
  `renameTab` with the name shown right now, spinner glyphs stripped.
  After an unlock the tab shows the last OSC title from before the lock,
  or the automatic title after a relaunch, until the agent next writes
  one: titles that arrive while locked are dropped, not kept.
- **Close** is `requestCloseTab`, so a running agent still asks first.

It is a Radix `DropdownMenu` opened on `contextmenu`, the task row's
pattern, not a `ContextMenu`: that is what lets it reuse the dropdown
items of `NewTabMenuItems`. The menu mounts only while open, and its
content stops click propagation, because React bubbles portal events up
the component tree and a pick would otherwise reach the row's onClick and
re-activate the anchor over the new tab. The row carries
`data-sidebar-tab-id`, not `data-tab-id`, which the tab strip's pills
already use: the sidebar comes first in the DOM, so a bare
`[data-tab-id=...]` query would grab the row.

Dragging a row reorders the task's tabs. A primary-button press arms it
and the drag starts past 4px of travel (the task drag's threshold), so a
shorter press is still a click; the click that trails a drop is swallowed
(a flag cleared on a 0ms timer, as the task drag does). A press on the
close button, a run control, the rename input or anything else
interactive never arms it, nor does a row being renamed or a task with a
single row. The row follows the cursor with the lifted look of a dragged
task header and no ghost, and the order is live: siblings move as the
cursor crosses their midpoints, through `reorderTab`, so the tab strip
moves in step and `syncDurableTabs` writes the agents' new order. There
is one order, not a sidebar order beside a strip order.

Clamps, all silent:

- Only this task's rows are hit-tested (inside its
  `[data-sidebar-task-row]`). Past them, over another task or project,
  the row parks at the top or bottom of its own list. A tab never
  changes task this way.
- Pinned rows stay a block at the head, as in the tab strip: a pinned
  row moves only among pinned rows, an unpinned one stops below them.
- The rows are a filtered view of the task's tabs, which also hold
  edit/diff/scratch tabs and split-pane terminals. Those keep their slot
  in the strip: the drop anchors on the row it lands before
  (`sidebarTabMoveIndex` in `src/lib/tabActions.ts`), and clamps again
  in the full strip so an unpinned edit tab between the groups never
  ends up above a pinned row.

The drag works on store state alone, so it reorders an inactive or
unmounted task's tabs without activating it. The hook
(`useSidebarTabDrag`) runs once per task row with no store subscription,
and writes the follow-the-cursor transform to the row element directly:
only the id of the lifted row is React state, so a pointermove that
crosses no midpoint (most of them) does not re-render the task row, and
the row must not take a React `style` prop, which would overwrite the
transform. A move that DOES reorder writes `tabs` and re-renders the
task row: once per crossing, not per pointermove. The post-reorder
re-anchor keys on the joined id string, never the rows array (the #127
loop, see `useTabStripDrag`). The compact rail and the STATUS section's
rows do not drag.

A drag ends the same way however it ends: on a release, on
`pointercancel`, and when the task row unmounts mid-drag (the task
archived, closed by an agent over the CLI, its project collapsed). The
order is live, so there is nothing left to commit; the end only drops
the document listeners and the transform, and an unmount leaves no
listener behind to reorder on a later pointermove.

## Task groups in the sidebar

**Which group a new task lands in, and the two ways it used to land in the
wrong one.** A task an agent creates joins the group of the task that created
it, and nothing else decides it:

- **A name never merges an agent's task into another group.** `group --name`
  on an ungrouped task joins an existing group of that name ONLY for a caller
  with no task of its own (`joinByName`, set by `handle_group` from
  `caller_task`): one outside Termic has no parent to group under, so a
  shared name is its only handle. For an agent inside a task it founds a
  group. It used to join for everyone, and the label matched is the one the
  sidebar shows, so an unnamed group matched on its LEAD TASK's name: two
  orchestrators that both called their batch "Review" were merged, and every
  task the second launched afterwards followed it into the first one's group.
- **A lead that left its group founds a new one.** A group's id is its lead's
  task id. Leaving touches nobody else, so the old workers keep that id, and
  founding on it again (`apply_group_join`) dropped the next task the lead
  launched into the old block. It now takes a fresh id, named after the lead,
  exactly as `apply_group_new` already did.

Still by design: a task launched by a MEMBER of a group joins that group's
root, not a new one (groups stay flat), and a task launched into another
project joins no group and is only linked.

When an agent inside task A creates task B (`termic new`, or MCP `task_new`)
in A's own project, both land in one group led by A. In ANOTHER project B
joins no group and is only linked (see "Spawn links" below). The agent can name and colour the group itself: `termic group --name
... --color ...` (MCP `task_group`); the `new` reply prints the group it
joined and `TERMIC_CLI_HELP` teaches the verb, so an agent finds it
without being told. The CLI reads
`$TERMIC_TASK_ID` itself, so an agent gets grouping without being told
about it; `--no-group` opts out. MCP gets the same id from the
`X-Termic-Task` header the installed headers helper sends from the
agent's environment (alongside `X-Termic-Tab` from `$TERMIC_TAB_ID` to record
the initiating tab for child replies; on macOS/Linux, Settings > MCP detects
older inline helpers without `X-Termic-Tab` via `claude_needs_update` /
`codex_needs_update` so users know to re-add and restart running sessions), so
its `task_new` groups the same way (an explicit
`parentTask` overrides it). A worker that orchestrates in turn adds to
the ROOT group: groups are flat on purpose, since a tree in a 260px
sidebar is unreadable and "these belong to one job" is the question.

Drawing (`src/lib/taskGroups.ts`, `TaskGroupBlock.tsx`): a group is one
contiguous block at its FIRST member's position, a caption row in the
group's accent (name, member count) above a 1px rail of the same colour,
the same weight as a project folder's guide line.
The caption copies a task row's box model, so its icon sits in the loose
rows' chevron column and its label in their name column; the rail is the
members wrapper's left border, under the icon's centre, and members sit
18px in, the step a project folder gives its members. All four are
asserted by measurement in the e2e spec, since "a few px off" is exactly
what a screenshot cannot settle. The rename input inherits the caption's
font and has no padding or border (its outline is outside the box), so
entering rename moves no text.
A group exists while any live task carries it, one member included, the
same rule as a project folder. A group lives in ONE project: Rust refuses
a join across projects, and a group an older build left spanning two draws
its lone member in a project as a plain row (`crossProjectStrays`), since
two groups of one, both captioned with the lead's name, said nothing about
how the tasks relate. The label is the group's own name or,
unnamed, the lead's live name, so renaming the orchestrator renames the
group until someone names it. Founding colours skip red first (`blue`,
`teal`, ... `red` last): a red caption on a fresh group reads as an error.

The keys that step through tasks (⌥⌘↑/↓, ⌥↑/↓, ⇧⌘A) walk this drawn
order, not the store's (`sidebarTaskOrder`). The two differ for exactly
the task a group exists for: one an agent created, which draws in its
creator's block but sorts to the bottom of the project as its newest
task, so walking the store went from the creator to the row below the
block and reached the new task last.

Editing: right-click the caption for the swatch row, Broadcast message
(see below), Rename group and Ungroup tasks (the project-folder menu body,
`GroupActionsMenuItems`).
A task row's menu has Move to group, the project row's submenu for tasks:
the project's groups (a check on the current one), New group (a group of
just this task, whose caption opens its rename straight away) and Remove
from group. Its group list is read from the store while the menu is open,
not subscribed, so no row re-renders for a menu nobody has open. Dragging a row INTO a block
joins it and OUT leaves it: during the drag the row wears whichever
block the cursor is inside (header included), so the block grows and
shrinks under it before anything is written, and the drop applies the
change to the store in the same update the drag state clears in, so the
row does not snap back to its old group for the IPC round-trip. No drag
gesture creates a group (dropping on a row already means reorder); New
group does.

The project menu and the caption menu have Expand all and Collapse all: the
view menu's two actions narrowed to that project or group
(`setTasksCollapsed` for the task rows, one store write that bails when
nothing changes, and `setTreeFold` for the groups, so under a sidebar query
they fold the throwaway way like every other fold). Expand also opens the
project or group itself; Collapse leaves it open, or it would only repeat
the chevron and hide what it tidied. Every fold they flip goes through the
same `Expand` wrapper as a chevron click, so the rows open and shut with the
usual animation, all at once.

New task in place. A task row's menu has New task above and New task below,
and the caption menu has New task: each is the project `+`'s launcher as a
submenu. The pick opens the same inline name prompt as the `+`, but drawn in
the slot it was asked for (above or below the row, in that row's group, or
at the top of the group), and `createQuickTask` reorders and joins the group
BEFORE its reload (`placementPlan` in `src/lib/taskPlacement.ts`, which
works in display order, not store order), so the row never shows at the
bottom first. The launcher's other ways to a task carry the placement too:
Advanced and a multi-repo worktree (which always goes through it) seed the
New Task dialog with it (`NewTaskSeed.place`), Import worktree passes it to
`importQuickWorktree`, Custom command, Review PR and Agent Race open their
dialogs with it (an Agent Race puts all its racers into the slot, in their
order), and each applies it before its reload through `applyPlacement` in
`src/lib/quickTask.ts`. A review group named in the Review PR dialog still
wins over the slot's group: it is that dialog's explicit choice. A slot that is no longer on screen (filtered out) draws the
prompt at the bottom instead, and a placement that fails leaves the task
where every create puts it. A pre-link cross-project stray (drawn as a
plain row, `crossProjectStrays`) counts as one here too, so a task placed
beside it joins no group and no folded caption in the other project opens
(`placementGroupId`). Not on a server task's row: that launcher
creates on the box. The caption's launcher sits inside a RIGHT-CLICK menu,
and Radix's dropdown items throw outside a dropdown, so the launcher body
takes its primitives from `src/components/ui/MenuKit.tsx` and the caption
menu provides the context-menu set, styled like the dropdown one so it looks
the same in both. The caption menu also has Stop all tasks for the running
members, left out while none are, like the project menu's.

A click anywhere on the caption COLLAPSES / expands the group (it hovers like
a task row), and a double-click renames. A double-click arrives as click(1),
click(2), dblclick: the second click is ignored and the dblclick undoes the
first one's toggle, so a rename leaves the group as it was, at the cost of a
brief collapse flash during the gesture. The alternative, delaying every
single click by the double-click window, makes every expand feel slow. The
chevron in the icon slot is a button for the keyboard and shows the STORED
collapse state, including while a filter is overriding it (see below); a
drop after a block drag swallows its trailing click. Collapsed, the caption
shows one of each mark any member's row would draw, in a fixed order
(attention, done, partial, working, delegated), beside the member count:
never just the most urgent, since "two finished and one needs you" is the
point, and the count is what says tasks are tucked away rather than gone. Each member contributes exactly its row's own mark (`taskWorkBadge`
plus the partial override), via `groupBadgeKinds`, so the caption cannot
claim what the hidden rows would not. `setActiveTask` expands the group of
the task it activates (every "go to task" route: click, cmd+1..9, the
next-waiting jump, a notification), and a collapsed group still renders
the ACTIVE task's row, which covers the routes that only preview a place
(`previewPlace`, the ctrl+tab walk) without writing anything. A project's task FILTER
shows its matches even inside a collapsed group, and a group with no match is
not drawn; the chevron keeps showing the stored state meanwhile, so a click
while filtering visibly collapses instead of storing a collapse nobody sees
(which then snapped the group shut when the filter cleared). Joining a
collapsed group by drag or Move to group opens it, so the task you placed
stays in view. The icon rail ignores collapse: it has no caption to expand
from. State is `collapsedTaskGroups` in localStorage, keyed by group id,
pruned in `loadAll`.

Dragging the CAPTION moves the whole block within its project, the task
twin of the project-folder drag: it hit-tests only top-level items (loose
rows and other blocks), moves the members through the store as one run,
and writes the display order through `task_reorder` on drop.

**Selecting several tasks.** ⌘-click toggles a row into a multi-selection
(`src/store/taskSelection.ts`, a store of its own so a click re-renders
only the rows whose answer changed), starting with the task you are on;
⇧-click takes the range from the anchor in display order. Neither opens a
task. A plain click, Esc, or a right-click on an unselected row ends it.
An archived or deleted task drops out of it (`prune`), and fewer than two
rows left ends it too.
One project at a time, since a task never leaves its project; a server
task's row does not join. Right-click on a selected row opens the
selection's menu: Mark as unread (each task's active terminal tab, through
`markTaskUnread`, counting only tasks with a tab left to mark), Broadcast
message, Stop tasks (the running ones) and Archive tasks
(`confirmAndArchiveMany`: one dialog naming them all, asked even with
"confirm before archiving" off, then one archive after the other, since
removing worktrees of one repo locks it). Off the Mac, Ctrl+click selects as
⌘-click does: Super+click belongs to the window manager. Grabbing a selected row drags the whole
selection as one run, which joins or leaves a group together: the rows
move at once and the joins land one after the other behind them. The
selected tint has no colour transition: WKWebView left rows parked part
way through the fade, so a selected row looked unselected.

**Broadcast to a group, a selection or one task.** The group caption's
menu and the selection's menu have Broadcast message: both open the
project broadcast's dialog for a list of task ids (`openTasksBroadcast`)
and reach the same target, the main agent of each task (its default
main-pane terminal with a live PTY). One rule, `src/lib/broadcastTargets.ts`,
feeds the dialog and the sidebar's `liveDefault` fact the menu counts
with, so the count and the list cannot disagree. Like the project's item,
both are disabled at 0 or 1 such agent, where the single task's own
broadcast does the job (the tab bar's megaphone and ⇧⌘B; the task row's
menu has no Broadcast of its own, it would only repeat them). Both open
the dialog on a `setTimeout`, not a frame: rAF never fires on an
occluded window (docs/gotchas.md), and in the e2e run the menu closed and
the dialog never came.

## What a folded header shows

Four containers fold task rows away: a task group in the tree and in the
status section, a project, and a project folder. Folded, all four carry the
same marks for the rows they hide: one of each that a member's row would
draw, in the fixed order above (`groupBadgeKinds`, drawn by `WorkMarkList` in
[src/components/sidebar/RollupMarks.tsx](../src/components/sidebar/RollupMarks.tsx)).
Open, they carry none, because the rows show their own.

Opening and shutting animates (240ms height and fade on the iOS curve,
[src/components/ui/Expand.tsx](../src/components/ui/Expand.tsx)) for a
project, a folder and each task group row. Shut content still unmounts:
it is held only for the exit animation, the wrapper is `display:
contents` at rest so it adds no box, and nothing animates on first mount
or under reduced motion.

A project's marks sit after its name, NOT in the action cluster on the right:
the filter toggle and the cog there keep their space while invisible, which
would strand the marks some 50px from the edge. A folder's sit after its name
too, before its count. The folder used to carry ONE dot (attention, else
done), which said nothing about an agent still working inside it, and a
collapsed project in the full sidebar carried nothing at all. The marks take
the work prefs the way the rows do, so `attentionIndicator` off hides the bell
here as well (the old folder dot ignored it).

The icon rail keeps its corner dot on the project monogram and the folder
chevron: there is no room there for a row of marks.

Rendering: a folded project or folder mounts `RollupMarks` and only while
folded, so an open header costs no selector run. It subscribes through one
joined string (`selectRollupMarks`), so it re-renders when the SET of marks
changes, never on a live title or an output stamp, and a second agent starting
a turn where one already works moves nothing. Its member ids arrive joined
too, so the Sidebar body re-rendering passes its memo. The badges carry
`rollup-work-badge`, not `work-badge`: a folded header sits above the rows in
document order, and a bare `work-badge` query must keep finding a row's.
`selectorFanout.test.ts` pins all of it.

## Spawn links

Every task an agent creates carries `spawned_by`, its DIRECT parent's id,
grouped or not (`src/lib/spawnLinks.ts`, `SpawnLinks.tsx`). Two things
draw it:

- A ↳ mark after the child's name, titled "Started by <parent> (<project>)";
  a click goes to the parent. On the sidebar, only where the group rail does
  not already say it: a child in another project, or one dragged out of its
  parent's group. The dashboard draws no rail, so there EVERY spawned child
  is marked, same-group ones included (`spawnMarkParent`'s `suppressInGroup`).
- Lines, ONLY while a row is hovered: an elbow from the hovered task to its
  parent and to each task it spawned, one level each way, down a faint 1px
  trunk 12px in (the accent, at the very edge, read as a loud border). Always-on lines between rows that sit far apart, across
  other projects, would tangle the list. Only between rows the grouping does
  not already link (another project, another group, or none): inside one
  group block the rail says it, so the mark and the line both stay off. The overlay keeps its own hover
  state and reads the task list only when the hovered row changes, so
  hovering re-renders nothing else; it skips a drag and the icon rail, and a
  row that is not in the DOM (collapsed project, filtered out) gets no line.

A task a CAGED agent created (`created_by`, spec/caged-task-spawn) gets the
same ↳, with two differences (`spawnMarkKey`). It is drawn everywhere, inside
the parent's group and after the parent is archived: the rail says who
started it, but not that an agent in a cage wrote its branch, which is what a
person wants to know before running its run or archive script. Its title
says so and names the cage floor; a grandchild adds a faint "depth 2". The
backend's `caged-spawn://created` event raises a toast
(`lib/cagedSpawnToast.ts`) and nothing else: focus and the active task stay
put, and Open is an explicit click.
## Kanban view (over tasks)

Its nav entry is on by default and Settings -> Appearance -> Sidebar's "Kanban
board" switch hides it (`showBoard` in prefs, stored only once changed). The
entry is the only way into the board, so hiding it is the whole switch; turning
it off while the board is showing goes to the Dashboard.

The third nav view (GH #318), an overlay like History: `view.page === "board"`
in `src/store/app.ts`, mounted by `MainArea`'s overlay chain, unmounted when
left, so idle cost is zero by construction. One global board across projects,
laid out as a standard kanban: six full-height fixed-width columns (Not
started, Needs attention, Working, In review, Settled, Archived), each with
its own surface
one step above the page background, a header (semantic dot + title + count
badge) and an independently scrolling card stack. Columns have a 280px floor
and GROW to share the pane (`COLUMN_SIZE`: `flex-[1_0_280px]`, capped at
520px), in a row that is `w-max min-w-full`, LEFT aligned: a narrow window
scrolls, a wide one is filled edge to edge. Never `justify-center` +
overflow, which clips the left columns permanently. It centered with
`mx-auto` until empty columns started hiding, at which point two columns
floated mid-window with a screenful of nothing beside them; fixed 280px
columns after that left the same slab of nothing on the right instead. The
Inactive rail stays a fixed 200px, and the filter bar above spans the full
width so the toolbar and the columns share both edges.

**An EMPTY state column is not rendered**, because columns of nothing push the
ones with cards off screen (reported with a screenshot of exactly that). The
hidden ones gather in an **Inactive** column at the right, one ordinary row
each, name and a zero.

A column is on the board when it **has cards OR is pinned**, and the two
controls that set the pin are a pair:

- a row in **Inactive** pins that column, so it is always shown, empty or not;
- the **X** in a pinned column's header unpins it, so it goes back to hiding
  when it empties.

The X appears only on a column that is pinned AND empty (`boardColumnCanHide`).
Never on a column holding cards: hiding one would put those cards out of sight,
which is the single thing this board must not do. An unpinned empty column
cannot be on screen to carry a button in the first place.

The pin is a **setting** (`prefs.boardPinnedColumns`, localStorage, parsed by
`parseBoardPinnedColumns`), not view state. It was `useState` in `BoardView`
first, which meant it died with the unmount: pin a column, leave Kanban, come
back, and it was hidden again. That was reported as the columns disappearing
"quite random", which is what an invisible lifetime looks like from outside.
The parser drops unknown ids (a hand-edited value, a column from a future
build) and returns board order, so a pin can never reorder the board.

That column is not a legend: each row carries the same `data-board-cell` +
`data-column` a real column does, so a card dropped on a row runs the identical
command through the identical handler. It has to, because Settled and In review
ARE drop targets (clear work state, open the PR dialog) and are emptiest exactly
when you want to drop into them, so hiding a column must never take its command
with it. Archived is never hidden, being both muscle memory and the destructive
drop.

Two shapes were tried and rejected before this one, both caught by looking at
it. Revealing every column while dragging reflows the board under the hand
holding the card, and the drop target does not exist until the drag has already
begun (the existing cross-column e2e case could not find it). A thin rail of
vertical labels at the edge fits more but reads as a rendering glitch.

Tasks whose project is missing from the store are skipped entirely. The
sidebar renders tasks by walking PROJECTS, so such a task is invisible there,
while the board enumerates tasks and was the only surface that showed it, with
the group header falling back to printing the raw project UUID at the user.

Swimlanes by agent (`task.cli`) are dividers INSIDE a column, sticky while
the column scrolls, shown only when more than one agent has live tasks; a
task whose project left the profile keeps no lane alive either, since lanes
count visible cards. Project sub-headers are ALWAYS on (GH #318 feedback: on
a one-project board nothing else names the project, and the header is how a
card from another project reads at a glance when one appears). The Archived
column is agent-agnostic, read-only apart from being the drop-to-archive
target, and links to History in its footer.

### A card's third row: what it produced, and where the PR is

Two rows carry identity (agent, name, branch, age, cage). The third answers
the two questions you would otherwise open the task for, and renders only when
it has an answer, so a new task keeps the two-row card it had.

**PR chip** (`data-testid="board-card-pr"`). The number, the state glyph and
the checks, all one link, opened with `openPath`. The board has width a
sidebar row does not, so this is the full chip rather than the sidebar's bare
glyph: `#42 - checks failing` says whether a task is reviewable without
opening anything. Colour comes from `prBadgeAppearance`, the same tested rule
the sidebar uses, so the board cannot drift into a second palette.

The chip stops the click from reaching the card. The card is itself a button,
and a link that also navigates somewhere else is a trap.

**Churn** (`data-testid="board-card-churn"`): `+N -M - k files`, right
aligned, `--color-ok` / `--color-err`, the same tokens the compare view uses.
A zero side is omitted rather than printed, because "+0 -0 0 files" on every
untouched task is noise.

The numbers come from `task_diff_stat`, a lean sibling of `task_diff` (see
[ipc.md](ipc.md)) behind `src/store/diffStat.ts`. That store is NOT a poller.
A PR changes because someone elsewhere clicked something, so it has to be
polled to be discovered; a diff changes because an agent on this machine wrote
a file, and measuring costs two git processes per repo. So it is demand
driven with a 20s floor and a per-flush cap: the board measures what it is
about to draw, a card nobody is looking at is never measured, and a board
nobody has open costs nothing. It lives outside `useApp` for the reason
`pr.ts` does, since writing a number into the app store on a timer would
re-run every mounted task's selectors.

**The columns are derived, never stored** (`src/lib/taskBoardState.ts`, the
third consumer of `taskWorkState.ts` after the sidebar and the dashboard):
archived overrides everything, then attention, then working, then a persisted
open/draft PR identity (main checkouts excluded, same gate as the pr poller),
then Not started for a task with no work evidence this session (no terminal
tab has a classified `workState` or a `lastInputAt`: the state machine skips
the idle write on a fresh spawn, so untouched stays distinguishable from a
finished turn, whose tab holds `done` or an explicit `idle` write), and
everything else is Settled. A merged/closed PR falls through past review.
Not started is session-scoped by design, the same honesty as the done badge:
nothing here survives a restart, and persisting a "has worked" flag would be
a stored status. There is no `status` field on Task and there must not be
one: the terminal is the ground truth, and a stored status a card could
carry would drift from the PTY with no reconciliation path.

Rendering discipline: the whole board's column assignment is `useTaskQuery`'s
column map (the board passes `alwaysColumns`), built over per-task status
facts (`createStatusFactsSelector`) that keep their identity through output
stamps and live titles, and handed back unchanged unless a card moved; each
card subscribes to its own `selectTaskTabs` slice for its badge.
`selectorFanout.test.ts` pins the facts' counts.

Drags mean something or they do not happen. Hand-rolled pointer events, the
sidebar's pattern; no dnd-kit. Four drags are wired: reorder within a
same-project group inside one cell (`task_reorder`, whose Rust contract is
same-project ids), drop on the Archived column (shared `confirmAndArchive`,
so the confirm dialog, delete-branch checkbox, open-PR warning and spinner
come with it), drop on Settled (`clearTaskWorkState`, the focus-clear write
on every terminal tab) and drop on In review (CreatePrDialog, the same entry
the command palette uses). Every other drop snaps back with no write, and so
does a wired one that would be a no-op: nothing to clear, or a main
checkout. The matrix lives in `boardDropCommand()` in
[src/lib/taskBoardState.ts](../src/lib/taskBoardState.ts). Restore stays in
History; the Archived column links there.

The Archived column renders a CAPPED slice, not the whole archive: the most
recent entries first (the same `archived_at ?? created` sort History uses),
limited by Settings -> Tasks' "Kanban archived column limit" — the factory
default 25, unlimited, or a custom number taken as-is (no bounds; anything
below one renders an empty column). The cap bounds the DOM only: the column
badge always shows the full count, and History still lists everything.
`recentArchived()` in
[src/lib/taskBoardState.ts](../src/lib/taskBoardState.ts) is the one sort +
cap; the badge reads the uncapped filter.

### Filtering

A filter bar above the columns takes a GitHub Projects style query, parsed
and matched in [src/lib/boardFilter.ts](../src/lib/boardFilter.ts):

```
login bug                    free text: every word must match
project:acme agent:claude    qualifiers AND together
agent:claude,codex           comma ORs inside one qualifier
-status:settled              a leading - excludes
project:"my repo"            quotes keep spaces
```

Free text matches the task name and branch, plus whatever the sidebar's
per-project filter matches (`taskMatchesText`: stable tab titles and tab
property values), so anything the sidebar filter finds, the board finds
too; the board additionally matches the branch.
Qualifiers: `project:` (alias `repo:`, exact name, also a multi-repo
member's directory), `group:` (the project's sidebar folder, normalized by
`groupOf` like the sidebar), `agent:` (id or
display name), `status:` (alias `column:`, the column ids), `branch:` and
`base:` (substring), `pr:` (open, draft, merged, closed, none; behind the
review column's `hasPrIdentity` gate, so a main checkout is always none, and
an unpolled identity reads open, like the review column, except on an
archived task, which is never polled and reads unknown, matching no `pr:`
value), `checks:` (passing, failing, pending, none), `is:` (main,
worktree, yolo, docker, sandboxed, multi, archived), `has:` / `no:` (pr,
changes). An unmeasured diff, or a value `has:`/`no:` does not know, matches
neither. An unknown `key:` matches as free text and the bar says so, once per
key; text whose "value" starts with `/` or `\` (`https://...`, `C:\...`) is
not reported. A negation still being typed (`-`, `-ag` on the way to
`-agent:`, `-re` on the way to `-repo:`) filters nothing until a colon or a
trailing space settles it, and a menu or header click drops it rather than
pushing it mid-query, where it would become a real exclusion. `project:` is
name-based, so two projects with the same name are one chip in the menu.

The Todos view draws the same bar (`variant="todos"`) with its own grammar
(`FilterGrammar`, [src/lib/todosFilter.ts](../src/lib/todosFilter.ts)): the
parser, clause editing, chip menu and completions are shared, the keys and
the matcher are not.

Rules that are not obvious from the code:

- **The query never decides the board's structure.** Column visibility
  (and the pinned column's X) reads the UNFILTERED counts, and lanes come
  from the unfiltered live tasks, so typing never folds a column into
  Inactive or drops a lane divider mid-keystroke. A column the query emptied
  stays put and reads 0, and a lane divider survives its own `agent:`
  filter, so clicking it again takes the filter back out. A keystroke that
  matches the same cards keeps the same arrays (`useSameItems`), so the
  memoized columns do not re-render for it.
- **Archived filters before the cap**, so a search can surface an old
  archived task the cap would otherwise hide. The bar's "N of M" and the
  menu's chip counts count every matching archived task, cap or not, the
  same number the Archived badge shows, so with a large archive they can
  exceed the cards on screen.
- **The text lives in the ui store** (`boardQuery`), not BoardView state,
  for the reason the pin became a pref: the board unmounts when left. It is
  NOT persisted, because a forgotten filter hiding cards on launch is the
  board hiding cards.
- **Subscriptions widen only while the query reads them.** Free text holds
  `createBoardFilterFactsSelector` (titles and property values only, so
  streaming and work-state flips do not move it); with no free text the
  board selects a constant. `checks:` folds check state into the PR trigger
  key and `has:changes` adds a diffStat key, each only while used.
  `has:changes` also asks the diffStat store for every live task, since a
  card filtered out from the start never mounts to ask for itself. It asks
  on a 2s tick (`CHANGES_POLL_MS`) while the clause or the menu is up,
  because `requestMany` measures at most `MAX_PER_FLUSH` stale tasks per call:
  one call on mount left everything past the first six unmeasured, and a
  hidden task that gained changes later stayed stale. Fresh tasks make the
  tick a no-op. An open filter menu holds both, because it counts those
  facets too.
- **Reorder still works while filtered.** The drag group is the rendered
  cards, and `mergeReorderedGroup` keeps hidden siblings in their relative
  order, the same as cards in other lanes and columns already are. That
  means a hidden same-project sibling is persisted after the dragged group,
  which the user does not see happen; it is the existing contract for
  off-screen cards, applied to filtered ones.
- **Clicking a lane divider or a project sub-header** toggles `agent:` /
  `project:` in the query TEXT, so the bar stays the one source of truth and
  shows the syntax it just used.

**The funnel icon opens the filter menu** (`BoardFilterMenu` in
`BoardFilterBar.tsx`), a popover listing every facet as chips: status
(column dots), project, project group, agent (brand icons), pull request,
checks and task flags. A chip cycles off -> include -> exclude -> off
(`cycleBoardClause`) by editing the query TEXT, merging into an existing
token of the same key and sign (`project:a,b`), so the menu writes queries
rather than holding a second filter state, and the bar shows the syntax
each click produced. Each chip's count is the current query with that
chip included (`setBoardClause`, the same edit the click makes) run through
`boardTaskMatches`, so an off chip reads exactly what clicking it leaves.
The sections are built only while the menu is open (BoardView holds the
open state), so a closed menu costs the board nothing per render. An
excluded chip shows the same "with this included" number, not what its next
click (back to off) leaves. Closing the menu hands focus back to the input,
unless the close came from clicking another control (the sidebar filter),
which keeps the focus that click gave it.

Keys: `/` (when nothing editable has focus) or ⌘F focuses the bar; Esc
peels one layer per press (completions, then the text, then focus), and
ArrowDown reopens the completions Esc closed. Enter or Tab accepts.
**The sidebar's field wraps while focused** and grows down over the chips:
a query of more than a clause or two does not fit the sidebar, and a clipped
query cannot be read or edited. It is out of flow, so nothing under it
moves, and it is one clipped line again on blur. It is a textarea that never
holds a newline (Enter is swallowed, a pasted one becomes a space). The
board's bar is wide enough and stays one line.
A click in the field does NOT list the keys: that was tried (every
canonical key on click) and removed, because eleven rows dropping over the
sidebar on every click cost more than they taught, and the funnel beside the
field already offers the same filters. An IME
composition owns those keys until it commits. Autocomplete completes the
token at the end of the input: qualifier keys (aliases included) for a bare
word, values for `key:`, ranked by the palettes' `fuzzyMatch`. A key or a
value typed in full stays in the list, first, so Enter keeps what was typed
instead of picking a longer neighbour.

## The sidebar's status section

A STATUS section above PROJECTS, in the same scroller, that lists the tasks
needing you or in flight, grouped by the Kanban board's columns. It is the
board's attention half, compressed and always on screen: the board answers
"what stage is everything at", but it is a main-area overlay, and opening it
deselects the open task (`setView` sets `activeTaskId: null`), so it is never
on screen while you work (#298).

**Off by default** (`prefs.showStatusSection`): with two tasks it is clutter,
with twenty it is the point. Two switches write the one pref: a check row in
the View options menu (the sliders icon on the PROJECTS bar) next to "Inactive projects at bottom", and
Settings > Appearance > Interface & Sidebar > Sidebar. The STATUS header is a
filled bar identical to PROJECTS (see "Headers are FILLS, not borders": same
height, fill, 12px caps, and its fold mark in a 28px slot so both bars' right
edges line up), and STATUS
carries an item count (PROJECTS does not: the list is right there). Clicking
the STATUS header collapses and expands its section in place
(using Plus/Minus fold indicators rather than chevrons, which avoids arrow
clutter). The PROJECTS header is a plain label and does NOT fold: it is the
tree itself, not a copy of it, and folding it left a sidebar with nothing in
it. A small gap, not a rule, separates Status from Projects. Each
bucket folds too, and those folds are a pref (`statusBucketCollapsed`,
a scoped localStorage key, with a setter that bails on an unchanged value).

**It is a copy, and the tree does not change.** Every task keeps its one home
in the project tree; the section lists a subset again. Copying rather than
moving is what keeps spatial memory intact (Gajos et al., AVI 2006, on split
interfaces; Linear's Favorites above Your Teams is the same shape). It copies
the ACTIONABLE subset only: a full second tree of every task is the case that
research found adds a second place to look, and the full grouping already
lives on the board.

### Buckets are board columns

Every task's bucket is `boardColumnFromFacts` in
[src/lib/taskBoardState.ts](../src/lib/taskBoardState.ts), the same
precedence the board uses (`taskBoardColumn` delegates to it). Nothing is
stored, and there is no sidebar-only rule: if a bucket looks wrong, the fix
goes in `taskBoardState.ts` and the board moves with it. The layout
(`statusBuckets` in [src/lib/sidebarStatus.ts](../src/lib/sidebarStatus.ts))
is the board's columns without Archived, attention first:

| Bucket | Default | Why |
| --- | --- | --- |
| Needs attention | listed | the reason the section exists |
| Working | listed | what is in flight |
| In review | listed | a PR is waiting on someone |
| Settled | count only | the largest bucket, and the least urgent |
| Not started | count only | session-scoped: after a relaunch every unopened task is here |

An empty bucket is hidden; the header stays even when every bucket is, so the
section cannot silently vanish. The labels are `chrome:board.col*`, so a
bucket and its column cannot be called two different things. The work prefs
gate it as they gate the board: `attentionIndicator` off empties Needs
attention, `workingIndicator` off empties Working.

Each bucket header carries a mark before its label, the glyph its rows draw
(bell, the spinner's ring, the PR glyph, the done dot, the dormant moon), in
the colour the status chips give the same bucket: `STATUS_MARK_COLOR`
([src/lib/sidebarStatus.ts](../src/lib/sidebarStatus.ts)), one map that the
chips' icons read too, so the two cannot drift. It is the board's column
colours except where the chips settled otherwise: In review in the text colour
(see "The sidebar's status chips" below) and Working in the faint the rows'
spinners use. The count sits on a tint of the same colour, with the digit left
`fg-dim`: amber or blue digits on the light theme's cream were too faint to
read. Two rules: the Working ring is drawn `still` (a header that spins
forever says what every row under it already says, on every frame), and the
mark is `aria-hidden`, since the label names the bucket. Before this, all five
headers were the same grey text and Working read exactly like Settled.

### Rows

A lighter row than the tree's: chevron, label, project name in the faint
colour, the tree's `(n)` from two terminals up, PR chip, work badge. No drag,
no rename, no run controls, no menu. Clicking it is `setActiveTask`, which
reveals the task in the tree (expands its project, folder and group) the way
every other way of opening a task does. The active task is marked in both
places (`data-active` here).

It expands the tree's way: one child row per main-pane terminal tab, each with
its own agent, title and badge, and a click on a child opens that tab. The
task's row carries no agent glyph of its own. It used to show the one from
`task.cli`, the agent the task was created with, so a task running claude and
codex read as claude alone; the board solves the same problem with extra
icons on the card, the tree with child rows, and the section follows the
tree. Expanded rows are their own pref (`statusTaskExpanded`, pruned of dead
ids on write), NOT the tree's task collapse, so opening a row here never
opens the tree's. Expanded, the children carry the badges and the selection,
as in the tree.

Opening a task does not answer it. A row under Needs attention stays there,
open task or not, until you answer in that terminal or the agent's turn ends
(docs/agent-states.md "A question is not answered by looking at it"); then it
moves to whatever bucket its other evidence gives it. The board reads the same
field, so it agrees; the section has no rule of its own.

Rows keep TREE order: `visualProjectOrder`, then each project's rows as the
tree lays them out (`layoutTaskList`, so a task group is one block at its
first member's position). The section walks projects rather than tasks, so a
task whose project left the profile is skipped exactly as the tree skips it,
and a row never shuffles inside its bucket; it moves only when its bucket
changes. The per-project task filter (#324) does not apply here; the
sidebar's filter bar does (see "The sidebar's filter bar").

**Task groups** draw the way the tree draws them: a caption in the group's
colour (with the project name, which its members then drop) and the members
behind a rail of the same colour. A group stays ONE unit, in the bucket of its
most urgent member, in bucket order, so a settled lead sits under Needs
attention while one of its workers asks something; every member keeps its own
badge, so the row that put the group there says so. This is a layout rule over
the board's buckets, not a state: each task's own bucket is still
`boardColumnFromFacts`. A bucket's count is task rows, members included. The
caption folds the tree's way (chevron, member count, the members' marks on
the caption while folded, the active task's row kept in view), from its own
pref (`statusGroupCollapsed`), so folding it never folds the tree's. It does
not rename or open a menu. It is its own component, not the tree's
TaskGroupBlock, because that one carries the tree's drag, rename and menu,
and its `data-task-group-id` is what the task drag hit-tests: a second one per
group would be a second drop target. This one carries `data-status-group-id`.
A legacy cross-project group draws as plain rows, as in the tree.

`TaskRow` is not reused: its rename and auto-expand effects would run twice
per task, and every auto-expand would be a second whole-state write.

**Identity.** A status row carries `data-status-task-id` and NONE of
`data-sidebar-task-id`, `data-sidebar-task-project-id` or
`data-sidebar-task-row`. The task drag's hit tests, `SpawnLinksOverlay` and
the e2e helpers all assume one `[data-sidebar-task-id]` per task. Its badges
render under their own testids (`status-work-badge`, `status-pr-badge`), so a
bare `task-pr-badge` query still returns the tree's, first in the document.

**Keyboard.** ⌥↑/↓ and ⌘[ / ⌘] keep walking the tree's project order; the
section adds no stops to them. The rows themselves take focus and Enter.

**The icon rail does not carry it.** The hover-reveal overlay is a full
sidebar and shows it there.

### Rendering

The section's facts are a record of their own (`useStatusTabFacts` in
[src/store/sidebarTabs.ts](../src/store/sidebarTabs.ts)): three raw booleans
per task (`attention`, `working`, `untouched`), cached per task the way the
body's facts are. Not more fields on `SidebarTaskFacts`: every idle -> working
flip of every agent would then re-render the whole Sidebar body, section on
or off. Not derived per row from `useRowTabs`: `untouched` reads
`lastInputAt`, which the row selector holds back on purpose. The PR snapshot
is read non-reactively, with a `usePr` re-render trigger like `BoardView`'s.
A collapsed row selects values only (its badge, its tab count, whether a
child holds the selection), so a working agent's once-a-second title rewrite
re-renders no status row. Only an EXPANDED row's children hold the tabs
(`useRowTabs`, timestamps held back), since they draw the titles. `selectorFanout.test.ts` pins all of it.

### Not built

Batches ACROSS projects (a spawn tree via `spawned_by`, drawn as one unit in
the bucket of its most urgent member: the task-group rule one level up), a
count on the compact rail, and drops
as commands (`boardDropCommand` is reusable once there is a vertical hit
test). A finished turn you have not looked at is NOT Needs attention: it is the
Done chip in the sidebar and the blue dot in the title-bar pill, which
counts the two separately (bell for blocked, dot for finished unread) and
is amber only while something is blocked. The board still files it under
Settled. Still open:
whether `taskBoardColumn` should grow a Merged column so "finished and can
go" has an answer on both surfaces.


## The sidebar's status chips

Under the filter bar, a row of chips counts the tasks in action and, after
a thin rule, where each of them is: working, needing you, in review, settled
(`sidebar/StatusChips.tsx`).
A chip toggles its status clause in the sidebar's query, so clicking one
narrows the tree to those tasks and the bar shows the clause it wrote: the
board's lane-click idea, applied to the sidebar.

They are drawn only while the STATUS section (above) is off, which is the
default. The section lists the same buckets with their tasks, so with it on
the chips would say the same thing twice; turning it on swaps the chips for
it, and nothing else about the filter bar changes. For most people the
section's real job, saying that something needs you without scrolling, is
the count, and the list is one click away in the tree.

- **A chip IS a board column.** Every task's column is
  `boardColumnFromFacts` ([src/lib/taskBoardState.ts](../src/lib/taskBoardState.ts)),
  the board's own precedence, through `useTaskQuery`'s column map, and
  `status:` matches on the same map. If one looks wrong, the fix goes in
  `taskBoardState.ts` and the board moves with it.
- **A count is under the rest of the query:** the tasks in that column the
  bar lets through with its `status:` clauses dropped (`dropBoardClauses`),
  so it is what clicking the chip leaves in the tree, plus the open task the
  tree always keeps, and turning one chip on does not zero the others.
- **Counted per task.** The section placed a whole task group in its most
  urgent member's bucket, and a filter cannot reproduce that, so a count
  and its click would have disagreed.
- **A chip is its glyph and its count,** on one line at any sidebar width.
  Its name is in the tooltip and the accessible label: with the words the
  row wrapped to two lines in a narrow sidebar.
- **The row holds the chips and nothing else.** The filter's "N of M
  tasks" count used to sit at its far end. With the chips it has now that did not fit
  a default-width sidebar: the row scrolled, and the count covered the last
  chip, which was the one just clicked. The count is at the foot of the
  tree (`sidebar-filter-count`), above the note about hidden projects.
- **In review is the PR glyph in the text colour,** not green. The column
  means "has an open or draft PR, agent idle", and green on a row's PR
  badge is a PR state, so a green chip read as "checks passed". An eye was
  tried and dropped: the PR glyph is what the board's review column uses.
- **A total and its parts.** Tasks in action (`action`) comes first, then a
  1px rule (`status-chips-rule`), then the four board columns a started task
  can be in: Working (`working`), Needs you (`attention`), In review
  (`review`) and Settled (`settled`). A task is in exactly one column, so
  the four always add up to the first, and the spec asserts that sum. Not
  started (backlog) is the rest of the list; it stays in the query language
  and the filter menu.
- **Tasks in action is the total:** it counts all tasks with an open
  agent tab and toggles `is:open` into the query. Clicking it clears
  granular status clauses, so every open task shows at once. Clicking a
  column chip while it is on replaces `is:open` with that status.
- **Settled wears a check mark** in the settled colour
  (`STATUS_MARK_COLOR.settled`, `var(--color-info)`) and writes
  `status:settled`.
- **There is no Done chip, on purpose.** Done (the blue dot: a turn finished
  and nobody has looked) is not a column, it cuts across them: such a task
  is in Settled, or In review with a PR. The row had one through 1.14.4,
  when it had no Settled and no total, and the overlap did not show. With
  all three, one finished task read 1 on Tasks in action, 1 on Done and 1 on
  Settled. Taking Settled out instead left 1, 0, 0, 0, 0, a total with no
  part saying where the task was. The row keeps the set that partitions.
  `status:done` is still an overlay the matcher answers from the `done` fact
  (`BoardMatchCtx.done`, `BoardTaskFacts.done`), typed or from the bar's
  menu, and the title bar's waiting pill (`lib/waitingAgents.ts`) is where
  unread work is counted. The board's filter menu does not list it either.
- **Every chip is always drawn.** An empty one is disabled
  (`aria-disabled`, faint, glyph uncoloured, spinner held still, click does
  nothing) rather than hidden. Hidden, the row appeared with the first
  working agent and went with the last, and the project tree jumped a row
  each time. "Empty" means its unfiltered column, so typing in the bar never
  disables a chip (under a query a live one can read 0), and a chip whose
  clause is in the query stays live: it is how that clause comes back out.
  `aria-disabled` and not `disabled`, because a disabled button swallows the
  hover and the tooltip is the only place a chip's name is written.
- **The work prefs gate it as they gate the board:** `attentionIndicator`
  off empties Needs you, `workingIndicator` off empties Working.
- **Rendering:** its own memoized component calling `useTaskQuery` with
  `alwaysColumns`, whose columns come from a facts record of three booleans
  per task (`createStatusFactsSelector`), never `tabs`, with the PR snapshot
  read non-reactively behind a small `usePr` trigger. An output stamp or a
  live title re-renders nothing, and a count moving does not re-render the
  Sidebar body. `selectorFanout.test.ts` pins it.
- Not on the icon rail.

## What a task is called (name vs branch)

A task's label is decided in ONE place, `taskLabel()` in
[src/lib/taskLabel.ts](../src/lib/taskLabel.ts). By default it is the title
typed at creation. With `useBranchAsTaskName` on (Settings -> Tasks, off by
default, GH #260) a WORKTREE task is labelled by its branch instead, in the
sidebar row, the breadcrumb, the command palette, the archive and sandbox
dialogs, the Dashboard, the race board and the desktop notification title. New
surfaces that name a task go through the same helper: a place that reads
`task.name` directly is a place that disagrees with the sidebar.

Three rules the helper encodes, all load-bearing:

- **Only a worktree task is relabelled.** A plain-folder task has no branch
  (`""`), a detached checkout records the literal `"HEAD"`, and a main-checkout
  task is excluded even though `task_open_repo` does record a branch for it:
  that branch is the shared checkout's HEAD, so it reads `main` in every
  project and moves under the task whenever anyone runs `git checkout` there. A
  worktree's branch was cut FOR that task, which is the issue's whole premise.
  All three fall back to the typed name, which is also the guard against
  rendering an empty row.
- **The typed name is never overwritten.** It stays on the record, it is what
  rename edits, and it stays reachable in the row tooltip. The pref is a
  display choice, not a migration.
- **The branch is the one frozen on the worktree task's record**, the same
  value the breadcrumb has always shown. Checking out a different branch in the
  worktree does not rewrite it (`task_git_checkout` writes git, not the
  record), so a task whose HEAD has moved still shows the branch it was cut
  on. Resolving live HEAD instead would mean a git call per sidebar row on
  every render, which is not a trade this app makes.

**A branch label draws its leading path faint.** A sidebar of branches mostly
starts with the same word (`feature/`), so the rows differ only after it.
`taskLabelParts` splits the label at its last slash, and `TaskLabelText`
(shared by the tree's rows and the status section's) draws the prefix in
`fg-faint` and the leaf at full strength. Only a label that IS the task's
identifying branch is split, whether the pref put it there or the typed name
already equals it: a typed name with a slash in it is prose. Squeezed, the
prefix takes all of the shortfall and shrinks to nothing before the leaf
loses a character, since the leaf is what tells two rows apart: the leaf is
`shrink-0` capped at `max-w-full`. Weighting the shrink instead
(`shrink-[1000]` on the prefix) still hands the leaf a sliver, and a leaf
0.02px short paints its ellipsis; integer `scrollWidth`/`clientWidth` call
that whole, so the spec measures the text with a Range. The status
section's rows draw the leaf ALONE (`leafOnly`), with the whole branch in the
tooltip: they also carry the project name, and a prefix squeezed there came
out a different length on every row (`fea…`, `featu…`). The tree right below
still shows it. Other surfaces (breadcrumb, palette, dashboard) still draw the
label whole.

Where the label already sat next to the branch, it collapses rather than
repeats it: the breadcrumb's `<name> on <branch>` and the Dashboard row's
identical shape both drop the "on" clause when the label IS the branch. That
is the same collapse `task.name === task.branch` has always triggered for a
task the user never renamed.

`task.name` is still the right field for anything that is data rather than a
label: `TERMIC_WORKSPACE_NAME` and the agent env slugs, PTY log filenames, and
the agent briefing all keep the typed name whatever the pref says.

## Task type on a plain-folder project

"Worktree" needs branches, so a project pointing at a plain folder can only
run in its main checkout. That is a **single-repo** rule, and the three
surfaces that enforce it (the New Task dialog's Task type toggle, the sidebar
`+` menu, and `parseDeepLink`) all draw the line at
`non_git && type !== "multi"`.

A multi-repo project is different: the members are the git repos, and the host
is only where the shared `CLAUDE.md` / `.claude` live. `task_create_multi`
already handles a plain-folder host by creating the wrapper directory itself
and symlinking those shared files in, then worktreeing each git member under
it exactly as it would under a git host. Clamping such a project to the main
checkout takes its whole per-member list away, which is what happened when the
dialog started gating the member rows on the task type. What a plain-folder
host really loses is the HOST-level "Branch from" pin (there are no host
branches to pin); the members keep their own, in the dialog's member list.

A task does not have to mount every member. Each row carries an include
checkbox (default: all in); unchecked members are left out of the composition
entirely, in worktree mode and in the main-checkout checklist alike
(`task_create_multi`'s `members` arg and `task_open_repo`'s `members` arg are
the same filter). Named subsets are saved per project in localStorage
(`newTaskMemberSets`, `memberModes.ts`) — the chips under the Members header
apply one in a click and the dashed "Save set…" button stores the current
checkboxes. A member removed from the project stays in the set but is ignored
at apply time, so a re-added member rejoins it. "Duplicate worktree" on a
task re-seeds the dialog with that task's member subset (plus its branch),
not the all-in default; a task frozen before subsets existed duplicates the
way it always did.

An existing multi-repo task is editable too — the task menu's "Edit task…"
(multi-repo tasks only; a single-repo task has only its name, which Rename
covers) opens a dialog that mirrors New Task field-for-field, so "what did I
create" and "what can I change" are the same picture. Frozen fields render
disabled rather than hidden (Task type, Branch name, Host branch from, each
existing member's mode segmented control and branch — remove + re-add is how
you change a member's mode); editable ones write through their existing
commands: name → `task_rename`, Default CLI → `task_set_cli`, YOLO →
`task_set_yolo`, and the member checklist → `task_update_members` (current
members checked — uncheck = remove, gated by a destructive confirm for
worktree members since it deletes the worktree; project members not in the
task unchecked — check = add, with the same Main-checkout/Worktree toggle and
branch/base fields the New Task dialog shows; on a live main-checkout task
additions always link). Sandbox and Resume-args-override are the SAME fields
as New Task — the real `SandboxPicker` (with the per-mode config pane to the
right, holding the same `SandboxPresetRow` and lists as New Task's Isolation
pane) and the inline override field —
saved through the same commands their dedicated dialogs use (`task_set_sandbox`
with `kill_live = false`, `task_set_docker` behind its mounted-agents confirm,
`task_set_resume_override`). The restart affordance those dialogs have becomes
a "Restart agents" toast action after a seatbelt change on a mounted task.
Saved-set chips and Set-all bulk buttons are
deliberately absent here — a one-click preset on existing members would be a
one-click mass worktree deletion. One Save applies the delta and refreshes.

## Starting a task from an issue (GH #21/#22)

One flow, two doors, and the SAME `NewTaskDialog` behind both:

- **Command palette → "New task from an issue…"** → the shared project picker
  (`openProjectPicker("issue")`; the placeholder tells you which question you
  are answering) → `openNewTask(projectId, { issueMode: true })`.
- **Inside the dialog**, the "From a <forge> issue" switch on the title
  line ("work item" on Azure DevOps — provider name and noun both come
  from `src/lib/forge.ts`), which is the same `enterIssues()` the seed
  triggers.

It is deliberately not a dialog of its own. "Which project" is the first
question either way, and everything after the issue is picked (task type,
branch, CLI, sandbox) is the ordinary New Task form. A second dialog would have
had to grow all of it back.

The palette row is NOT gated on any project being on a forge: no project is
chosen at that point, and resolving every project's remote to decide whether to
draw a row would be a `git remote get-url` per project. A repo that turns out
not to be on a forge gets told so, by name, in the issue column
(`unsupported-remote` / `no-remote` / `cli-missing` / `cli-unauthed` each carry
their own copy) rather than being shown an empty list, which would read as "no
open issues" and mean something else entirely.

### The issue picker is a COLUMN, not a field

It sits beside the fields in the Task pane, like every source with a
picker (see "The new-task dialog is a rail of sections at ONE size").

It was inline above the form first. That put a 220px scrolling list inside a
dialog you were already scrolling, and hid the effect of a pick below the fold.

### The PR picker opens on you, and the repo's list is one click away

"From a PR" opens on **For you**: your own open PRs and, under them, the
open PRs waiting on your review (a `review-requested:@me` search, so a
request to a team you are on counts, as on GitHub's own Review requests
tab). Both lists are about you, so they stay short on a busy repo.

**All open** is the repo's open PRs, most recent first, one page of 50. It
is a chip, not the default, because on a repo with 1,300 open PRs those 50
are rarely the one you came for, while on a small team repo they are
exactly it. Three things keep it cheap for the first case:

- It is fetched on the click, never on entry. Nobody who stays on For you
  pays for it.
- It is capped. A full page says so under the list ("Showing 50") and
  points at the number box, which is the path for anything not listed.
- On GitHub it is the batched GraphQL list (`project_forge_lists`, like
  every list `fetchForgeList` asks for), ordered `UPDATED_AT` desc, the
  way Todos orders its open PRs. Elsewhere it is the forge's own default
  order (GitLab `order_by=created_at`, Azure the CLI's own order, not
  verified). `gh pr list --search sort:updated-desc` was
  measured on a 1,300-PR repo and does not come back in updated order,
  which is why the CLI path cannot offer it.

The chips draw only for an `ok` lookup of your own list: a forge that
cannot be reached is already explained there, and All open would fail the
same way. The column starts back on For you every time it is entered, and
a slow All open answer is dropped by a sequence number if you clicked back.

On GitLab every list is one REST call through `glab api`
(`merge_requests?scope=created_by_me`, `scope=reviews_for_me` for the MRs
where you are a reviewer, and `scope=all` for All open), and a pasted
number is `merge_requests/<iid>`.
The REST API rather than `glab mr list` because the CLI's JSON has moved
between versions, the same reason the issue list uses it. A server that
does not accept a `scope` value answers 400; for `reviews_for_me` that
reads as an empty review list, so the section hides instead of erroring
under your own MRs.

The review list is a second list fetch (`scope: "review"`) fired
beside the first, never before it. It renders BELOW your own PRs, because it
lands on its own clock and a list that arrives late must not push down a row
you are about to click. It draws only for an `ok` status with rows: a forge
that cannot be reached is already explained by the first list, and saying it
twice is noise. Azure's reviewer filter wants an identity id rather than
`@me`, so it answers an empty list and the section stays hidden there.

Picking a PR from any list is the same pick: fetch the head, then check
it out. Firing a review at it is the prompt library's Review entry, by hand.

The issue column has the matching half as chips over the list: **All**
and **Assigned to you** across GitHub, GitLab (`scope=assigned_to_me`),
and Azure DevOps (`[System.AssignedTo] = @me`), plus **Mentions you** on
GitHub (`--search mentions:@me`, a search qualifier because `gh issue
list` has no mention flag). Chips, not extra lists: the repo's list is
long, so a list appended under it would sit below the fold, and a chip
only changes the list when you click it. Each click refetches with a
sequence number so a slow answer for a scope you already left cannot
overwrite the one you picked. The column starts back on All every time it
is entered.

### The new-task dialog is a rail of sections at ONE size

A rail on the left, one pane per section on the right:

- **Task**: task type, source, name, branch (or the branch to check out),
  base, initial prompt. A source with a picker (existing branch, import,
  issue, PR) puts its list in a column beside these fields inside the Task
  pane, because a pick fills them, and the list belongs next to what it
  fills. Entering a source moves focus to the step it needs: Branch to its
  input, import to the first worktree.
- **Repos** (multi-repo only): members, set all, member sets, live warnings.
- **Agent**: default CLI, YOLO, then the launch options (agents only, never
  a terminal): extra args (`Task.agent_args`, split like the resume
  override, quotes keep a value whole), a session to resume (GH #169, the
  dialog's `termic new --resume`; only for an agent with `resume_id_args`,
  and not for multi-repo, whose create takes no session id) and the resume
  args override. All shown open, not behind a toggle: the pane has room.
- **Isolation**: the sandbox (`SandboxPicker` `layout="row"`, one segmented
  strip, off / monitor / enforce FS / enforce / Docker, with the picked
  mode's description under it), its config, Docker mounts, Keychain.
- **Secrets** (only once a role exists): role picker and secrets summary.
  The rail marks it "Exp", the same experimental status the role picker
  carries.

It opens on Task every time, and a section that goes away falls back to
Task. Each rail entry shows its section's current
value (`rail-<id>-sub`: "Worktree, new branch", "FakeAgent, YOLO on",
"Enforcing, Keychain blocked", the role name) so every answer is on screen
without opening its pane, and a dot (`rail-warn`) when the section holds a
warning: red on Agent when YOLO is on with nothing caging the agent, amber
for the rest (an unknown agent, YOLO under a files-only cage with the
network open, a branch the name cannot make, an unknown base, members that
run live). A warning never sits unannounced in a pane you did not open, and
the dot never points at one the pane is not showing: each warning is one
value (`warnSlug`, `warnBase`, ...) that the pane renders and the dot reads.
The agent's own YOLO flags typed into Extra args count as YOLO on. A resume
override wins outright at spawn (`spawnArgsForCli`), so while one is set,
"Resume a session" is disabled, says why, and is not sent. Every open starts
on Task, reset in the member rows' layout effect so a reopen never paints a
frame of the section it was closed on.
Up / down walk the rail. `#new-task-form[data-section]` says which pane
shows.

The panes stay MOUNTED and toggle `hidden` (display: none, never
`visibility`), so a typed PR number, a filter or a fetched list survives a
section switch. A field in a hidden pane cannot take focus, so jumping to a
missing field shows its pane first, synchronously (`flushSync`).

The size is fixed (`h-[min(calc(100vh-4rem),54rem)] max-w-[82rem]`) and
depends on nothing. It used to be a ternary over the sources and the
sandbox, so the dialog jumped under the pointer as you clicked through them. Each pane scrolls on its own; in
the Task pane the fields and the picker each scroll on their own from a
1100px viewport and stack below it. Flex, not grid: WebKit mis-sizes grid
tracks inside an overflow container on fractionally scaled displays (see
`Dialog.tsx`).

**Explanations go behind an (i)** (`ui/InfoTip.tsx`, on `Tip`, the one (i)
in the app; its `aria-label` is the text, so a screen reader and a spec get
it without a hover). It is a focusable span, not a button, so it can sit in
a `<label>` without becoming the labelled control. `Field` is a
`role="group"` named by its label. `Field` takes `info` for that and `hint` for text that must stay on
screen: warnings, and why something is off (YOLO held for a link or an
issue, YOLO on and uncaged). The main checkout's description goes behind
the (i) but its warning, "Edits land on your real files.", stays as a line.

**A disabled Create says why.** The button sits in a wrapper that takes the
hover and the click a disabled button cannot (`Button` is
`pointer-events: none` when disabled): the tooltip names the missing thing
(a worktree to import, a branch to check out, a name, a branch name) and the
click focuses that field. `data-blocked` on the button names it for specs.
**It opens with Name focused** through `onOpenAutoFocus`, never Radix's
first tabbable: that is the Task type (i), whose tooltip opens on focus and
eats the first Escape (docs/gotchas.md). Cmd+Enter while blocked does what
the click does: it focuses the missing field, from whichever section.
**Cmd/Ctrl+Enter creates** from any field in any section, the prompt
included, where plain
Enter stays a newline. It is a key handler on the form, not a registered
shortcut: like the command dialogs, it only means anything inside this one.

### A pick fills the form; it does not send anything

Picking an issue writes **Name**, **Branch** and **Initial prompt**, all three
still editable, and Create is still the only thing that acts.

The prompt is the part that changed: there used to be a second seeder in the
dialog (`seedIssue`) that composed `buildIssuePrompt(issue)` and typed it at the
agent after create, so the first message an issue task ever sent was one the
user never saw. It now lands in the Initial prompt box that already existed for
deep links (GH #192), which makes the box the preview, and lets you add the
sentence of steering an issue nearly always needs. There is exactly ONE seeder
in the dialog now (`seedFirstMessage`), which matters beyond tidiness: two of
them poll the same default tab and write to the same PTY, and `sendMessageToPty`
writes text then a CR shortly after, so two interleave into one line followed by
two Enters.

`buildIssuePrompt(issue, maxChars?)` takes a budget because the box caps what it
will send (`MAX_PROMPT_CHARS`). What gives is the issue BODY, never the tail:
the instructions are the ask, and the body is context the agent can re-read in
full with the forge's own view command already in the prompt (`gh issue
view --comments` / `glab issue view --comments` / `az boards work-item
show`, picked by provider in `issuePrompt.ts`).

The prompt's instruction half is `builtin:work-issue` from the prompt library,
read live, so editing it there changes every future issue task
(`src/lib/issuePrompt.ts`).

A plain shell or registry terminal has no prompt box, so the composed prompt has
nowhere to go: the picker says so at the point the issue was chosen rather than
letting Create drop it silently.

## One Secrets role picker

Every place a role is chosen draws the same `RoleOptions` radio list
(`components/secretsUi/RolePicker.tsx`): a row per option with a radio, the
role's dot (dashed for No secrets), its name in normal case and its secrets
as the summary. The task dialogs (New Task, Edit, Schedule) head it
"This task runs as", and the cage chip's settings popover changes it on a
live task. The Sandbox dialog has no role picker: it only warns, above Save, when
its own change (leaving Enforce, unblocking the Keychain, Docker) would drop
the task's role, which `task_set_sandbox` does (the Edit dialog says the
same under its picker, `role-dropped-note`, and its save toast adds that
running agents lose their secrets from their next request); Settings > Agents "New <agent> tasks start as"; a
project's Secrets tab "New tasks here start as", with a first row "Each
agent's choice" (`null`) that names what each agent would give a new task.
Rows carry `data-role-option` (`none`, `inherit`, or the role id).

On a live task the role is changed from the status bar's cage chip, in its
settings popover (see "The cage chip (status bar)").

**A switch says what it does before the click.** The chip popover and the
Edit dialog ask `broker_role_preview` when the draft role changes (never on
a timer, and a reply for an older draft is dropped) and draw one line
under the role (`cage-role-switch-note` in the popover, `role-switch-note`
in the Edit dialog, `data-kind` `now` or `restart`): "Applies to the
running agent now", "Applies to 2 running agents now", or "<secrets> apply
when the agent restarts" (plus "The rest applies now" when some of it
does, or "Until then the running agent has no secrets" when none of it
does). The broker decides per agent and per host, so a secret only some
agents or some of its hosts can carry gets its own sentence ("<secrets>
apply now for some agents or hosts, and fully after a restart",
`broker_role_preview`'s `some`). No line while no agent runs. A draft that also changes the cage
gets the same line and confirm: the preview counts only agents that
already block the Keychain, and the role reaches exactly those from their
next request while the cage change waits for a restart. `switchPlan`
(`lib/secretsUi.ts`) is the one rule; `secretsUi.test.ts` holds its table.
After a role save the footer asks `broker_counts` right away, so the chip
never reads a pending switch as applied for a poll interval. Until that
reply lands the chip ignores `pending` and `serving` from a reply whose
`role` is not the saved role, so an id the old and new role share never
draws the new one as having no secrets.

**Save & restart only shows when something needs it.** The chip popover
offers Save & restart (primary, rightmost) next to Save only when a plain
Save would leave something waiting for a restart: a cage or YOLO change,
or a role switch whose line says "restart" (`saveWaitsForRestart`,
`lib/secretsUi.ts`). A switch that applies now, or one with no agent
running, gets Save alone as the primary. Hiding it, not just restyling
it, is deliberate: people click the rightmost button by habit, and that
would restart an agent a live switch never needed restarted. The primary
carries `data-primary="true"`.

**Escalation asks first.** A plain Save that would hand a running agent a
secret the saved role did not hold (by id, counting what applies now to
any agent on any host, `now` and `some`) opens the shared confirm (`data-confirm-key="role-switch-escalation"`):
"Give the running agent <secrets> now?". When any of those secrets reaches
only some agents or hosts now (`some`), the confirm names no count and
says the rest gets it after a restart. Narrowing, a rules-only switch and
No secrets save with only the line. Save & restart never asks. The click
asks `broker_role_preview` again (`checkRoleSwitch`), since an agent may
have started or stopped since the line was fetched, and a failed preview
fails closed: it asks about every secret the role adds over the saved one,
saying Termic could not check which agents run. Cancel saves
nothing and puts the role back on the saved one, in the popover and the
Edit dialog alike: both stay open with the rest of the draft. In the
popover a cage the role pick turned on goes back with it (a mode or block
the user set by hand stays), and focus lands on the role picker. When the
cage the user set by hand cannot carry the saved role (Off, or the block
off, before the pick), Cancel leaves No secrets, as a direct Off does, and
the role-dropped note and Save stay up. The Edit dialog in the same
sequence keeps the cage the pick turned on and restores the saved role,
since it does not record the cage before a pick. Turning the cage back on
to fit the role would silently revert a mode the user chose. The popover
stays open under any confirm it asks (`onInteractOutside` is prevented
while `useUI.confirm` is set), so the Docker confirms' Cancel leaves it
open too. A save from the popover returns focus to the task's tab, not to
the chip. When some of the role
waits for a restart, even for only some agents or hosts, the Edit dialog's
save toasts it with a Restart agents action.

Defaults seed, tasks own (docs/data-model.md): a create dialog starts on
the project's default, else the agent's, and only there says so, in a line
under the list ("Picked for you from this project's default..."). The pick is
saved on the task as is, `""` for No secrets, so there is no per-row
"default" badge: once created, nothing is inherited, and the Settings hints
say a default only reaches new tasks.

## Checking out an existing branch

For reviewing or continuing someone else's branch in its own folder, beside
whatever the main checkout is doing. The "Existing branch" switch on the New
Task title line (worktree mode, single-repo git projects, the same gate as
"Import a worktree") and `termic new --checkout <branch>` both send
`task_create` with `checkout_existing: true`, and Rust's
`checkout_existing_branch` (lib.rs) decides what that means:

- a **local** branch is used as it is, even when the remote one has moved on:
  it may hold your own commits, and a checkout must not move it;
- otherwise the branch is looked up on the remote, taking `origin/alice/fix`
  or a bare `alice/fix` (the default remote). It is **fetched** first when
  "fetch before create" is on, so a branch pushed since your last fetch works,
  then gets a local branch **tracking** it, which is what `git checkout` DWIMs
  to and what makes push and pull on it reach their branch;
- an unknown name is an **error**. It never falls through to the new-branch
  path, which is the whole reason the mode exists: typing a remote-only branch
  into the ordinary "Branch name" field makes `rev-parse --verify` miss it and
  cuts a fresh branch of that name from main, so an agent reviews main under
  the colleague's branch name and nothing says so.

"Branch from" becomes "Compare against" in this mode: nothing is cut from it,
so it only sets `Task.base_branch`, the ref the diff pane compares against. A
typed one has to resolve, like `--base` on the new-branch path, or the diff
would quietly fall back to HEAD.

The picker lists `project_branch_context` (local git, no network): local
branches, then remote ones whose name is not already local, capped at
`BRANCH_CHOICES_MAX` rows (`src/lib/existingBranch.ts`). The typed text is the
value and the rows only fill it in, so a branch nobody has fetched yet is still
one keystroke away, and the field says it will be fetched. Name may stay
blank: it defaults to the branch minus its remote, shown as the placeholder.

**Restore remembers it was a checkout.** The task records
`checkout_existing`, and `ensure_restore_branch` reads it when archive deleted
the local branch (Settings > Tasks > "Delete the branch when archiving", off
by default): a checkout's branch comes back from the remote, fetched and
tracked like the first time, while a task's own branch is still cut from its
base. Without the flag, restoring such a task used to give a fresh branch off
main under the colleague's name. If the remote no longer has the branch
either, restore fails with an error instead of doing that.

## Title bar contents, and what moved out of it

Left to right: traffic lights (reserved unless full-screen), sidebar toggle,
the profile chip, the updater pill, the waiting-agents pill, then the task
breadcrumb.

The bar carries the current profile's accent as a wash from the left edge,
fading out by the first third (`profileWashCss`, docs/profiles.md). The chip
sits inside that wash, so the colour and the name are one signal rather than
two. Nothing else in the bar may take a background of its own: a tinted surface
inside a tinted one reads as a rendering fault.

**The theme picker is NOT here.** It lives in the sidebar footer, first in the
row, and moved there when the profile chip took the space. It is a set-once
preference; the title bar is the strip you drive agents from. Anything proposed
for this bar has to earn its width against the breadcrumb, which is the thing
people actually read.

### The folder button is a picker, not one action

`OpenWithButton` replaced a fixed "Open in Finder". Left half launches the app
picked last, a 14px chevron opens the menu of everything detected. Finder is
first in the list and the default, so the old behaviour is one click away and
nothing that worked stopped working. It earns the extra width because a git
worktree is rarely something you want in a file manager: the tools you want on
one are an editor or a terminal.

Three things about it are load-bearing:

**The app list is fetched on first menu open, never during render.** Detection
is a Rust call that stats `/Applications` (and on Linux walks the login shell's
PATH, which blocks), and this component repaints whenever the active task
changes. A render-path fetch is performance.md bear trap 5 here.

**Which means the button cannot know whether the remembered app still
exists, so it does not try.** It renders from the preference alone, and
`open_with_app` rejecting is what triggers the recovery: toast, then revert the
pick to the file manager. That is also the only correct answer for an app
deleted while the menu was open, so it is not a second-best fallback.

**The preference stores the label and kind, not just the key**
(`openWithApp` in localStorage, decoded once at store init by
`parseOpenWithPick`). That is what lets the button paint its icon and tooltip
with zero IPC. Decoding in a selector instead would mint a fresh object per
store notification and re-render the bar on unrelated prefs writes.

Icons are per GROUP, not per app (`FolderOpen` / `Code2` / `SquareTerminal`):
lucide has no Cursor or Warp glyph, and eight brand SVGs is a bigger change
than the feature. The label carries the identity, the tooltip spells it out.

Deliberately NOT extended to the file context menus (`CopyPathItems`,
`TerminalPathMenu`). Those act on a FILE and already have "Open in default
app"; this acts on the task root. `ContextMenuItem` also drops `data-*`
attributes, so its rows cannot carry a test id.

## Window chrome / drag

macOS overlay title bar, hidden title, 84px reserved left for traffic lights. Windows and Linux have no native frame at all (`decorations(false)` in `build_profile_window`): the same bar drags the window through `startDragging()`, a double click maximizes (read off the mousedown's click count), and `WindowControls` draws minimize, maximize / restore and close at its right end, in each platform's own look (Windows' caption glyphs and red Close; GNOME's small round buttons on Linux). Linux dropped GTK's title bar because it spent ~58px on the word "Termic" above a bar that already says where you are. The window still resizes from its edges (tao hit-tests the outer 5px of an undecorated window), and `WindowResizeEdges` lays transparent strips over that same 5px purely for the resize CURSOR, which tao sets on the toplevel window and which never shows over the webview. On Linux the window has no shadow, and the title-bar context menu (Move, Always on Top) is gone with the bar; the compositor's own Super+drag still moves it. Under Hyprland the app takes the compositor's bar off its own windows instead: Omarchy turns on hyprbars, which draws a bar with its own buttons on every window, above the one Termic already has. Before the first window maps, `hyprland_no_bar` in lib.rs asks for a `hyprbars:no_bar` rule for Termic's classes, in each form Hyprland has taken: `hyprctl eval` with `hl.window_rule` where the config is Lua (Omarchy 4, where every `hyprctl keyword` is refused with "can't work with non-legacy parsers"), then the 0.53+ one-line `windowrule`, then `windowrulev2`. The first "ok" ends it, and the debug log has each answer under `[hyprland]`. A config reload drops runtime rules, and switching an Omarchy theme reloads, so it asks again on every `configreloaded` from Hyprland's event socket. It lives only in the running session, never in the user's config, and Termic keeps its own buttons. Under the other tiling compositors (sway, i3, niri, river) Termic draws its buttons too: none of them draws window buttons, and hiding ours there (2026-12-11 to 2.6.3) left a window with no way to close it by mouse. Minimize does nothing where the compositor has no such state. The Activity window keeps its native title bar everywhere. Three drag mechanisms (each fails differently):

1. `data-tauri-drag-region` — primary (Tauri 2 JS handler)
2. `WebkitAppRegion: "drag"` — backup (native AppKit hint)
3. `onMouseDown → startDragging()` — escape hatch (imperative)

Opt-out with both `data-tauri-drag-region="false"` and `WebkitAppRegion: "no-drag"`. mousedown handler skips `button, input, [data-no-drag]`. `startDragging()` silently fails without `core:window:allow-start-dragging` in capabilities. No `user-select: none` on drag region — put it on inner text spans.

## Activity window (per-agent CPU / memory)

A SECOND window (label `procmon`, its own Vite entry `activity.html`), opened from the pulse icon in the sidebar footer or the palette's "Activity monitor". Not a modal, and that is the whole design: the numbers only mean something while you drive the agent that moves them, which a modal over the app makes impossible. Rows are grouped project → task → tab, with Termic's own processes in their own group at the bottom.

Every column header sorts (`activityGroups.ts`), default CPU descending, and a group sorts by the aggregate of whichever column is active. Two rules there are not obvious and both exist because the table was unreadable without them:

- **The CPU sort key is a short average, while the displayed number stays instantaneous.** Ordering on the instant makes near-equal rows trade places every tick, which is precisely when several agents are busy and you need to read the table.
- **The tie-break must be TOTAL** (name, then row key). Two idle claude tabs in one task tie on every column, and a comparator that returns 0 leaves them in snapshot order, i.e. Rust's `HashMap` iteration order — rows visibly reshuffling while nothing happens.

There is no expand affordance. PID is its own (sortable) column, and the per-child process breakdown a tree can have lives in the row's tooltip: for a one-process row, which is most rows, expanding only repeated the Process and PID columns.

Three things to know before touching it:

- **It has no capabilities.** `capabilities/default.json` is scoped `"windows": ["main"]`, so this window gets no core-plugin permissions: no `data-tauri-drag-region` (it keeps a NATIVE title bar, which is what you grab), no `startDragging`, no window-close from JS. App-defined `#[tauri::command]`s are outside the ACL and work fine, which is all the monitor needs. Anything plugin-backed you add here needs a second capability entry first.
- **Its own entry point, not a branch inside `main.tsx`.** `activity.html` → `src/activity.tsx` → `ActivityWindow.tsx`, which keeps xterm, the WebGL addon and CodeMirror out of the monitor's webview entirely (14 KB entry chunk + the shared React chunk, versus the app's 2.3 MB). A window whose job is reporting memory should not be the second-biggest consumer of it.
- **Snapshots never touch a Zustand store.** They live in local state in `ActivityWindow`. A 1 Hz write into `app.ts` would copy its ~233 keys and re-run every mounted task's selectors, i.e. the monitor would become the regression (docs/performance.md bear trap 8).
- **It remembers WHERE it was, never how big.** `procmon` is in the window-state plugin's `skip_initial_state` and `procmon_open_window` restores `StateFlags::POSITION` alone, so the monitor opens at its built 880x620 every time. The plugin puts saved bounds back verbatim and does not honour `min_inner_size`: a saved 880x620 came back as 440x310 LOGICAL on a 2x display, under this window's own 560x320 minimum, and at 440 the row grid's first column collapses so the process name renders at ZERO width. The title is in the DOM and invisible, every row reads as bare numbers, and `activity.e2e.ts` "names the agent row after the tab" is what catches it. Main and profile windows share the same plugin behaviour but survive it, because their halved size still clears their 900x600 minimum and `lib.rs` clamps them up anyway; this window had no clamp and a minimum it could fall under. Do not "restore the size too" without giving that first column a floor.

Theme comes from importing `@/store/prefs` (the module applies the persisted palette's CSS vars at load, and localStorage is shared across windows of the same origin). Zustand state does NOT cross webviews, so a theme change in the main window reaches this one when it next opens.

**Row names come from the main window, on request** (`lib/activityTitleBridge.ts`). A tab's displayed title is `customTitle ? title : (liveTitle || title)`, and `liveTitle` (the agent's OSC title) lives only in the main window's JS memory, never on disk — so Activity emits `activity://request-titles` and the main window answers with a `tabId -> title` map. Three details are load-bearing:

- **The request rides the sample tick, not `loadMeta`'s every-tenth.** The project/task lists are disk reads and genuinely slow-moving; a title is the one piece of metadata here that changes while you watch it, because an agent rewrites its tab title as it works. On the every-tenth cadence an occluded window lagged 50 s behind, which is also how the e2e case for it flaked.
- **A reply identical to the last one is dropped before it reaches React** (`sameTitles`). Nearly every reply is unchanged, and passing a fresh object identity through once a second would re-run `groupRows` for nothing — the cross-window twin of [performance.md](performance.md) bear trap 8.
- **A bridged title applies even to a tab absent from `persisted_tabs`.** The task list is re-read from disk on the slow cadence, so a just-opened task's tabs can still be missing from it while the main window is already showing their titles. Gating the overlay on the persisted array made such a row read "Agent · bash" until the next re-read.

`emit`/`listen` are the core `event` plugin, so — unlike a plain `#[tauri::command]` — they ARE capability-gated per window (`capabilities/procmon.json`). A dropped permission fails silently, with titles quietly reverting to the "Tab N · claude" fallback, which is why both sides log a broken bridge through `log_line`.

## Top-bar tooltips that name a shortcut

`CommandPaletteButton.tsx` opens the right-hand cluster in `UnifiedBar.tsx`, before Run and the rest of the task-scoped actions (a divider separates it from them), and renders with or without a task (the palette's global commands do not need one). The palette button is a bare icon (`SquareChevronRight`, the ">" prompt) matching its neighbours: the shortcut lives in the tooltip only, built from the LIVE `command-palette` binding via `bindingGlyphs` rather than a hard-coded "⇧⌘P", so a rebind retitles it. An earlier version printed the glyphs on the button face as a bordered chip, which read as a foreign element in a row of bare icons.

Prompts (⌥⌘P, the searchable palette over the same list) and the right-panel toggle (⌥⌘B) get the same treatment through the local `tipWithKey(text, id)` helper in `UnifiedBar.tsx`, which appends the live glyphs or nothing. Wrap the tooltip OUTSIDE a `DropdownTrigger asChild` (`<Tip><DropdownTrigger asChild><Button/></DropdownTrigger></Tip>`), and give that menu `onCloseAutoFocus={e => e.preventDefault()}` or the focus snapping back to the trigger re-fires the tooltip and leaves it stuck open.

The palette button toggles on `pointerdown`, not `click`, and that is load-bearing: the palette is a non-modal Radix dialog whose dismissable layer closes it on document pointerdown, so a click handler reading `commandPaletteOpen` always sees `false` and reopens what the user just dismissed. `onClick` remains as the keyboard path (Enter / Space fire no pointer event) and no-ops when pointerdown already handled the press.

## The needs-you panel (GH #468)

A small always-on-top window (`attention.html`, its own Vite entry like
Activity, and its own capability `capabilities/attention.json`, without
which it could not `listen`) that lists every task waiting on you, each
with the question its agent is asking and a button per answer. Off by
default: Settings, Notifications, Needs-you panel (`attentionPanel` pref).

- The MAIN window decides everything (`hooks/useAttentionPanel.ts`): the
  list is the sidebar's "needs you" rule (`lib/attentionPanel.ts`,
  `aggregateTabsState` = waiting), sent with `emitTo("attention", ...)`
  only when it changes, and `attention_window` shows the panel only while
  the list is non-empty. Nothing polls while nothing waits.
- Shown without taking focus: macOS `orderFrontRegardless`, never
  `show()`, which activates the window and pulls Termic up.
- Questions are read off each agent's screen in Rust
  (`attention_question`, the screen reader a phone's question comes
  from), re-read every 1.5 s while the panel is up. An answer
  (`attention_answer`) is bound to the question id and refused as stale
  once the screen moved on. Options that only open the agent's text box
  ("Type something") are not offered; Open brings the task up instead.
- After an answer the panel tells the main window, which clears the
  tab's attention as typing the answer would: the keys went to the PTY
  from Rust, so no keystroke in the terminal did it.
- The root window owns it; a profile window's tasks are not listed.

## A file on its forge (GH #467)

Every path menu built on `CopyPathItems` (file tree, Git panel, diff
header, breadcrumb) and an editor tab's menu (`TabContextMenu`'s
`filePath`) get a submenu named for the forge: GitHub, GitLab or Azure
DevOps (`forge::provider_for_remote`). It opens or copies the file on the
current branch and on the default branch, and with lines selected in the
editor a permalink pinned to HEAD (`#L10-L24`; the selection is read when
the menu opens, from `lib/editorSelection.ts`). `file_web_links` builds
them from git's own view of the remote, no network: a branch or commit
the remote does not have yet falls back to the default branch and the
label says so ("Open on main (branch not pushed)"). No submenu for a
remote no forge serves. URL shapes per forge: `forge::file_web_url`.

## Dropping a path into a terminal

Two gestures, one landing point (`lib/terminalDrop.ts`): every terminal host registers itself with `registerTerminalDropTarget`, and a drop types the escaped path into that PTY through `ipc.ptyWrite` — indistinguishable from typing it.

- **From Finder** — Tauri's native `onDragDropEvent` (the DOM `drop` never fires, and WKWebView would not expose the real path anyway). Absolute paths, physical-pixel drop point. A drop on a **sandboxed** agent asks first: stage into TMPDIR, or allow the file/folder (needs an agent restart).
- **From the file tree** (GH #136) — a pointer drag (`startPathDrag`), same as the tab strip: **never HTML5 DnD**, which is unreliable in WKWebView and gets intercepted by Tauri's file-drop. Inserts the path relative to the task root (falls back to absolute for another task's terminal); no sandbox prompt, since the worktree is already granted.

Both share the hit test and the `.termic-drop-target` highlight, so they agree on where a drop lands.

## Right-click in a terminal

Every xterm (agent tabs, shell tabs, the scratch shell) has a context menu:
Copy, Paste, Select all (`TerminalContextMenu.tsx`, wrapping the xterm host
element). Copy is disabled until the terminal has a selection, read when the
menu opens. A paste goes through `term.paste`, so it is bracketed exactly
like a keyboard paste. The clipboard goes through the Rust clipboard plugin
(`clipboard-manager:allow-read-text` / `allow-write-text`), not
`navigator.clipboard`, for the reason `lib/clipboard.ts` gives: a Radix
menu's onSelect carries no user gesture in WKWebView.

## Find in terminal

⌘F (Ctrl+Alt+F elsewhere) opens `TerminalFindBar` over any terminal: agent and shell tabs, and the footer shell. Every match gets a wash of the accent the moment the query changes; the current one gets a stronger wash and an accent outline (and xterm's selection colour, since the addon selects it), with a "3 of 12" count. Reopening on a kept query highlights again straight away.

- The highlights are xterm decorations, which only take `#RRGGBB`. `lib/terminalFind.ts` resolves `--color-accent` and blends it into the terminal's background, so no hex lives outside the theme.
- While a decorated query is live the addon re-searches 200ms after new output. Closing the bar clears the decorations, which also stops that, so a streaming agent does not keep paying for a search nobody is looking at.
- Past 1000 matches the addon stops decorating and the count reads "1000+ matches".

## Touch ID for sudo offer

While a host terminal (agent tab with the sandbox off, shell tab, footer shell) sits at a sudo password prompt, `SudoTouchIdBanner` shows an in-flow strip above it: "Would you like to enable Touch ID for sudo?" with **Run in new tab**, **Copy command**, **Don't ask again** and a dismiss X. Modelled on iTerm2 3.7, including the transparency: nothing is elevated behind the user's back.

- **Run in new tab** opens a plain shell tab titled "Touch ID for sudo" and types the script path at its first prompt (`TerminalTab.sudoTouchIdInstall`, cleared to `""` once sent). The script prints its own source, then asks sudo for the password. A shell, not a custom-command tab, so the output stays after the script exits and nothing re-runs it on relaunch. That tab never shows the offer itself.
- **Copy command** copies `sudo '<path>'`.
- **Don't ask again** turns off `offerTouchIdForSudo`, re-exposed as "Offer Touch ID for sudo" in Settings, General (macOS only).
- Every button also dismisses it for the current prompt. Rust only raises it again on the next sudo run, and withdraws it as soon as sudo is no longer the foreground job.

Rust decides when it shows (see [ipc.md](ipc.md)); the frontend only listens and renders.

## A shell's Secrets role

A shell started with a role (docs/sandbox.md "Shells") carries a badge on its
own tab: key glyph, the role name in the role's colour, and `· N` once the
role blocked something. Amber when gh sent its own token (an rc file exported
`GH_TOKEN` after Termic did, and the shell's pane shows a dismissible banner
with a Copy a fix), red on anything else suspicious. A plain shell draws none
of it. The status bar is the agent's and never shows a shell's role.

The badge is a button: it opens the Cage activity panel pre-filtered to
this shell, where its blocks Allow onto the role only (a shell has no task
allows) and Pause holds that shell's broker. Its role changes from the tab's
"Restart with secrets" menu. Counts are polled only for the shell someone can see (the active tab
of the active task), once per shell however
many surfaces read them (`lib/shellCounts.ts`, 2s, notify on change only).

Starting one: ⌘T's default list is unchanged (1 is Terminal, then the
agents), and its Terminal row carries "with secrets →". → there (or a click
on it) swaps the list for the roles, numbered from 1, each with the bound
hosts, the secret count, and for a gh login the note that the shell could
still read it from the Keychain; ←, Backspace or Esc goes back. Typing a role
name in the main list also finds "Terminal as <role>". Role rows never sit in
the default list, because people pick agents by number. Switching one: "Restart with secrets ▸"
on the tab's menu, which lists the other roles and No secrets.

## Confirms for recoverable actions

`ConfirmDialog` (`askConfirm`) renders an optional second checkbox when the
request passes `dontAskAgain: true`. It reads **"Show this every time" and
starts ticked**: unticking is the deliberate act, and the box then matches the
Settings toggle it writes rather than inverting it. The result still comes back
as `dontAskAgain` (true = the user opted out), so callers persist on
`confirmed && dontAskAgain` and never on dismissal alone: the dialog reports
the checkbox state at dismissal, so a backed-out action would otherwise disable
every future confirmation.

Two flows use it, both writing a Settings › Tasks toggle:
`confirmBeforeArchiveTask` (`src/lib/archiveTask.ts`) and
`confirmBeforeCloseAgentTab` (`src/lib/closeTab.ts`). When the confirm is off,
the action still reports itself with a toast that names the way back (History
for an archive, the `+` menu's Resume submenu for a closed tab), because the
dialog was the only other feedback that anything happened.

Copy follows what is actually recoverable, and only a genuinely one-way action
gets `destructive: true` (the red button). An archive keeps the task in History
and the branch in git; a secondary tab comes back from Resume. A **pane** tab
is never snapshotted into `closedTabs`, so that one is one-way and says so. Red
buttons everywhere teach people to ignore red buttons.

The main agent tab has TWO answers, and the dialog picks between them rather
than always claiming the first:

- **This close empties the task's main strip.** The task sleeps, and waking it
  restores the tab from `persisted_tabs` with its session. "The session resumes
  when you reopen the task" is literally true, and no `closedTabs` entry is
  taken (it would be a duplicate way back).
- **Another main tab is still open** (a shell, a Run tab, a diff). The task
  never sleeps, so nothing ever wakes it, and `ensureDefaultTab` bails on any
  task that owns main tabs. The durable record stays on disk, perfect and
  unreachable. So this close DOES take a `closedTabs` entry, keyed to the tab's
  own id and carrying `is_default`, and the copy points at the Resume list like
  a secondary tab's does. Resuming reuses that id, which re-attaches to the
  existing durable record instead of adding a second one aimed at the same
  session.

The split matters most in a main checkout, where there is no cwd resume to
paper over a lost session id: a replacement agent from `+` there comes back
with nothing at all. See docs/gotchas.md, "A durable tab is only restored by a
WAKE".

A **scratchpad** (GH #244) gets its own three-outcome prompt instead
(`ScratchCloseDialog`, Save… / Discard / Cancel, dismissal = Cancel), because
it has never been written anywhere the user chose and there is no file to go
back to. That prompt runs **once per pad, including inside a bulk close**
("Close others", "Close to the right"): folding several pads into the one
counting confirm would mean a single click deciding the fate of several notes.
Cancel there spares that pad and lets the rest of the set close, the only
reading that survives the fact that the tabs before it are already gone.
`confirmBulkClose` therefore counts dirty FILES and live agents only, and a set
of nothing but pads skips it entirely rather than stacking two dialogs on one
decision.

A pad an AGENT creates or writes (`termic scratchpad`, MCP `scratchpad_*`)
while it is not on screen in a focused window gets `ScratchTab.unseen`: a
hollow ring in the done colour on its tab, in place of the grey dirty dot a
pad always carries (a pad is dirty for its whole life, so that dot says
nothing). Showing the tab clears it, by click or by `useSeenWhenWatched` when
you come back to a window where it is already in front. It is its own field,
not `unread`, because `unread` is agent news: the OS notifier and the
sidebar's work badges read it, and a pad edit must reach neither. The user's
own typing goes through the editor, never through `padHandler`, so it never
marks. A pad with no open tab has nowhere to show the mark.

## Close vs Quit (windowless mode)

Standard macOS app semantics, added as a prerequisite for the CLI's windowless daemon mode:

- **Close** (red button; ⌘W is "close active tab", not the window) → routed by the `close_action` setting. `CloseRequested` is ALWAYS prevented first, then Rust decides:
  - unset / `"ask"` (default) → emits `termic://close-requested`; `CloseDialog` asks **Keep in Menu Bar** / **Quit Termic**, with "Don't ask again" writing the choice back to `close_action`.
  - `"menubar"` → straight to windowless, agents keep running.
  - `"quit"` → teardown.

  Anything unrecognised falls back to **ask**, never to quit (`close_action_from`, unit-tested): a corrupt or hand-edited settings file must not be able to start killing agents.

  Settings › General exposes all three as a select. It has to include "Ask me each time", because ticking "Don't ask again" in the prompt is otherwise a one-way door.

  `CloseDialog` is deliberately NOT built on `ConfirmDialog`, which folds dismissal into cancel — whichever action sat on cancel would also fire on Escape. It has three outcomes instead, and **dismissal cancels the close entirely** (window stays as it was), so Esc can neither quit nor be the only route to quitting.
- **Quit** (⌘Q or the menu-bar item) → the only teardown path: `RunEvent::Exit` → `cleanup_children` SIGKILLs every script group and stops every PTY the way archive does (`graceful_then_kill`: SIGTERM, up to `STOP_GRACE` 1.5s for it to exit, then SIGKILL), so an agent saves and shuts down instead of dying mid-write. Claude 2.1 takes ~0.8s. It **asks first when quitting would interrupt work**, the way a terminal asks before closing a window with a job running.

  The bar is "you are about to lose work", not "something is running". No live AGENT pty, no prompt, which is the common case of a window full of finished tasks. Live but idle agents get no prompt either: quitting an idle agent loses a process that was doing nothing. A **working** agent, or a **queued message** that would die unsent, gets one. `quit_warning` in `lib.rs` is that rule as a pure function, and the cases that matter are the ones where it stays quiet.

  "Is it busy" comes from the work-state snapshot the WEBVIEW pushes (the same cache the CLI's `wait` reads). When that is missing or stale, the prompt still fires and says it cannot tell: there are processes about to be SIGKILLed and no evidence they are idle, and "I cannot tell" must not resolve silently in favour of destroying the work.

  The alert is NATIVE, not a webview dialog, because the menu-bar Quit happens in windowless mode where there is no window to render one in. It is the only Rust-side `tauri_plugin_dialog` caller, so its copy is English like every other Rust-side message.

  All three user-initiated quits funnel through `confirm_quit_or_exit`: ⌘Q arrives as `ExitRequested` with no code, while the menu-bar Quit and the close prompt's Quit call `app.exit(0)` and so arrive WITH one, indistinguishable from the exit the confirm itself requests. One entry point is what stops the check applying to only one of the three.
- **Dock icon** click on a windowless app reopens it (`RunEvent::Reopen`). Unhandled before, but moot then: closing the window quit the app outright, so there was nothing to reopen.

This is a deliberate behavior CHANGE, not a bug fix. Previously closing the last window quit Termic and killed every running agent (tao destroys the window → Tauri fires `ExitRequested` → unprevented → exit). The teardown comment in `lib.rs` claimed the app survived a last-window close; that was wrong, verified empirically.
- **Menu-bar item** opens a menu on click (either button): **Show Termic** / separator / **Quit Termic**. No bare left-click "show" shortcut — that would leave Quit reachable only by right-click, which is undiscoverable for the one action that stops your agents. The separator keeps Quit off the muscle-memory path. It has no setting, deliberately. Its presence IS the signal "Termic is running without a window": shown when the window goes away, hidden on restore. A preference would only control whether it also sits there during a normal windowed session, which adds chrome and says nothing. `enter_windowless` refuses to drop the dock icon (`Accessory`) unless the item actually came up, so the app always has a way back.
- **Over another app's full-screen Space** the menu would open out of sight while Termic runs regular (with a Dock icon). `tray_space.rs` catches that opening, holds the accessory policy, and presents the menu again 300 ms later, so over a full-screen app the menu opens a beat late and the Dock icon is gone while it is open. On an ordinary desktop (macOS 14 and later, where the desktop picture can be seen) nothing is held and the menu opens at once. See [gotchas.md](gotchas.md) "The menu-bar menu opens out of sight over a full-screen app".
- `termic`'s auto-launch passes `--headless`, which boots straight into windowless: no window, no dock icon. An instance that has never shown a window stays `ActivationPolicy::Accessory`; once the user has seen one, the dock icon persists for the process lifetime (Mail/Messages behavior).

The webview stays ALIVE while windowless — it owns PTY lifetime and every work-state signal, so tearing it down would kill the agents. It is not suspended (WebKit only clamps timers to 1 Hz). What windowless mode DOES have to do is collapse the task panes to zero geometry, or xterm keeps drawing for an invisible window: see docs/performance.md bear trap 2b and `src/lib/windowlessMode.ts`.

## Right-panel tabs (All files / Git)

**Git** is one tab with three sub-tabs, because they are three questions about
one repo rather than three places:

- **Commit** — what you can stage right now (Fork-style staging, the only one
  of the three you ACT in: stage, discard, commit, push).
- **Compare** — what this branch adds up to next to another ref (issue #208):
  one list of every path that differs between a chosen ref and the working
  tree, committed and uncommitted alike, because an agent that split a feature
  over six commits leaves nothing in the staging view to read. Its own bar
  (`<base> → <branch>`) WRAPS to a second row rather than truncating: two long
  names is the normal case, and on one row flexbox splits the deficit in
  proportion to length, which crushed the shorter ref to a single character.
- **History** — the commit graph (issue #199), full height.

### Two readings of one changed file

A row in Commit or Compare opens the file's DIFF on a plain click, and the
file ITSELF three ways: a button on the row (left of the eye), the row's
context menu ("Open file"), or an ⌥-click. Both readings select the row, so
switching between them never loses your place in the list.

The row button is not redundant with the other two. A context item and a
modifier are both invisible at rest, so the feature did not exist for anyone
who did not already know it was there: the first person to use it went
looking for an icon beside the eye and found nothing. Order on the row is
open, then viewed, then stage: navigate, judge, act. It carries the same
quiet-until-hover treatment the eye has, so the resting row is no busier.

The diff is the right default and stays it: this panel exists to show what
changed. But it is the wrong reader often enough to need an escape hatch. A
file added in one commit renders as an unbroken wall of `+`, which is the
worst possible way to read a spec somebody just wrote, and a markdown file in
a diff loses its rendered preview entirely. Opening the file goes through the
same `openPreviewTab` the file tree uses, so a file opened from a change row
and the same file opened from the tree are ONE tab, and a markdown file
arrives in whatever view you last read one in (`markdownDefaultView`).

Both surfaces hide it on a DELETION, following the eye: there is no
working-tree file to open, and an editor on a path that is gone is not a
reading of anything. That is the ONLY condition. A repo_root member's files
open like any other group's, because `task_file_read` resolves a
`<dir_name>/…` path inside that member's own checkout even when the checkout
sits outside the wrapper subtree. `DiffPane`'s own "Open" button is the third way in, for
when you are already looking at the diff.

Order of the chrome above them, outermost first: repo pills (multi-repo tasks),
then the branch bar, then the sub-tabs. Which repo you are looking at is what
the branch and all three sub-tabs are ABOUT, so it cannot sit inside them.

One box serves all three, on the branch row. The chip is not "one short
control" the way that row was first written: branch names are routinely long
enough to fill it, and since the box is a flex-basis-0 item it absorbed none of
the shrink and collapsed to its own padding. The box holds a 30% floor and the
chip a matching cap, so a name truncates instead of taking the row. In Commit and Compare it filters the file list. In History it is a
MESSAGE SEARCH run by git (`--grep`, literal and case-insensitive, subject and
body) over the whole scope rather than over the rows on screen: "does this
branch have a commit about X" is a question about the history, and answering it
from the loaded page would make it a question about how far you had scrolled.
Debounced at 250ms, so it is one `git log` per pause. It narrows whatever scope
is active rather than replacing it, so a search under All searches every ref.

The sub-tab row keeps only what belongs to the active view: the view-mode menu
for Commit and Compare, the ref picker for History.

History's picker has two independent axes. WHICH refs to walk (Auto = the
checked-out branch, All = every ref, or any number of named ones) and HOW MUCH
of the topology: **First parent only** collapses a merged side branch into the
merge commit that brought it in. Without it, picking one branch still draws a
lane per merged branch, because those commits genuinely are its ancestors,
which reads as "why am I seeing other branches when I picked main".

The graph used to be a collapsible section at the foot of the staging view,
sharing the body by a draggable ratio. It is the one view here that wants
vertical space and was getting whatever two file lists left over, so it became
a sub-tab and the collapse flag, the ratio, the divider and their localStorage
keys went with it.

## File search in All files

A search field sits above the All files tree
(`src/components/task/FileSearch.tsx`, marks in `src/lib/fileSearch.ts`,
applied by `FileTree.tsx`). Each decision below is written down with its
reason, to be revisited:

- **Always visible, not behind an icon.** The panel header is already full
  (tabs, scratchpad, refresh), and a search hidden behind a toggle is one
  nobody finds. Cost: one row of height, always.
- **Same list as ⌘P, a stricter matcher.** `taskListFilesForFinder`
  (`git ls-files` tracked + untracked, minus the exclude globs), so nothing
  new runs in Rust. Consequence: gitignored paths the tree does show
  (`node_modules`, `dist`) are never marked, and a project that is not a git
  repo marks nothing. A disk walk would fix both; it would also need its own
  limits. ⌘P's `fuzzyMatch` is not used: its fallback scatters a term's
  letters over the whole path, so "readme" would mark
  `src/store/usageUnknownDismissed.ts` for r(src) e(store) a-D-m-e. In ⌘P that
  scatter ranks at the bottom and nobody sees it; the tree weighs every hit
  the same, so it would look like a real one. The tree uses `matchPath`
  (`src/lib/nameMatch.ts`): a term matches a name as a case-insensitive
  substring, or as an abbreviation over word starts (camelCase / PascalCase
  humps, and after `-` `_` `.` `/` or a letter/digit change; each piece a
  prefix of a word, in order, words may be skipped: "uud", "usUnDis" and
  "uDis" all find `usageUnknownDismissed`). Nothing else, so a typo finds
  nothing; ⌘P keeps its forgiving matcher. Space-separated terms must each
  match a segment of the path and at least one must match the entry's own
  name, in any order ("task right" finds `task/RightPanel.tsx`).
- **The tree stays, no result list.** A flat ranked list loses where a file
  lives, which is half of what a tree search is for. Nothing is hidden: on
  every level, entries with hits move up (folders holding a hit below them,
  and entries whose own name matches), the rest follows in the listing's own
  order.
- **Folder state is untouched.** A folder holding hits is marked, never
  opened; open it and the same ordering applies inside. A search does not
  read any listing the tree has not already read: folder hits are derived
  from the file paths, so a closed folder can be marked without loading it.
- **Two marks.** A direct hit (a term matches the entry's own name, so
  "issues" marks the `issues` folder, not every file in it) gets a 16%
  accent tint, an accent bar on its left edge and the matched letters in
  accent (`Highlighted`). A folder holding hits gets an 8% tint
  and its name at full strength. 5% was measurably there and invisible on the
  dark themes. The active file's selection wins over both.
- **No colour transition on rows while a search is on.** The marks are a
  state-flipped background, which `transition-colors` froze at transparent
  in WKWebView (see [gotchas.md](gotchas.md) "transition-colors freezes"; the
  spec asserts the painted colour both ways). The hover fade comes back when
  the field is empty.
- **Computed once per query**, not per row: `searchMarks` builds a map of
  hits and a set of folders, and the tree reads it through a React context
  whose value only changes with the query or the list. An empty field is a
  `null` context and `orderForSearch` hands back the same array, so an idle
  tree neither re-renders nor allocates because of the search.
- **Matched when typing pauses, not per keystroke.** One pass over a
  60k-file repo took 100 to 130 ms, spiking past a second, and running it
  on every key made the field itself lag. The marks follow the query once
  it has been still for `SEARCH_SETTLE_MS` (120 ms, `src/lib/fileSearch.ts`);
  the field updates at once. A debounce rather than `useDeferredValue`: a
  deferred render still runs the whole synchronous pass and only lets React
  drop it afterwards, so on the slow repo every key still paid for one.
  Clearing does not wait (Esc puts the tree back at once), Enter typed
  before the pause matches what is in the field now, and the folder set
  derived from the list is computed once per list read, not per query.
  Pinned by `src/components/task/FileSearch.test.ts`.
- **The list is read when a search starts and on every tree reload while
  one is open**, never while idle: the panel is open all day.
- **Enter keeps the best-scoring file hit open**, as ⌘P would. Clicks in the
  tree behave as always (preview, double-click keeps). The first Esc clears
  the query and the tree goes back to its own order; the second leaves the
  field. A query that marks nothing says so under the field.
- **A query belongs to its task**: switching tasks clears it.
- **No shortcut to focus the field yet.** ⌘P already opens the finder
  dialog; a second binding for the same search was left out until it is
  missed.

## Filter field in the branch menus

The Git panel's branch chip menu and Compare's "Compare against" picker
open with a filter field as their first row (`DropdownSearch` in
`src/components/ui/Dropdown.tsx`), because a repo with a few dozen task
branches made both lists a scroll hunt. Decisions:

- **A strict matcher, not ⌘P's** (`filterNames` / `matchAllTerms` in
  `src/lib/nameMatch.ts`), over the whole ref (`backup/feature_login_2026`):
  a case-insensitive substring, or an abbreviation over word starts
  (camelCase humps, and after `-` `_` `.` `/` or a letter/digit change; each
  piece a prefix of a word, in order, words may be skipped). Every
  space-separated term must match. A filtered menu shows every hit with
  equal weight, so ⌘P's fallback of scattering a term's letters over the
  whole name would let through refs that only look matched.
- **Filter, do not reorder.** The lists keep their own order; matched
  letters are highlighted in accent.
- **The field has the keys.** It takes focus when the menu opens, and it
  stops the keys so Radix's typeahead cannot jump to an item. A letter typed
  while the pointer has focused an item is sent back to the field. ↓ and
  Enter move into the list (Enter does not pick: switching a branch stashes,
  so it takes a second, deliberate Enter). Esc closes the menu, as Radix's
  document-level Escape handler runs before the field sees the key.
- **The branch chip's update actions step aside while a query is typed**,
  so the matches sit right under the field. Clear it and they return.
- **A reopened menu starts unfiltered.**

## Pinned entries in the file tree

A pinned folder or file is MOVED to the top of the All files tree as an
ordinary tree node: same row, same expand-in-place, the pin glyph on, labelled
with its whole task-relative path so a nested pin says where it lives, and no
longer listed in its parent's place (one row per entry; the first cut copied
it and the tree showed every pin twice). There
is no Pinned section, no fold state and no jump: the first design was a
collapsible band of reveal links over the root listing, and a row that has to
scroll you somewhere else is not quick access to the thing itself. The node
is resolved from its parent's listing (read on demand), so a pinned file is a
file; until that read lands, or once the entry is gone, a folder-shaped
placeholder stands in. Expanding a pinned folder expands the same path in the
normal tree, because the expanded set is keyed by path, which is the right
answer: it IS the same folder.

Pinning is the context menu's "Pin", on any row. A PINNED row carries a
faint pin glyph at its right edge: the passive indicator, and clicking it
unpins without expanding (every handler on it stops propagation, `pointerdown`
included, or the row's drag-to-type eats the click before it happens). An
unpinned row shows no glyph, hovered or not: a version drew one on every folder
the pointer crossed as an invitation, and a pin appearing on each hovered row
read as clutter.

Pins are PROJECT state, not task state (`src/store/pinnedFolders.ts`, one
localStorage key, profile-scoped like every project-id-keyed record): tasks
are worktrees of one project, and the task-relative path of the folder you
care about is stable across them, so a pin made in any task serves all of
them. Renaming a folder remaps its pin (and every pin beneath it) in place;
deleting one KEEPS the pin on purpose, because the common delete is a build
output dir that comes straight back, and a pinned row for a missing folder
reveal-no-ops quietly, the same as revealing a deleted file from a breadcrumb.
Pins die only with their project, in the same `loadAll` housekeeping pass that
prunes fileViewed by task liveness.

## Right-panel footer (Setup / Run / Terminal)

Three tabs. Setup + Run stream via `useScriptRuns`. Terminal is opt-in: click `+` → `useApp.enableFooterTerm(wsId)` → AuxTerminal mounts. RunToolbar: Open (expands `project.preview_url` with `$TERMIC_PORT`/`$CONDUCTOR_PORT`/`$PORT`/`$TERMIC_WORKSPACE_NAME` + any frozen extra named port, GH #196) + Run/Stop (SIGTERMs process group). Default: tab=Run, expanded.

A running command with its own `preview_url` (#479) shows its port on its Run tab's pill, and joins the toolbar's Globe: one running page opens directly, several open a menu. `RunPane` resolves the URL into `runTab.previewUrl` from the current config, so a restored tab and an edited URL both end up right.

`task_archive` sweeps `RUNNING_SCRIPTS` and SIGTERMs each before teardown.

## Markdown preview

**GitHub's typography, the theme's colours.** `.markdown-body` in `index.css`
ports Primer's markdown stylesheet: 16px block spacing, GitHub's heading
scale, 85% monospace code with a 6px radius, zebra table rows. Headings and
code are `em`, so they follow the base size. Colours map onto theme tokens
(links use `--color-palette-blue`), so the document sits on the app surface
under every theme.

**Reader layout: a measure in characters, wide content allowed out.** The
type and widths are reader settings (`ReaderSettings` in
`lib/markdown/reader.ts`, the `reader` prop on `MarkdownPreview`), applied
as CSS variables (`--md-size`, `--md-leading`, `--md-font`, `--md-measure`,
`--md-measure-min`, `--md-wide-max`) plus an `md-ln-*` class on the host, so
a change restyles without a re-parse or a document rebuild. Defaults: 16px,
1.6, the system sans, text and wide content at the full pane.

The measure defaults to Full, not Readable (72ch), by the maintainer's call:
the preview mostly shows plans and specs read beside an agent, and a 72ch
column centered in a wide pane left most of it empty. Readable stays one
click away in Aa. The typography consensus below is why Readable is 72ch:
the reading-measure consensus is 45-75 characters
(Bringhurst ~66, Baymard 50-75, WCAG 1.4.8 at most 80), line height
1.4-1.6 (WCAG 1.4.8 asks for at least 1.5), left-aligned rather than
justified. Serif versus sans on screen has no settled answer, which is why
the font is a reader choice. The old preview was 14px across a 980px
column, ~130-140 characters a line. Justify, letter and word spacing and
per-file overrides were left out on purpose. Line numbers are per BLOCK,
never per visual line: every tool that maps rendered markdown back to
source does it per block (VS Code's `data-line`, GitHub's rich diff), and
a visual line number means nothing once the width or font changes.

- The column is the whole pane, and every TOP-LEVEL block is capped at the
  measure and centered (`.markdown-body > *`, `margin-inline: auto`). The
  measure is in `ch` because a readable line is a character count, not a
  pixel width; 980px at 14px and at 19px are different lines. Any rule that
  sets a top-level block's inline margin (the blockquote's) would undo the
  centering, so those carry a `> blockquote` override.
- The three width variables are registered with `@property` as lengths, so
  `ch` resolves once on `.markdown-body`, in the body font. Unregistered, a
  custom property is substituted as text and `72ch` re-resolves on each child
  in ITS font: a 2em `h1` got a measure twice the paragraph's.
- The left padding is the line-number gutter's room; `md-ln-off` gives it
  back.
- Wide content breaks out (the `breakout` extension, docs/markdown.md): a
  top-level table, code block, mermaid diagram or image-only paragraph sits
  in a `.md-wide` wrapper with `width: max-content; min-width:
  var(--md-measure-min); max-width: var(--md-wide-max); margin-inline:
  auto`. Content is left-aligned inside, so a table narrower than the
  measure lines up with the prose's left edge, and a wider one grows
  symmetrically up to the cap, then scrolls inside its own box (pre and
  table are their own scroll boxes), never the page. The wrapper stays
  `overflow: visible`: the commented-block stripe hangs outside the inner
  block's left edge and a scrolling wrapper would clip it. A mermaid
  wrapper (`md-wide-fill`) takes the whole cap, since an SVG has no
  max-content width to size it by. Find scrolls a sideways-scrolled box to
  its current match before scrolling the pane.

**Line numbers per block, in a gutter that never runs on scroll.**
`useLineGutter` (`components/task/markdown/lineGutter.ts`), mode from
`reader.lineNumbers`: Hover (default) numbers the innermost stamped block
under the pointer (the list item, not the list; the table row), Always
numbers every leaf block, Off draws nothing. A number is the block's first
source line beside its first rendered line; hovering it opens the range
(`337-342`) and its actions to its right, and a click copies `path:337-342`
(`refPath`, the task-relative file, else the bare range) with the copy toast.
The document's padding, the gaps between blocks and a list's own box keep
the current block, so the pointer can travel from a block to its number
without losing it. Numbers are per block on purpose: a per-visual-line
number means nothing once the width or font changes.

- One overlay layer (`.md-gl-layer`) beside the host, outside the document,
  so find, copy and the innerHTML rebuild never see it. It sits at the
  scroller's content origin and the labels scroll with the document: there
  is NO scroll listener.
- Positions are computed on a rebuild, a ResizeObserver hit on the host
  (late images, mermaid, the pane, a reader setting reflowing the text), a
  reader setting change and a `<details>` toggle, coalesced into one frame,
  every read before any write. Hover measures one block when the hovered
  block changes; in Always mode a hover only flips a class.
- A number's buttons (copy, and on an editable preview the pencil, which
  opens the block editor on that block, the table for a row) are built the
  first time the pointer reaches it, not per paint: Always mode has a label
  per leaf block and repaints on every rebuild. There is no caller-supplied
  action list; the pencil is `useLineGutter`'s `onEdit`, which
  `MarkdownPreview` passes whenever its `edit` target can edit.

**Review menu (`Aa`).** `ReviewMenu` (`components/task/markdown/ReviewMenu.tsx`)
on the markdown tab's preview toolbar, after the line chip and the outline
button, left of Editor / Preview / Split; a Radix popover (`ui/Popover`),
so Esc and a click outside close it. Disabled, with the outline button, in
Editor-only view. Every control is a global pref ("Applies to every
markdown preview"), and all four keys sync (`prefsRegistry.ts`):

- `markdownReader` (one JSON key, the whole `ReaderSettings`): Layout:
  Text width Narrow 60ch / Readable 72ch (default) / Wide 100ch / Full;
  Tables, code Text (the measure) / Wide (120ch, never under the measure) /
  Full pane (default). Type: Size 12-24px stepper (16), Font Sans (default)
  / Serif / Mono, each option drawn in its own face, Line spacing Compact
  1.4 / Normal 1.6 / Relaxed 1.8. Review: Line numbers Off / Hover
  (default) / Always. Loaded values go through `parseReaderSettings`
  (unknown value -> its default, size clamped), and the setter bails when
  nothing changed (performance.md bear trap 8), so a selector on it is
  stable. MarkdownPane, DiffPane and DirListingPane each subscribe to that
  one object; the Changelog dialog keeps its own fixed settings.
- `markdownOutline` (off): the outline, below, in Preview view.
  `markdownOutlineSplit` (off) is the same switch for Split view, kept
  apart because beside the editor the pane is half as wide and the rail
  would take a column of it. The toolbar button and the menu's switch act
  on whichever the current view reads (`useOutline(split)` in
  ReviewMenu.tsx).
- `markdownSavePreviewEdits` (on): the save policy, docs/markdown.md
  "Edits". Read when an edit lands, so it is no subscription at all.
- Reset to defaults puts all four back.

No `⌘+` / `⌘-` / `⌘0` for the preview: those are the app's zoom
(`zoom-in` / `zoom-out` / `zoom-reset`). The stepper is the way.

**Outline.** `OutlineRail` (`components/task/markdown/Outline.tsx`), a 232px
rail at the preview's left, inside the preview pane, in a markdown tab
only (the `outline` prop on `MarkdownPreview`; diff, listing and Changelog
previews never show it). Toggled by the toolbar's list-tree button or the
menu's switch, the same pref. It lists h1-h3 from `DocModel.headings` (the
parse's own list, not a DOM walk), h1 bold and h3 indented, each with its
source line faint on the right. A click scrolls that heading to the top,
found by its trusted `data-src-line` stamp, so duplicate titles and a
document's raw-HTML headings cannot be confused with it. In split view the
rail narrows the preview, which the scroll sync's ResizeObserver already
treats as a reflow; sync is vertical only.

- Current section: the last heading at or above 80px from the top, the last
  one once scrolled to the bottom. Heading offsets are cached and measured
  on a rebuild, a ResizeObserver hit on the document or the scroller (a
  reader setting reflowing, late images, the pane) and a `<details>`
  toggle, one frame each. The scroll handler is rAF-throttled and reads
  `scrollTop` only: no layout reads on scroll.
- The preview hands the rail each rebuild's headings through a callback,
  and the list re-renders only when they changed, so typing in a paragraph
  re-renders neither the rail nor the preview.

**A selection's lines on the toolbar.** Selecting in the preview puts
`L337-342` on the preview toolbar (`LineChip` in `MarkdownPane`, through
`SourcePreviewShell`'s `actions`); a click copies `path:337-342`. The range
is the one a comment on that selection would get (`selectionLines`, then
`narrowSelection`), reported by `MarkdownPreview`'s `onSelectionLines` only
when it changes. The chip holds the range in its own state and the pane
only "is there one", so dragging a selection across lines re-renders the
chip, not the pane and its editor. Comment cards already carry their range
in `.tc-comment-loc`.

**Go to line** (`preview-go-to-line`, ⌘G, docs/shortcuts.md; while find is
open, ⌘G / ⇧⌘G step through its matches instead). An input in
find's slot (`GoToLineBar` in `components/task/markdown/GoToLine.tsx`;
opening one closes the other); Enter lands on the innermost laid-out block
holding the line, or the next block from a blank line, scrolls it to 30%
down the pane and flashes it (`.md-flash`, a still outline under reduced
motion). A line past the end of the file is reported in the bar, which
stays open.

**Selectable, and copies as clean rich text.** The host carries
`data-selectable` (the chrome is `user-select: none`). ⌘C is handled by
`lib/markdownCopy.ts`, not WebKit: WebKit inlines every computed style, so a
paste into a light surface arrived as near-white text in Inter. The handler
writes `text/html` with the document's structure only (links, emphasis,
lists, tables, headings, code), re-wrapping a partial selection in its
list / table / `<pre><code>` so bullets and code blocks survive, and drops
what a paste target cannot resolve: relative links become their text, local
`data:` images are left out. `text/plain` is the selection's text.

**External files preview too.** An absolute-path `.md` (the read-only
external tab from a ⌘-click) gets the same source / split / preview shell.
`MarkdownCtx.external` switches link resolution to the file's own directory
(`resolveExternalHref`): a target inside the task opens as an ordinary tab,
anything else as another external tab. Relative images are not loaded, see
docs/sandbox.md "Known gap".

**Every block knows its source lines.** The `srcLines` extension's core rule
(`src/lib/markdown/extensions/srcLines.ts`, pipeline in docs/markdown.md)
stamps `data-src-line` / `data-src-end` (1-based, inclusive, trailing blank
lines trimmed) on each rendered block; a fence carries them on its `<pre>`.
Raw HTML in a document passes through with whatever `data-src-*` it wrote,
and those values decide which lines a comment quotes to the agent, so ours
carry a per-load nonce and `claim()` (`lib/markdown/trust.ts`) unwraps ours
and drops the rest. It runs on everything that enters the preview, the
render and each mermaid SVG (mermaid sanitizes its labels itself and keeps
`data-*`). Two
features read them:

- **Split-view scroll sync** (`useScrollSync` in `components/task/markdownScrollSync.ts`).
  Either pane drives the other: the blocks give (line, y) anchors and
  positions between them are interpolated, so a tall image or long paragraph
  scrolls smoothly. Anchors are cached until a re-render or a ResizeObserver
  hit (late images, mermaid). The echo of a programmatic `scrollTop` write is
  recognised by the value it lands on, not a time window (a busy frame
  delivers it late), which is what stops the two panes feeding each other. A
  pane with no box never drives. The pane that was already on screen leads
  when split opens, and the first sync waits for the ResizeObserver's initial
  delivery so the editor's `attachHiddenScrollRestore` cannot undo it. A
  rebuild re-aligns to the editor.
- **Comments on rendered text** (`usePreviewComments` in
  `previewComments.ts`). Selecting in the preview raises a "＋ Comment" pill;
  the comment lands in the same `reviewComments` store as an editor comment.
  The quote is ALWAYS the selection: it is what the user pointed at, and
  quoting the whole block (the old fallback whenever the selection was not
  verbatim source) turned "this phrase" into "this paragraph". The line range
  starts as the innermost stamped block at each end of the selection and is
  narrowed by `narrowSelection()` to the lines the selection spans in the
  source, matched with every whitespace run elastic (most markdown is
  hard-wrapped, and the rendering joins those lines with a space). When the
  selection is not in the source as typed (inline markdown, an entity), the
  locator stays the block's lines. In the preview the quoted text itself is
  wrapped in `<mark class="tc-md-quote">` (a `<mark>`, not the CSS Custom
  Highlight API, see docs/gotchas.md), the open composer's included; only
  when that text cannot be found in the rendering (an editor comment quoting
  `**markdown**`) are the blocks marked instead. Because it is the same comment, it
  shows beside its source in the editor too, and the editor's anchors keep it
  on its code through edits. The composer and card are the editor's own
  (`commentBoxes.ts`, framework-free DOM, styled by `.tc-comment-*` in
  index.css), placed in slot divs that `placeSlots()` keeps after the
  top-level block holding the innermost blocks the range touches (those are
  what the quote is searched in, and the fallback marks, so a comment on one
  list item marks that item, and
  markdown inside an unstamped `<div align="center">` still counts). It moves
  only slots that are out of place: moving a node detaches it, and a detached
  composer textarea loses focus (the innerHTML rebuild detaches them all, so
  `rebuild()` puts the caret back). Slots and commented blocks are marked
  with `data-tc-slot` (`SLOT_ATTR`) / `data-tc-commented`, which the
  sanitizer and `claimDocument()` strip from documents (with any `tc-*`
  class, so a README cannot draw a fake card either); find, ⌘C
  and `unmarkFind`'s normalize all leave the cards out. Task files only
  (`commentFile`); whole-file comments have no block and stay in the editor.

**Word wrap** (`prefs.editorWordWrap`, off by default) lives in Settings >
Appearance and the palette's "Toggle word wrap". No toolbar control, by
choice. It is its own compartment in `EditorPane`, reconfigured in place.

## HTML preview

`.html` / `.htm` files, in the task or external, get the same source /
split / preview shell (`HtmlPane.tsx`), opening on the preview
(`prefs.htmlDefaultView`, its own pref like SVG's, since a report is
something you open to read). The page renders in a sandboxed iframe on
`--color-html-canvas`, white in every theme: a document that sets no
background expects a browser's page, and its default black text on the
app's dark surface is unreadable. Security and the measurements behind it
are in docs/sandbox.md, "HTML preview: the iframe is the boundary".

What a v1 deliberately does not do, and why:

- **No JavaScript.** A Chart.js or D3 chart drawn at runtime renders blank;
  inline SVG renders. Allowing scripts is not a flag flip (sandbox.md).
- **Links do nothing** except in-page `#anchors`. Leaving the frame is
  blocked by the sandbox and `frame-src 'none'`. Relative images and
  stylesheets do not load.
- **Shortcuts stop while the frame has focus.** termic's shortcuts are
  `keydown` listeners on the main window, and key events inside a
  cross-origin frame never reach it. Opening a file never puts focus there (the
  iframe has no `tabindex`, so `SourcePreviewShell` focuses the wrapper);
  clicking into the page to select text does, until you click back out.
  Wheel scrolling does not.
- **⌘F does not search the page**: the app cannot read an opaque frame.
- **Scroll resets on every change.** A new srcdoc is a new document, and
  the parent cannot read the frame's position to restore it. In split view
  that is every debounced edit; in preview it is an agent's rewrite. A
  hidden tab keeps its place (`display:none` does not unload a frame).
- **Over 2 MB or not UTF-8**, the editor cannot load the file, so the
  preview has nothing to render and says so after 1.5s.

## Find in a diff

Both sides of a diff tab carry the editor's own find bar (CodeMirror's
`search({ top: true })` plus `searchKeymap`, `DiffPane.tsx`): ⌘F opens it
in the side that has focus, Enter / ⇧Enter step through the matches, Esc
closes it. In side-by-side each side has its own bar, so a query on the
old side finds only what the old file had. Unchanged runs folded into
"N unchanged lines" are not searched while folded, the same as any
CodeMirror fold.

It only works because the diff's editors are locked with
`EditorState.readOnly` alone. They used to add `EditorView.editable.of(false)`
as well, and an uneditable content DOM can never take focus, so no
CodeMirror keymap in the diff ever ran (the trap in docs/gotchas.md, the
`.claude/` bullet). A click now leaves a caret in the diff. Typing changes
nothing on a read-only side; where the right side is the file on disk it
is editable (next section), and there the bar's Replace works too.

## Editing in a diff (the right side)

The right side of a diff is editable when it IS the file on disk, so a typo
spotted while reviewing is fixed where it was seen. Which scopes qualify
follows `task_file_diff_sides_for_task` (lib.rs) and is pinned in one place,
`rightIsDisk` in `DiffPane.tsx`:

| Scope | Right side | Editable |
| --- | --- | --- |
| none (HEAD vs worktree) | the file | yes |
| `unstaged` (index vs worktree) | the file | yes |
| `base:<sha>` (Compare) | the file | yes |
| `staged` (HEAD vs index) | the index | no, chip says why |
| `commit:<sha>` (History) | a blob | no, chip says why |

The left side is never editable. A deleted file has no right side; a new
file's single editor is editable (Source view; the Preview renders the buffer
as it stands). Typing re-diffs live in both modes, because MergeView and
`unifiedMergeView` recompute their chunks on every document change.

- **⌘S** writes through `task_file_write`, the editor's IPC, and only from the
  right side (the left side lets the key fall through). The tab carries the
  same dirty dot an editor tab does, and every close path asks the same
  question (`lib/closeTab.ts`, single and bulk).
- **Unified ⇄ Side keeps the edits.** Switching modes, the theme or the font
  size rebuilds the view from a fresh read; the pane rebuilds it from the
  unsaved buffer instead (`bufRef`), and a disk that moved meanwhile raises
  the stale banner rather than replacing the text. That holds when the
  file is gone or no longer writable, too: the edits stay, read-only under
  the banner, as the editor keeps a dirty buffer, and the banner loses its
  dismiss button, since its Refresh is then the only way out. A CRLF file
  stays CRLF through the rebuild: the line separator is decided from the
  file on disk, never from the carried buffer, which CodeMirror holds with
  `\n` breaks whatever the file uses. Undo history does not
  survive the rebuild. Re-opening a dirty diff from the Git panel does not
  bump `reloadNonce` (`openPreviewTab`), and the banner's Refresh asks before
  discarding.
- **Two buffers, one file.** While an editor tab holds unsaved changes to the
  same path, the diff goes read-only and says so (chip, `data-reason=editor`);
  the flag lives in a compartment, so it flips without a rebuild. A diff that
  already holds its own edits stays editable: both saves read before they
  write, so neither overwrites the other unasked.
- **A save is news to editors.** The diff's save bumps `fsRevision` as well as
  `gitRevision` (the editor's own save bumps only the latter): a clean editor
  tab on the file mirrors it, a dirty one raises its banner. The pane fetches
  the new fingerprint BEFORE the tick, so its own stale check does not flag
  the write it just made.
- **The file moved under the edits** (an agent wrote it): the stale banner as
  before, no auto-reload, and ⌘S asks "File changed on disk" before replacing
  that version. Cancel writes nothing.
- **Find** is the editor's bar; on the editable side its Replace works.
- **Review comments** follow their line as text is typed above them: the
  extension maps each anchor through the edit and `reanchor`s the stored line
  (lib/commentAnchors.ts), the same as in the editor.

## Editor path bar (breadcrumb + syntax)

The bar under the tab strip, for `edit` and `diff` tabs with a path (`EditorBreadcrumb` in `components/task/TaskView.tsx`). Each path segment is a click target: a folder reveals/expands that folder in the tree, the filename reveals the file, and every segment right-clicks to a copy menu. On the right: copy path, open the containing folder in Finder, locate in the tree.

Editor tabs also get a **language button** there, showing what the buffer is highlighted as and opening the "Set syntax" picker (`SyntaxPalette`, also reachable as the command palette's `set-syntax` row). Sublime and VS Code put this bottom-right; termic has no status bar, and inventing one to hold a single control would cost the terminal pane an edge, so it goes on the bar that already exists. Diff tabs deliberately do NOT get it: there is no editable buffer there, so a diff's syntax always follows its path.

A **scratchpad** (GH #244) renders its own variant of this bar: no trail, no copy / Finder / locate buttons (it has no path to point at), a line saying it is not in the project yet, and the language button — which matters more here than anywhere else, since with no extension the content sniffer is the only thing that CAN name the buffer. Its manual pick is PERSISTED, in the scratch index, unlike an edit tab's session-only one (point 1 below): there is no filename to re-derive it from after a relaunch. `SyntaxPalette` writes it at the moment of the pick, not the pane from an effect: picking Markdown swaps panes and remounts the editor in the same commit, so a pane-side effect would only ever see the new value as its initial seed.

Picking **Markdown** on a pad also earns it the source / preview / split shell a `.md` file gets (`MarkdownPane`, routed on `effectiveLanguageId(tab) === MARKDOWN` rather than on a path, since a pad has no extension). That works because the shell's preview is fed by the EDITOR BUFFER, not by disk, so an unsaved pad has something to render. Relative links and images resolve from the task root (a pad has no directory of its own), and there is no `file.md#heading` reveal to consume. Switching between the two panes remounts CodeMirror once; the pad's unmount flush writes the buffer on the way out, so nothing is lost.

### Which language, and where that is decided

The set of languages is **CodeMirror's published registry** (`@codemirror/language-data`, ~150 of them), so opening a `.php`, `.lua` or `.zig` file highlights with no edit here. **Adding a language is not a thing you do.** A language id IS the registry's `name` ("TypeScript", "Properties files", "TSX"), which is also its label.

Precedence, in `lib/languages.ts`:

1. **A manual pick** (`EditTab.syntax`) — session-only, exactly like Sublime's. It survives tab switches, not a relaunch, and is cleared when a preview tab slot recycles onto a different file (otherwise the next file to land in that slot inherits the override). A **scratchpad's** pick is the exception and persists (above). Picking Markdown on a file that is not a `.md` also gives it the source / split / preview shell (`mdDoc`), and picking anything else on a `.md` takes it away (GH #517). The swap rebuilds the editor from disk, so a tab with unsaved edits changes its highlighting only, and a toast says to save first.
2. **The automatic answer** (`syntaxAuto`), written by the editor pane: the language the PATH resolves to, or, when the path matches nothing, a guess from the **content** (`lib/detectSyntax.ts` — only markers close to unambiguous: a shebang, an `<?xml`, text that actually `JSON.parse`s; a wrong guess is worse than no guess, so anything vaguer stays Plain Text).

`effectiveLanguageId` therefore has only two levels, not three, and **does not look at the path**. It cannot: resolving a path needs the registry, and the registry may not be reachable from the main chunk (below). The pane owns resolution and writes its answer back to the tab, so the breadcrumb and the picker read one settled value instead of re-deriving it. A tab the pane has not answered for yet reads as Plain Text for a frame.

### The bundle rule

`lib/languageExts.ts` is the gateway to every grammar, and it is imported ONLY by the lazily loaded editor and diff panes. `lib/languages.ts` stays free of CodeMirror. **`lib/mainChunkGuard.test.ts` pins this** by walking the static import graph from `main.tsx`: a stray `import` of `@codemirror/language-data` from anything reachable at app start would move ~800K of grammars onto the launch path. `SyntaxPalette` is mounted from `App.tsx`, so it `import()`s the list when it opens rather than at module load.

The rule covers the GRAMMAR packages too, not just the registry index, and that is the half that bites. A single `import { javascript } from "@codemirror/lang-javascript"` in the settings theme preview pinned that package into the main chunk, and the namespace object the registry's own `import()` then received came back with **no `javascript` export at all** (`e.javascript is not a function`): every `.ts` and `.js` file in the app silently fell through to the content sniffer and highlighted as whatever that guessed. Nothing reachable at app start may name a grammar package, however small the use looks; fetch it with `await import("@/lib/languageExts")` instead. A failed grammar load now also `console.warn`s rather than resolving quietly to "no grammar".

Measured: the main chunk went 2361K → 2214K (the old catalog is gone, and so is the pinned JS grammar), `languageExts` is a 21K chunk fetched on the first editor or diff open, and `dist/` grows ~876K spread over ~119 extra chunks that are only fetched for a language actually opened.

### Async loads, and the race

A grammar is now a **chunk fetch**, so nothing about setting a language is synchronous. Both panes resolve it alongside the file read (`Promise.all`) rather than after it, so highlighting is there on first paint. Switching syntax still reconfigures the language **compartment** in place — no `EditorView` rebuild, so the cursor, undo history and scroll position survive.

Four things race to set one editor's language: the initial load, a path change on a recycled preview tab, the sniffer answering as a pad fills, and a manual pick. Whichever STARTED last must win no matter which chunk arrives first, so every apply goes through `lib/langSwitch.ts` (`claim()` returns a predicate that is false once anything else has claimed). An `alive` flag is not enough — it only knows about unmount.

### What termic still owns

Six grammars, because the registry cannot serve them, and a short **overlay** of filename rules, because it does not match the way we need:

- **Custom grammars**: `Makefile` (hand-written, `lib/makeMode.ts` — `legacy-modes` has ~150 CodeMirror 5 modes and Makefile is not among them; the rule that makes it a Makefile rather than a config file is that a leading TAB opens a recipe, where the line is shell instead of make, and a trailing backslash keeps that state across lines), `ProtoBuf` (`lib/protoMode.ts`; the registry's mode predates proto3, and ours takes the same NAME so it replaces rather than shadows it), `Elixir` (absent upstream), `Svelte` (`@replit/codemirror-lang-svelte`), `Astro` (`lib/astroMode.ts`, below) and `HCL` (`lib/hclMode.ts`, below).
- **Overlay rules** (`OVERLAY_RULES`), each reusing the registry entry's own loader: `Dockerfile.dev` (upstream's pattern is anchored `/^Dockerfile$/`), `justfile`, `.env.production`, `.zsh`/`.fish`, `.conf`, `.rake`, `.pyi`, `.mdx`, and the template formats with no grammar anywhere (`.ejs`, `.mustache`, `.twig`, `.njk`) which get tag highlighting from HTML.

**Frameworks.** React and Vue need nothing from us: the registry's JSX / TSX entries cover React, and its Vue entry loads `@codemirror/lang-vue`, a real single-file-component grammar. Svelte and Astro were on the HTML overlay until they read the tags and left every line of actual code grey, which on an `.astro` file means its entire frontmatter block.

`lib/astroMode.ts` exists because no CodeMirror grammar for Astro exists anywhere. An `.astro` file is a TypeScript block fenced by `---` followed by an HTML-with-expressions template, so it is the HTML parser with the frontmatter region **overlaid** by the TypeScript one (`parseMixed`). Three things about it are load-bearing:

- The overlay hangs off the leading **`Text` node**, not the document. A mount on the top node is silently dropped.
- It is **clipped to that node**, because a `<` in the frontmatter (a generic, a comparison) ends the Text node there and the HTML parser reads what follows as a tag. The block keeps its colouring up to that point instead of losing all of it.
- The closing fence must be a line that is exactly `---`, and an **unterminated** block highlights nothing. Both matter mid-edit: a half-typed fence that counted would flash the rest of the file a different colour on every keystroke.

Template `{expressions}` are attribute values and text, not JavaScript. That is the same trade every HTML-hosted format makes, and it is where a real Astro grammar would start.

Two upstream behaviours to know about. `LanguageDescription.matchFilename` compares the **raw** extension, so `README.MD` matches nothing — `matchLanguage` in `lib/languageExts.ts` does its own two-pass match with the extension lower-cased, and must not be swapped back. And the registry splits JSX/TSX out of JavaScript/TypeScript, so a `.tsx` file's button reads "TSX". `.gradle.kts` is Kotlin, not Groovy, which upstream already gets right.

**HCL.** The registry has no HCL entry. `CUSTOM` lazy-loads
`codemirror-lang-hcl` for `.tf`, `.tfvars` (including `.auto.tfvars`) and
`.hcl`, shared by the editor and diff viewer. The syntax picker calls it HCL
and also matches Terraform; `.tf.json` and `.tfvars.json` stay on JSON.
`lib/hclMode.ts` preserves the semantic tags and adds keyword/string
fallbacks for block types, labels and boolean/null literals, which Atom One
otherwise leaves uncoloured. Highlighting does not format files or start a
language server.

## Code intelligence (language servers, GH #174)

**The name follows the switch.** With type checking off (the default) the
feature is go-to-definition, find-usages, an outline and hover types, so every
user-visible surface calls it **Code navigation**; turn type checking on and
the same surfaces read **Code intelligence**, because then it is more than
navigation. One function decides (`lib/lsp/featureName.ts`), used by the
Settings heading, the chip, both consent prompts, the per-project section and
the editor's nav hint. Naming it "intelligence" while the checker is off sent
readers looking for a half of the feature they had not switched on.

**One download path, for both surfaces that offer it.** `confirmAndInstall`
(`lib/lsp/installFlow.ts`) discloses the size and the memory figure, fetches,
and reports a failure; the caller arms only when it returns true. It exists
because there were two copies and one was wrong: Search Everywhere's offer row
had an Install button that ARMED the checkout without downloading anything, so
nothing could start, the dialog waited for symbols that were never coming, and
the editor chip went on offering the same download. The confirm key is per
SERVER (`code-intel-install:<server>`), so "don't ask again" means the process
rather than the button that happened to be pressed.

**One click, from the editor.** The chip on the path bar (`CodeIntelChip`) is the whole entry point: open a file in a language something can serve and it says "Code intelligence" (or "Install ty 0.0.73" when nothing is on the machine). An earlier design gated this behind a Settings toggle that defaulted off, and the honest verdict on that was that nobody would ever find it. The Settings toggle survives as an OFF switch, default on, for people who never want the button.

Offering costs one IPC call per editor open and nothing else. Nothing is imported until a checkout is armed: `mainChunkGuard.test.ts` forbids `@codemirror/lsp-client` and `lib/lsp/host` from the app-start graph, and the `--version` probe that catches a broken `rust-analyzer` shim is cached by path in Rust, so the offer never spawns a process twice.

**The cost is disclosed once, not every time.** A language server holds its index (300 MB for TypeScript, ~3 GB for rust-analyzer, up to 7 GB for gopls on a big repo) and never releases it while it runs, and three of them also write into the checkout (clangd's `.cache/clangd`, ruby-lsp's `.ruby-lsp`), which is unusual enough that nobody should meet it by surprise. So the first arm shows what it costs, with a "don't show this again" checkbox; someone who has read it and turns navigation on in every repo does not read it again. Same pattern, and the same persist-only-if-confirmed rule, as archiving a task.

**A repo is usually several languages, and each is its own decision.** The chip reads the buffer's own language (`effectiveLanguageId` → `lspServerFor`), so a Django checkout offers Python on `models.py` and TypeScript on `static/app.js`, and arming one does NOT arm the other: the disclosure quotes a per-language number, and agreeing to ty's ~250 MB must not also start a second process. Grants are therefore keyed `(checkout, server)`, and several servers can run for one checkout, each with its own reap and its own Activity row. A project can narrow the set on that same sub-tab, under Auto start (`Project.code_intel_languages`, undefined = all). That list answers ONE question, "what starts here without being asked", and `autoStartsLanguage()` is read by the auto-start planner alone. It used to gate the editor chip, Search Everywhere and the nav hint as well, which made it answer a second question nobody had asked it: unticking Go to stop four servers starting by themselves also removed the one-click button for Go, along with the cost disclosure that button carries. Everything termic can serve is offered on request; the list decides what runs without one. This is what every editor with optional language servers does (Sublime's LSP package, Zed, Helix, Neovim); Fleet's single workspace-wide Smart Mode is the outlier.

**The grant is per (checkout, server)** and deliberately NOT sticky: refcounted against the tasks on that checkout, and it lapses when the last of them is closed or archived (`store/codeNav.ts`, pruned in `app.loadAll` beside the race and mark-as-viewed prunes). Worktrees disappear with their task, but the main checkout is permanent, and a grant made once for a five-minute code read would otherwise resurrect a multi-gigabyte server months later.

A project can standing-instruct arming in its own Code navigation sub-tab (Settings → the project), as three choices rather than a boolean (`Project.code_intel_auto`): off, main checkout only (bounded — one server per language, ever, shared by every task on it) or main checkout and worktrees (unbounded — one server per worktree). Machine-local in `projects.json`, never `.termic.yaml`: that file is committed, and whether to spend this machine's memory is not a colleague's decision.

**The languages live inside Auto start, and only appear once something starts.** They were a flat block ABOVE the radios, so the page asked which languages to narrow before anything had said what was being narrowed, and it read as a list of what the project supports. With Off selected there is nothing to narrow (each task asks, one chip click at a time) so the list is hidden, and switching to Off clears a stored one rather than leaving state behind that no visible control explains. Switching auto start ON with nothing decided yet runs detection over the checkout's file list (`projectLanguages`) and ticks what the repo turned out to be written in: every box ticked on a Python repo is an instruction to start four servers, and nobody means it.

**One list of servable languages** (`SERVABLE_LANGUAGES` in `lib/lsp/serverNames.ts`), pinned by a test against the set termic can actually serve. The per-project checkboxes used to enumerate four of the seven, so the first untick materialised a list of the remaining three UI ids and silently dropped C++, Swift and Ruby with it.

**The unit is the checkout, and that is a correctness rule, not a tuning knob.** Tasks that share a checkout share one server; two worktrees of one repo must not, because they hold different content behind the same module paths and a shared server would resolve an import into the wrong copy. `checkoutRoot()` is the one place that answers which is which.

**Turning it off stops the server now.** The idle grace (3 minutes, 1.5s in the e2e build) exists so closing a tab and opening another does not pay for a re-index. An explicit click on the chip is a different act: the commonest reason to toggle it is that the environment changed underneath the server (a package installed, a branch switched), and handing back the cached client would be the same process with the same stale view of the project. `stopClient` skips the grace, unless a sibling task on that checkout still holds the grant.

**Status, because a silent server looks like a broken one.** A cold rust-analyzer indexes a crate graph for minutes, and until it finishes hover and go-to-definition return nothing. The chip is the indicator, and it is ONE control: the compass becomes a pulsing dot while the server is starting or reading the repo, and the label holds still at "Code intelligence" throughout. The detail goes in the tooltip ("Loading crate graph 42%: answers are incomplete until this finishes", or why the server stopped), which is where someone wondering why a hover did nothing will look. A label that changed on every percentage would reflow the path bar under the reader, and the dot stops pulsing for BOTH settled states: ready, and failed, since a dot still pulsing on a dead server promises an answer that is not coming. That is why the client advertises `window.workDoneProgress` (the plan said not to until there was somewhere to show it, since a server whose `window/workDoneProgress/create` goes unanswered blocks; the Rust host answers it) and why `$/progress` is handled in `lib/lsp/host.ts`. The Activity window carries the other half: every live server as a row with its CPU, memory and a stop button, filed under no task because it belongs to the checkout.

The gap worth knowing about: the chip lives on the editor path bar, so while you are looking at a terminal tab nothing on screen says a server is running. The Activity monitor window is where to look for that.

**Python environments are named, not inferred.** The host answers `workspace/configuration` per section: `python` gets `pythonPath` (pyright and basedpyright find their interpreter THERE and ignore `VIRTUAL_ENV`), `ty` gets `environment.python`, and every other section gets `null`, which is what the rest expect. Without this, a project whose packages live in `.venv` gets analysed against some other Python and fills with errors about imports that are installed. Termic also warns when a checkout has Django but no `django-stubs`: Django adds `Model.objects` at runtime, so a checker is right to call it missing, and the fix is a package rather than a setting (measured: ty reports that error without the stubs and zero diagnostics with them).

**A usages row says which file, but only when it has to.** Row labels come
from `usageLabels()` (`lib/lsp/usageLabels.ts`), which is PyCharm's rule: a
basename that appears once is shown bare, and only a clash pays for a path,
elided in the middle when long (`projects/…/views.py`). What it replaced named
every row by whatever was left after stripping the directory all rows share,
which collapsed to the bare basename exactly when it mattered: nine usages
spread over a Django repo's three `views.py` read as nine usages in one file.
Two files that would still elide to the same label get their full relative
paths instead, since an ambiguous label is the whole problem being solved. The
footer keeps the selected row's absolute path.

**The usages list resizes from its bottom-right corner, and the size sticks.**
That is the corner that moves nothing: the tooltip is anchored by its top-left,
so the header and arrow stay on the symbol. The drag is clamped to 320x120 and
to the window edge, and the result is kept in `localStorage.usagesPopupSize`.
A reopened popup takes the remembered WIDTH as fixed and the HEIGHT as a cap,
so three usages do not sit in a box sized for forty. The file column is a share
of the row (40%) rather than a fixed 26ch, so widening the popup is what
un-ellipsizes the labels. Every row's `title` is its absolute `path:line`, and
the footer's is the full path, for whatever still does not fit.

Locations are **deduplicated on (uri, line, character) before anything counts
them**: a server reporting one reference from both the open document and its
index is normal, and the popup listed each twice, so four usages read as eight
with the same line numbers repeated.

**⌘-click does what IntelliJ's does**, which is two things depending on where you are: on a usage it jumps to the definition, and **on the definition it lists the usages** (`lib/lsp/modClick.ts`). That second half is the one people miss when they leave JetBrains, and it costs one comparison: ask for the definition, and when the answer is the place you clicked, ask for references instead. It is a mousedown handler rather than a click one, so the editor never starts a text selection first. While the modifier is held the editor shows a pointer, reusing the same `termic-mod-held` class as the terminal's link affordance, scoped to `.cm-lsp-navigable` so an editor with no server keeps a text caret.

Keys come from the client's own keymaps, mounted only while a checkout is armed: **F12** jumps to definition, **Shift-F12** finds references (the client ships the panel it renders into). They are CodeMirror bindings, not entries in termic's rebindable shortcut system (docs/shortcuts.md), because they exist only inside an editor that has a server attached.

What the editor gets: completion, hover types, signature help, diagnostics (feeding the `lintGutter()` EditorPane has had mounted with no source since the day it was written) and go-to-definition. Definitions OUTSIDE the checkout open in a read-only external tab (`type: "external"`), because every other tab path is task-relative and `safe_task_path` rejects anything escaping the worktree. ⌘-clicking into `site-packages` also hops from a stub to the source it describes (`lib/lsp/declarationSource.ts`): landing in a `.pyi` full of `...` is the correct answer to "what is the type" and the wrong answer to "show me this code".

**Where a server comes from, and how it stays current.** Resolution order is the checkout's own toolchain (`node_modules/.bin`, `.venv/bin`), then the user's real login-shell PATH, then termic's own downloads. Nothing is ever put on the user's PATH: a downloaded server lives under `<data dir>/servers/<language>/<version>/` and deleting termic deletes it.

Versions are **not pinned to the termic release**. `lsp_install` resolves the latest release of a hardcoded upstream repo (microsoft/typescript, astral-sh/ty, rust-lang/rust-analyzer) and verifies the bytes against the SHA-256 that release's API record advertises, with the compiled-in version as a tested floor and an offline fallback. A hard pin ages in a way the user pays for, and re-pinning four servers across four platforms by hand is a chore that quietly stops happening. Be honest about what the digest buys: integrity (a truncated download, a corrupted CDN copy, a renamed asset are all refused), not provenance, since the bytes and the digest come from the same place. What this build decides is the PLACE.

Upgrading is in Settings, Appearance, Editor, under the Code intelligence toggle: it checks **on demand only** (a background version check is a network call the user did not ask for, in an app that otherwise talks to nothing but termic.dev), installs **alongside** rather than swapping (a binary replaced under a live session would answer from a different index mid-read, and the running process holds the old one anyway), and keeps the version it replaced so a bad upgrade is undone by deleting a directory. The new build is used the next time a server spawns.

Two things the servers themselves get wrong, both of which fail silently and are therefore pinned by tests. **Diagnostics are half push and half pull**: TypeScript 7 never pushes (0 pushed, 1 pulled on a one-line type error), while ty stops pushing the moment a client claims pull support (0 with the claim, 2 without). So the Rust host strips the CodeMirror client's `textDocument.diagnostic` claim from `initialize`, and `lib/lsp/pullDiagnostics.ts` polls any server that advertises a provider. And **`rust-analyzer` on PATH is usually rustup's shim**, which prints "unavailable for the active toolchain" and exits; resolution asks `rustup which` first and runs every candidate's `--version` before believing in it.

**Completion is the one that hid its own absence.** `basicSetup` ships a local word scraper, so the popup is never empty even with no server attached: it can offer an identifier because that word is on screen, and can never offer a member on it. `serverCompletion()` was missing from the extension list for a while and nothing looked broken. The e2e fixture therefore answers with a label that appears nowhere in the file, which a word scraper cannot invent.

`lib/lsp/workspace.ts` replaces the client's `DefaultWorkspace`, which THROWS on a second view of one file — a state termic reaches without trying, since several tasks can render editors on the same path. It holds a list of views per file, tells the server only about the first open and the last close, replays the last diagnostics into a view that attaches late, and fans pushed diagnostics out to every view rather than the first.

## Indentation, detected per file

The editor hard-coded two spaces for every buffer, which is wrong for most of what an agent writes: Python is four, Go and Makefiles are tabs, and a Makefile's tabs are the format rather than a preference. `lib/detectIndent.ts` reads it off the file, VS Code's default behaviour (`editor.detectIndentation`) and the only one that needs no configuration to be right.

It votes on the DIFFERENCE between consecutive indented lines rather than the smallest indent seen: a file full of 8-column aligned continuation lines still steps by 2, and the step is what survives that. Ties go to the smaller size (a 4-space file also steps by 8 wherever it nests twice), a single observation is not enough evidence to override the fallback, and only the first 64 KB is read, since this runs on the path that opens a file. It lives in its own compartment, so an external reload re-detects without rebuilding the view.

Not done: `.editorconfig`, which is the explicit signal and should win over the guess when a project has one.

## Inline review comments (two surfaces)

(A third, the rendered markdown preview, shares the store and the
composer/card in `commentBoxes.ts`, but not this extension: see "Markdown
preview" above.)

`reviewCommentsExtension(taskId, file, surface)` is one component with two loudness settings, because the same gesture means different things in the two places it runs.

- **Diff pane** (default `{ selection: "pill", hoverGutter: true }`) — reviewing IS the job, so a selection raises a labelled "＋ Comment on lines 12-40" pill and every line offers a hover button.
- **Code editor** (`{ selection: "gutter", hoverGutter: false }`) — you are reading and typing, so both of those read as a second cursor. One dim gutter icon, on the selection's first line, only while a selection stands. ⇧⌘L is the keyboard route (see [shortcuts.md](shortcuts.md)).

The composer has two exits, because a remark on code is sometimes the whole thought and sometimes one of five:

- **Send** (accent CTA, also ↵) ships THIS one immediately and never touches the queue. The comment body is optional there: the selected code alone is a legitimate message.
- **Add to pending** queues it. Queued remarks from the editor and the diff share one list (both key by `file`), and the pending-comments bar sends the batch as ONE message.

Both routes go through `sendCommentsToAgent` (`lib/sendComments.ts`) — one delivery path, so target resolution, the `lastInputAt` stamp that re-arms work-done detection, the focus handover and the toast cannot drift between the two entry points. Editing an already-queued comment offers Update only: it is in the queue, and the bar is where a queue gets sent. Every message carries the fenced code, not just a location line.

The editor's gutter column collapses to zero width while there is nothing to put in it (no selection, no comments for the file). A gutter costs its width on every line forever, and an editor is read far more than it is commented on — 20px of permanent horizontal room made files, markdown especially, start scrolling sideways sooner than they used to. The diff keeps a fixed column: it shows a button on every hover, so a width appearing and disappearing under the mouse would be worse than the space.

While an editor is open, each queued comment keeps the actual selection it was made on as document offsets, mapped through every edit (`lib/commentAnchors.ts`) and written back to the store debounced. Type three lines above a queued comment and its stored range follows the code instead of pointing at whatever now occupies the old line number. The association pair is deliberate: `from` maps with +1 and `to` with -1, so the range does not swallow text typed at its edges. Note the anchor tracks the BUFFER; comment on unsaved edits and the agent, which reads disk, sees something different.

## Inline git blame (cursor line only)

`inlineBlameExtension(taskId, path, { onOpenCommit, onShowInHistory })` annotates the line the cursor is on with `subject, Author (age)` in dimmed text, 50px after the code. VS Code's `git.blame.editorDecoration`, and the format is VS Code's default template with `commitAge` supplying the age so the editor and the History panel describe the same commit the same way.

**The annotation itself is inert.** It sits inside the line being edited, where a click target competes with placing the cursor, so it is hover-only. Resting on it for `CARD_DELAY_MS` (500ms) opens a hover card: long enough that crossing the annotation on the way somewhere else does not throw a card over the next line, short enough that resting on it feels answered.

The card carries author, relative age AND absolute date (the first answers "is this recent", the second "which release"), the short sha, co-authors, the subject in full, and the message prose. Its header holds the two actions:

- **Open diff** — this file as that commit changed it, in the `commit:<sha>` diff tab the History panel already uses.
- **Show in History** — `revealCommitInHistory(taskId, sha)` on the UI store. RightPanel opens the Git tab (and un-hides the panel), GitPanel switches to the Graph, HistoryPanel selects, expands and scrolls to the sha. Three consumers of one request, because the editor has no handle on any of them.

  Two things about that request are load-bearing:

  - **It is CONSUMED.** `clearCommitReveal()` once honoured, plus an `at` timestamp each consumer records so it acts on a request once. Left standing it is a standing order: RightPanel's effect depends on the active task, so it re-fires on every task switch and re-pins the panel to the Git tab. That is not theoretical, it cost most of a debugging session and broke two unrelated e2e specs.
  - **A commit that is not loaded is JUMPED to, not paged to.** `task_git_commit_offset` asks git how far back the sha is (`rev-list --count <sha>..HEAD`) and the panel fetches the single page around it, replacing the window rather than appending (the rows above belong to a different part of the history, and stitching them would draw a graph with a hole in it). Paging forward until the sha appears works on a young repo and is hopeless on a monorepo, where a two-year-old commit is tens of thousands of rows down. A sha that is not reachable from HEAD says so in a toast and drops the request.

The card is a CodeMirror tooltip (`showTooltip`), so CodeMirror owns positioning, flipping and clipping. Two things had to be told about the geometry, and both were visible bugs first:

- **`tooltips({ tooltipSpace })` in EditorPane**, constraining every tooltip to the editor pane's own rect. CodeMirror's default is the whole document viewport, so a card anchored at the end of a long line ran under the right panel and one near the top ran under the tab bar. Mounted in EditorPane rather than in this extension because the review-comment tooltip wants it too.
- **A `min-width` on the card**, not just a max. The annotation sits at the end of a line, so there is often only a sliver of room to its right; with no minimum the card shrink-to-fit into that sliver, wrapped its header into a column and drew its buttons over the author line. Given a width it cannot fit, CodeMirror shifts it left instead, which is the wanted behaviour. It has to survive the pointer travelling into it or its buttons are decoration, hence `CARD_CLOSE_MS` (220ms) of grace on leaving the annotation, cancelled when the pointer arrives in the card. Any edit closes it: the card describes a line that is moving under it.

The message body is NOT part of the blame payload. A file's blame can name 169 distinct commits and the reader looks at one, so `task_git_commit_meta` fetches the body when a card opens, cached per sha. The header renders immediately from the blame data and the prose fills in when git answers, rather than the card waiting on a fork before showing anything.

There is deliberately **no blame column**. Annotating every line is a layout cost, not a cosmetic choice; the reasoning and the CodeMirror rule behind it are bear trap 10 in [performance.md](performance.md).

The pref is `inlineBlame`, OFF by default (matching VS Code's own default and the opt-in shape `loadRemoteImages` set), in Settings → Appearance → Editor, and in the command palette as "Toggle inline git blame" with its current state as the row suffix. It is mounted through its own `Compartment`, so toggling reconfigures in place: cursor, undo history and scroll position all survive, and with it off the extension is never constructed, so nothing is fetched and no state field exists.

Two honesty rules, because a confidently wrong author is worse than none:

- **A line the user edited loses its attribution** and reads "Not committed yet". Mapping alone does not achieve that: `MapMode.TrackBefore` drops a line joined onto the one above, but the survivor keeps its own mark, so the merged line would be credited to whoever owned the first half. Every line an edit touched is filtered out of the snapshot as well.
- **A dirty buffer is never re-blamed.** Blame reads the file on DISK, so its line numbers would not match the screen. The save and external-reload paths drop the cache entry and dispatch `refreshBlame`, which is when a re-fetch happens.

A git tick is deliberately NOT a re-fetch. `gitRevision` bumps on every stage and unstage, not just on commits, so it dispatches `markBlameStale`: the annotation on screen stays put and the refetch rides the reader's next cursor move. Re-blaming per tick forks git once per open editor to redraw one line that usually did not change, and it measurably slowed the e2e suite when it was written that way.

## The dashboard

The home screen: hero, three action cards, a Recent row, and the project list.
Rendered by `MainArea` as an OVERLAY whenever no task is active and the view is
not History, with every visited task still mounted underneath so its PTYs
survive. That is why it can afford live signals at all: it is not on screen
while you are driving an agent.

**It shows the same structure the sidebar does.** Project groups render as
folders here too, through the same `projectSections()` in
`src/lib/projectGroups.ts` and, critically, the same `collapsedGroups` map.
Collapsing a folder in either view collapses it in both, because one folder in
two states is a bug the user would read as a rendering fault.

**Section first, then sort.** The dashboard floats projects with live tasks to
the top and the sidebar does not (it folds inactive ones into a trailing
section instead). Applying that sort to the flat project list before sectioning
splits a folder: a group is anchored at its FIRST member's index, so moving
members moves the folder and reorders it internally. `sortSectionsActiveFirst`
sorts whole sections, which keeps a folder intact and its members in the order
every other surface shows them. The worked counter-example is in that
function's comment.

**Rename and drag stay in the sidebar.** Both are inline edits on a row the
sidebar owns; a second way to do them here would be two sources of truth for
one gesture. The dashboard's folder right-click menu is the shared
`GroupActionsMenuItems` WITHOUT its `onRename`.

**Live signals are read-only.** The work badge and the PR chip are the sidebar's
own components (`TaskWorkBadge`, `TaskPrBadge`), fed by the same
`src/lib/taskWorkState.ts` predicates and the same precedence
(attention > done > working). The PR chip renders what the poller already
resolved and never starts a lookup, so listing every task costs nothing.

**Task rows are flat, and the spawned-by mark fills in for the rail.** The
sidebar's task-group rail, collapse and drag stay there; a dashboard card
lists its tasks as plain rows. Since nothing on this surface says who started
whom, every spawned child carries the ↳ mark, including the same-group
children the sidebar suppresses (`suppressInGroup={false}` in
`Dashboard.tsx`). A row with more than one main terminal tab also carries the
sidebar's `(n)` count.

### `work-badge` is no longer a unique testid

The sidebar is always mounted and the dashboard sits on top of it, so a task
with a live agent renders the badge TWICE. A bare
`[data-testid="work-badge"]` query returns the sidebar's, in document order.
Every assertion must scope: `dashboardBadge()` goes through
`[data-dashboard-task-id]`, `sidebarBadge()` through `[data-sidebar-task-row]`.
The sidebar's status section is a third surface, and it does NOT add a copy:
its badges render as `status-work-badge` and `status-pr-badge`, scoped through
`[data-status-task-id]`.

### Recent is a way back in, not a second History

`recentTasks` in `useApp`: task ids, newest first, capped at
`RECENT_TASKS_CAP`, localStorage-backed and written inside the `set()` that
`setActiveTask` was already doing (a separate write would copy the whole state
again for a list nobody renders while a task is open). Archived and deleted ids
are pruned in `loadAll` alongside the group maps, so the row never offers a
dead link. It is hidden entirely when empty, so a fresh install sees the page
it always saw.

It is localStorage and not a `last_opened_at` on the `Task` record for the same
reason folder colours are: it is a per-machine UI convenience, and a disk write
on every task click would be the wrong trade.

## A gauge that is a background, and what it costs the text on it

The task footer's usage chip (GH #277) draws each window's gauge as the fill
behind its own figure: `85% wk` sits on a box filled 85% of the way across,
with the unused part left as a visible track. It has been three designs, and
the reasons are worth keeping because they are not about this chip.

Codex credit-based plans can report an `individualLimit` with no rolling
windows. This is a separate credit-budget gauge (`NN% credits`), never
labelled `5h` or `wk`. Its popover shows the provider's used/limit amounts,
the full reset date, and that credits are shared with other OpenAI products.
Zero is a valid reading. If a budget and rolling windows coexist, all are
shown and the highest used percentage drives the warning and account switch
offer. Credit amounts remain credits, without conversion to tokens or USD.

The context window (`NN% ctx`) is a third gauge of the same kind, LEADING the
chip because it is this conversation's number rather than the account's. It
uses its own thresholds (80 / 90, `contextLevel`), later than the plan's,
because a filling context is a session's normal life and only the approach to
compaction is news. Each readout can be switched off per agent in Settings >
Agents (`agentFooterHidden` in prefs, stored as opt-outs); hiding usage also
stops the pull transports asking, so a hidden number spawns nothing.

One bar, showing whichever window was closest to its limit, sat hard against
the 5h number and displayed the OTHER one. Two bars fixed that and left four
marks for two facts, costing 56px of a bar that starts hiding chips at 780px
(264px with the pills, 219px without). Both were reported by someone looking
straight at the thing, which is the only evidence that counts for a footer
meant to be read at a glance.

**A chip is fully shown or not shown at all, and the bar says when it hid
one.** The original rule was a single hide-below-780px on a secondary agent's
chip, a width measured for the two-agent case. A task runs as many agents as it
has tabs, so with five the chips wanted ~870px on their own, the rule never
fired, and the group ran off the end of the bar and under the right panel.

`footerChipMode` (its own module, so the order is unit-testable without a
window) gives the k-th secondary chip a container-query breakpoint at the width
where it stops fitting, so the bar sheds from the tail. The agent whose tab is
on screen never gets one and is therefore never hidden, at any width. There is
deliberately no abbreviated middle state: a chip missing its plan figures reads
identically to an agent that has none, which is the footer lying by omission,
and half a readout in a bar meant to be taken at a glance is worth less than a
clear signal that something is missing. `moreMarkerClass` supplies that signal,
a `···` shown by the inverse breakpoint so it appears exactly while at least
one chip is gone.

**The marker carries no COUNT, and that is a deliberate trade.** An accurate
"+4 more" means knowing how many chips fit, which means measuring the strip in
JS, and this bar has no ResizeObserver on purpose: it sits under a streaming
terminal and the `@container` collapse exists so a window drag costs no React
render. CSS can hide the overflow but cannot produce the number, so the marker
says "there are more" and stops there. If that number is ever worth a
ResizeObserver, scope it to the chip strip and set state only when the fitting
count changes, never per pixel.

The chips also sit in their own `min-w-0 overflow-hidden` box inside the right
group, so width is shed from the left and the cage chip stays pinned as
the rightmost item whatever happens.

**A fill behind text costs that text contrast, and the cost lands where you
can least afford it.** Amber text on an amber fill measures 3.3:1 in dark
mode, so the number gets hardest to read exactly when it matters most, and
tuning the mix does not rescue it (22% still only reaches 4.08). So the BOX
carries the severity and the text carries the reading: warn and critical inks
go neutral-bright instead of taking their own hue, which puts every
level/theme pairing above 4.5:1 and in light mode actually improves on what
shipped before (warn was 3.71:1 on cream). A red-filled box is louder than red
text ever was.

**The quiet end is where the real constraint binds.** `normal` keeps a dim ink
so a calm chip does not shout, and dim ink falls through 4.5:1 once its fill
passes 18%. That caps how visible a calm gauge's fill EDGE can be (1.40 in
dark against 5.87 for warn). The trade is stated rather than hidden: the box
is always plainly a box, so a nearly-empty one is never mistaken for a failed
render, and the fill earns visibility as it grows.

Two mechanics that generalise: the fill is a **hard stop**, not a fade, because
a gradient that eases out has no readable edge and "where does it end" is the
whole question the shape answers; and both layers are `color-mix(...,
transparent)` over the footer's own ground, so a custom theme's tokens carry
through without the component knowing any of them.

Measurements live next to the constants in `AgentChip.tsx`. Re-derive them
before moving a number, and do it in both themes: every one of these values is
the ceiling of something.

## The cage chip (status bar)

One pill at the right end of the task footer says what the agent can reach,
with two targets: `[shield] <mode> · [key] <role>` opens the settings
popover, and the tail (`N blocked`, `N suspicious`, `paused`), only when
something needs you, opens the wide Cage activity panel. The panel is not a
dialog: it floats from the task's footer and blocks nothing, so blocks can
be watched arriving while the agent works. It replaced four
controls (the sandbox status button, its "N blocked" count, the secrets chip
and the "No secrets" notice) and their two popovers. Settings and lists are
two interactions on purpose: one popover holding both was too dense, too
narrow, and mixed sandbox denies with role blocks. Grammar, states and both
views: [sandbox.md](sandbox.md), "The cage chip". Rules that hold it
together:

- **One derivation.** `cageChipState` (`lib/cageChip.ts`) turns the task,
  the broker counts, the cage's own count and the resolved role into the
  chip's state. Every state on the design board is a row in
  `cageChip.test.ts`; add a row before adding a state.
- **The saved role, always.** The role part names the task's role as
  saved, never the one an agent started with: a switch is live from the
  agent's next request. What cannot be live (secrets a running agent has
  no slot for, `broker_counts.pending`, including every secret for an
  agent that blocks the Keychain but has no broker) reads "restart to
  apply", and the popover's banner says it in the picker line's words
  (what waits, what some agent or host already uses), or names the whole
  role when no running agent uses any of it (`broker_counts.serving`
  empty).
- **No poll of its own.** The chip reads FooterBar's 2s tick, which polls
  `broker_counts` while the task has a role or blocks the Keychain (so an
  agent switched to No secrets keeps its tail), and only writes a reply
  that changed (`sameCounts`, bear trap 8). For the active task the tick
  also fetches its role shells' counts (so a background
  shell's suspicious or blocked rows reach the tail; the tick runs for an
  uncaged task too while it has a role shell). Its one subscription is
  `useShellRoles` (the roles list, cheap). The settings popover mounts
  only while open and does not poll; Activity polls once (1.5s) only
  while open, its task active and the window visible, and keeps the old
  object when a reply's fingerprint did not change.
- **One line per row, one row of filters.** Activity's table is
  `table-fixed` (when, times, kind, what, action); cells truncate instead
  of wrapping. Anything that would not fit in a column (why, the rule, the
  process, who) lives in the row's detail, opened by a click, so no column
  is ever too narrow to read.
- **Decisions stay on screen.** An allowed row is kept even after Rust
  drops the deny, green, with its Allow turned into the undo. Colour is
  status only: the row's stripe and the detail's action box are amber
  (blocked), green (allowed) or red (suspicious). Filters beyond Show are menus
  naming their value, so the bar stays one row however many shells or
  roles there are. `secrets-task.e2e.ts` measures both.
- **Glyphs are holdovers, never new.** Settings rows lead with the glyph the
  chip, the sidebar and the task menu already use: the shield (its fill and
  colour are the mode), the key in the role's colour, the bolt for YOLO,
  the container for Docker. The lock for the store block is the one
  addition, since that checkbox never had a glyph.
- **Under 560px** the mode label, the role name and "restart to apply"
  drop; the icons and the tail stay, since the tail is what needs you.
- **One glyph language for a role**, wherever it shows: the key in the
  role's colour (chip, settings, `TaskRoleKey` in the sidebar row and title
  bar), the dot in lists and menus. Role colour = applied, amber = set but
  cannot apply, red = something suspicious, nothing = no role.

## Scheduled queue messages (GH #300)

The queue popover's "Send after" row (Next turn / Tomorrow / In 3 days / In a
week / a date) turns a message into a scheduled one. The promise, stated under
the picker and never stronger: **sent the next time this chat is open and idle
on or after the date.** Nothing fires on its own. There is no daemon and no
Rust timer; with the app closed, `open -a Termic && "$TERMIC_CLI" send <task>
--resume -p "..."` under launchd is the headless route.

- **Dates are local midnight.** A preset or a picked date resolves to the start
  of that day, so "in a week" made at 14:05 still sends when the chat is opened
  at 09:00 that day. A date input is parsed as local, not UTC
  (`localDateValue`), which would be a day early west of Greenwich.
- **The drain** (`sendNextQueued` in TerminalPane, rules in
  `lib/scheduledQueue.ts`'s `pickQueueItem`): a due scheduled item sends
  whether or not the queue is active; a future one is skipped so ordinary items
  behind it still drain; future items do not keep the loop "running" and
  suppress the "Message queue finished" toast. A respawn pauses ordinary items
  and leaves scheduled ones alone, because a reopened chat is exactly when they
  exist.
- **A scheduled send waits for readiness**, like `seedPromptWhenReady`: it can
  be the first thing typed into a session resumed seconds ago, and claude's
  startup dialogs eat keystrokes (its trust picker answers `No, exit` on the
  submit). `blocked`, `lost`, a PTY swap, a turn the user started during the
  wait, or a missing echo all KEEP the item for the next try. It is removed and
  the file rewritten only after the write lands. More than an hour late toasts
  "Scheduled message sent (due N days ago)"; the prompt text is never changed.
- **Two kicks.** The PTY coming up (`tabPtyLive` in the queueKick effect's
  deps) covers reopening a chat. For a chat already open when the date passes,
  `lib/scheduledTicker.ts` walks mounted tabs once a minute and bumps
  `queueKick` only on a live, idle tab with a due item; a pass with nothing due
  writes nothing to the store. Not per-tab `setTimeout`s: past ~24.8 days the
  delay overflows, and timers do not track sleep.
- **Closing** a secondary or pane agent tab that holds scheduled messages asks
  "Delete scheduled messages?" even with the close confirm turned off, because
  the Resume list does not bring them back. The main strip tab stays durable
  when closed, so it does not ask.

Must be checked by hand whenever the readiness path changes: a resumed claude
session that shows an update or trust dialog at startup. No suite catches a
prompt typed into a splash screen.

## Scheduled tasks (GH #300)

Recurring agent runs: a daily dashboard check, a morning triage. The one-shot
half of #300 is the queue's "Send after" above; this is the recurring half.

**A schedule is a parent task.** `Task.schedule` lives on the parent's record
(see data-model.md), so it rides the task file: profile-scoped, paused while
the parent is archived, back on restore. The parent leads the sidebar group
its runs join, collapsed when the schedule founds it, and is created
UNMOUNTED: its agent starts when someone opens it, so a schedule costs
nothing between runs. Its own agent tab is where the user talks about the runs.

**Each run is a new task**: the project's main checkout, never a worktree
(no branch, no disk, no setup script, and a plain folder has no worktree
mode), named for its slot (`grafana-check 2026-09-28 09:00`, de-duplicated
with `(2)`), created with what `runSpecFromParent` derives and mounted but
never activated. Its prompt gets one appended instruction naming the exact
report file to write (`lib/schedules/runSpec.ts reportInstruction`). The
prompt goes in through `lib/agentDelivery.ts`, the same delivery `termic new`
uses, so the readiness rules are one implementation.

**The clock** (`lib/schedules/runner.ts`) is one JS interval on the
`initPrStatusPoller` model, next to the queue-message ticker: started by
`initSchedules` after `loadAll`, one pass at once and then every minute. A
pass with nothing due reads the task list and writes NOTHING (a count test
in `runner.test.ts` injects the regression). The decision is
`decidePass` (`lib/schedules/slots.ts`), pure and driven by an explicit `now`:

- **Grace window, 15 minutes.** A slot first seen within it fires; later, it
  is missed. No timer runs while the Mac sleeps, so a Mac that wakes at 09:03
  still gets its 09:00 run.
- **Missed stays missed**, recorded as one streak entry ("Missed 3 runs"),
  never rung. "Run once at launch if a run was missed" fires one run however
  many slots passed.
- **Overlap is skipped**: a slot due while the previous run is still in
  flight (working, or waiting on input) is recorded as skipped. The overlap
  lock is an in-memory map of in-flight runs, so after a relaunch nothing is
  in flight.
- **`last_slot` only moves forward**, and a slot is recorded BEFORE its run
  is created, so a crash costs one run instead of running it twice. A second,
  per-session guard (`actedSlot`) covers a stale `last_slot` after a lost
  load-modify-save. Creating, re-enabling or re-timing a schedule starts
  `last_slot` at the latest slot already passed.
- **Refused at fire time, not only in the dialog**: a parent switched to
  Docker, an agent with no done signal, a deleted prompt-library entry. Each
  records `failed` and creates nothing. A Docker parent's runs never fall back
  to the host.

**When a run ends** (`lib/schedules/watcher.ts`): one subscription that
costs a `Map.size` check per store write while no run is in flight. It
records what a run has been through on every write but DECIDES in a
microtask, because one agent event can be several writes: `goAttention`
sets `done` and only then marks the attention (gotchas.md). Done: `fired` if
the report file exists, else `no_report`, and the run is stopped unless it is
on screen. Attention: `needs_input`, the run stays live and keeps the
overlap lock. A PTY exit without a done: `failed`. Idle after working ends
the run at once only while it is on screen (a done the user acknowledged by
watching). Off screen it proves nothing at first, since a title-driven agent
goes idle 5s before its done, so the run stays in flight; idle that long after
working (`IDLE_SETTLE_MS`, 2 minutes, checked on the runner's minute tick)
settles it by the report without stopping it. That is what frees a run the
20-minute ceiling gave up on. After each run, runs past `keep_runs` are
archived with `skip_scripts` and report retention is applied.

**One notification per run**, through the same OS path and Settings switch
as every other: "Report ready", "Finished without a report", "Needs your
input", or why it failed, titled with the schedule's name.
`useAttentionNotifier` mutes the generic banners of a run's tabs while it is
in flight, so a run never rings twice. The unread mark still appears.

**Opening a finished run** puts its report in front of the user, once per run
per session: a Markdown report as a rendered tab (`mdView: "preview"`) in
front of the agent tab, and only after the agent tab exists (a tab opened
first would stop `ensureDefaultTab` restoring the agent); an HTML report in
the browser configured for previews, never in the webview, which sits outside
the sandbox. The Scheduled view's link opens either one on request.

**Surfaces.** A **Scheduled** entry in the primary nav (fourth, after
Kanban; Settings -> Appearance -> Sidebar's "Scheduled" picks Off, With
schedules or Always, `scheduledNav` in prefs, Always by default, and "With
schedules" counts a paused schedule because the view is where it is switched
back on) opens `views/Scheduled.tsx`: each schedule's agent, name, project,
cadence, next run, last outcome (a fired run reads as its report's title,
linked), an enabled switch, Run now, edit, delete, and its history. Delete
asks, with "Also archive related tasks and delete reports" unticked
(leaving the parent and its runs as ordinary tasks by default; ticked,
it archives the parent and its runs with skip_scripts and deletes the
reports). Renaming a schedule renames its parent too while the
parent still carries the schedule's old name, so the sidebar group (which
shows its lead's name) agrees; a parent with a name of its own keeps it.
**Once.** The dialog's cadence has a fourth choice, Once, which adds a date
input (default tomorrow, `min` today) next to the time. It exists because a
date the schedule runs on is not a weekday: "27 October" has no preset. Create
refuses a moment that has already passed ("Pick a date and time that are
still ahead"), since `initialLastSlot` would stamp it as done and it would
never run; an edit that leaves a past one-off untouched is let through. It
also refuses a time the date does not have, the hour the clocks skip at
spring-forward ("That time does not exist on that date"), which `onceSlot`
would otherwise move an hour on without saying so. Both rules are
`onceProblem` in `src/lib/schedules/slots.ts`, which `termic schedule set` and
MCP `schedule_set` go through too (`scheduleCli.ts`), so the three agree; the
date's shape and calendar validity are also checked before the socket by
`termic_proto::schedule_date_problem`, shared by the CLI and the MCP tool.
After it acts the row reads "Done", not "Paused": nothing is switched off,
there is simply no next slot.
`ScheduleDialog.tsx` creates one with a new parent
(project, name, agent and model, prompt or library entry, cadence, the
Seatbelt sandbox and YOLO seeded the way New Task seeds them, catch-up,
runs to keep, report retention) or from a task's "Schedule..." menu item,
where the agent settings are the task's and are not asked for. A Docker
default seeds no sandbox at all and Create waits for a choice. The dialog
takes the two widths New Task used to (`max-w-xl`, or `max-w-[72rem]` with a
right column): picking a Seatbelt mode for a new parent opens the cage's allowed
paths and hosts beside the form, seeded from the app-wide and project lists
and editable for this schedule, exactly as New Task does. Size it with
`max-w-*`, never `w-*`: AppDialog's own `max-w-md` caps a bare width, which is
how the dialog shipped 448px wide while asking for 560. "Schedule..."
is disabled on a Docker task with the reason written on the item, and is
offered only for agents with work-done detection. The dialog and the view
both state the ceiling in one line: runs happen only while Termic is running
(a window, or the menu bar), and with profiles only while that profile's
window is open, because closing a non-root profile window destroys its
webview. With desktop notifications off, the dialog says so and links to
the switch.

## Settled detection / notifications

TerminalPane samples `term.buffer.active` every 3s, FNV-1a hashes the visible viewport, marks tab "settled" after 2 identical consecutive samples. Resets on user input. `markAttention(wsId, tabId, reason)` never marks the active tab in the active task. `useAttentionNotifier` suppresses OS notifications for every tab in the focused task. Desktop notifications off by default. Clicking a banner only brings the window forward: it never changes the active task or tab (the old focus-edge router jumped on any refocus within 15s of a notification, including a plain cmd-Tab). The unread dot is what points at the tab; the user does the switching.

## The work badge, and the fourth thing it can say

The full state list, including what each one draws and whether it rings,
is [agent-states.md](agent-states.md). This section is the rendering
rationale.

Three states and a qualifier, not four states. `workState` stays `idle` /
`working` / `done`; `delegatedWork` on the tab says what the agent handed off
and has not finished, and it changes what two of the three MEAN:

- `working` + delegated: the model loop has STOPPED and the agent is waiting
  on its own subagent. The turn is running but nothing is being computed, so
  the spinner is replaced outright by `BackgroundRing`: a dashed ring
  turning once every 8 seconds. A 1s spinner claims a model is running and reads as
  a hang long before the two-hour monitoring agent it will eventually be
  sitting on. Alive, not busy.
- `working` + delegated `partial`: some of that work reported back and the
  rest runs on. An outlined blue dot, the done colour without the fill,
  because it is the same event as a done except that it is not over. It
  outranks done in the chain and rings nothing.
- `done`/`idle` + delegated: the turn ended and left a shell running. The
  badge is the ordinary blue bullet and the tooltip names the leftovers. An
  idle tab is the correct rendering here, and it is what the user was owed and
  not getting: before this, that turn's done was swallowed for the rest of the
  session (docs/agent-hooks.md "Delegated work").

Why not a fourth `workState`: `taskWorkState`, `waitingAgents`,
`cliAgentState` (whose `work_state` is a PUBLISHED CLI contract, and where
`waiting` already means attention), the sidebar, the tab bar and the dashboard
would all have to learn a member none of them has an opinion about. Only the
renderers, the notifier and the queue gate care.

There is a FOURTH rendering, and it is the one that makes the others worth
having: `idle` + delegated, the same dashed ring. A done on the tab you are looking
at is acknowledged straight to idle (`isUserWatching`: the tab on screen, the
window focused, and input in Termic within `WATCH_IDLE_MS`, 2 minutes, so a
window left frontmost while you walk away does not count), and idle draws no
badge at all, so without this the decoration is invisible in the common case
and a task with two subagents running looks exactly like an inert one. It is
last in every precedence chain: failed > attention > partial > done >
working > delegated > dirty, and `taskWorkBadge`'s rungs in the same order. Gated on
`settledHighlight`, not on `workingIndicator`: it is not a spinner and claims
nothing is being computed.

Both marks are SVG rings with a 2px stroke, and that is a DPI fix rather than
a style. The spinner used to be a CSS `border-radius` ring at `border-[1.5px]`,
which is exactly 3 device pixels at 2x and a HALF pixel at 1x: crisp on a
retina display, thin and smeared on anything else. 2px is whole-pixel at both.
The spinner also gained a faint full track under its arc, because hiding a
quarter of a ring by making one border transparent reads as a ring with a bite
out of it, where a track plus a brighter arc reads as one object with a
highlight going round it. `data-mark` says which mark is drawn, since the two
are no longer distinguishable by their CSS.

Surfaces: the tab strip (`TabBar`), the expanded sidebar row's per-tab badge,
and the COLLAPSED sidebar row plus the dashboard through `taskWorkBadge`. The
collapsed row matters most: the tab strip only helps inside the task you are
already in, and a dev server left running is something you go looking for from
outside. All of them carry `data-delegated="<label>"` next to
`data-work-state`. A separate
attribute rather than a fifth state value, because it accompanies two of them
and a spec needs to tell those apart. Opacity rather than a colour swap, for
the reason in this file already: `transition-colors` never repaints a themed
colour in WKWebView.

## Settings: where a feature's row belongs

Agent hooks sits under **Agents & Terminals**, not Notifications, and the route
there is worth recording because the first answer was wrong.

The case for Notifications was real: the four settings there (desktop
notifications, completion sound, the done indicator, the in-progress spinner)
are all downstream of work-state detection, and hooks is where that detection
comes from. True, and beside the point. Notifications is where you choose
whether to be TOLD; hooks is how termic KNOWS, it writes into the agent's own
config, and it changes how that agent behaves.

The tell was the cross-reference. Placing it under Notifications required a
signpost on the Agents page pointing at it, which is usually evidence a thing
is in the wrong place: nobody looking for "how does termic know what claude is
doing" opens Notifications. The pointer now runs the other way, from the four
indicators to the thing that decides them, which is the direction that needs
explaining.

**Hooks and the terminal patterns are one setting, "Agent state", on each
agent's card.** They were two: the hooks table above the tabs, and a "Work-done
detection" group at the bottom of every card (a switch over four regex fields),
written before hooks existed. Hooks replace that detection at runtime (once
installed and proven on a pty nothing else may end a turn, agent-hooks.md
"Hooks own the turn"), and nothing on the page said so: a card with hooks
installed still showed four fields that looked live.

The section now leads with its SOURCE (`AgentHookSource.tsx`,
`hookSourceState`), and everything under it follows from that line:

| source | the card says | patterns |
| --- | --- | --- |
| `hooks` | reported by the agent, hooks replace terminal detection; Remove | folded, labelled "fallback, not in use" |
| `available` | guessed from the terminal, hooks recommended; Install, in amber | open, "in use" |
| `blocked` | the agent's own `disableAllHooks` stops them | open, "in use" |
| `terminal` | no hooks exist for this agent (cursor, a custom CLI, most agents on Windows) | open, "in use", and no warning colour: it has done nothing wrong |
| `absent` | the CLI is not on PATH | open |

Rules that came out of building it:

- **The switch is `work_done` and means "track this agent at all".** It gates
  the hook-reported state too (`workDoneCapable` is the single gate, and the
  queue and scheduled runs read it), so it sits above both sources rather than
  being one of them. Off, the source row and the patterns are not rendered.
- **A fallback is folded, not removed.** The patterns still apply before a
  tab's first hook arrives and when a hook cannot deliver (Docker transport),
  and the disclosure says exactly that when opened.
- **Antigravity gets a footnote.** It has no hook for a permission prompt, so
  "needs you" still comes off the screen; "hooks replace the terminal" would be
  false for it without the note.
- **The output-matching switch is not drawn until a pattern exists.** Disabled,
  it rendered as a grey dot with no track.
- **One colour for switches.** These two were `--color-ok` green among accent
  switches, which read as a different kind of control.

What is left above the tabs (`AgentHooksBlock.tsx`) is the fleet control: the
"Install hooks for every agent" switch, the coverage count, and, while any
wirable agent is still guessed at, a line naming them. That line is the
recommendation: amber when some agents are wired and others are not, ordinary
dim on an untouched install. Its names, and the rows behind the chevron, are
links that select the agent's tab and scroll to its Agent state section; they
carry no install button, so there is one place per agent to act. Both read
installed and supported from the store (`agentHooksInstalled`,
`agentHooksSupported`), the same read a live tab uses, so the block, the cards
and the terminals cannot disagree. The link out of Notifications does not gate
on which agents are supported; the cards are the authority on that.

## Notifications (toasts)

`useUI().pushToast(msg, kind, opts)` raises a card in the bottom-right stack
(`src/components/ui/Toaster.tsx`). The card is `ToastFrame`: an icon tile and
the text on the left, and on the right edge a column of buttons one under the
other (Dismiss on top, then the actions), as macOS draws a notification with
actions. `opts.title` puts a bold
heading over the message, `opts.icon` replaces the kind's icon (a merge
notice carries a merge icon, never the warning sign), and `opts.action` /
`opts.actions` add buttons, the first in accent. A click runs the callback
and dismisses the card. Dismiss heads every card's column; there is no X. `sticky` cards never time out; the rest go
after `ttlMs` (3.2s by default), with the time left drawn as a faint fill
draining out of the Dismiss cell (`termic-toast-countdown`, its
`animation-play-state` paused whenever the card's timer is).

**Muting.** A toast that passes `opts.notice` (a key from `lib/notices.ts`)
gets a round "..." on its top-right corner (on hover) whose
menu holds "Don't show this again", and a muted key
is never pushed (`isNoticeMuted`, read from storage so the UI store does not
import prefs). Settings > Notifications opens with **In-app notices**: every
key, drawn as the real `ToastFrame` with sample text beside its switch. A new
notice that should be mutable needs a key in `NOTICES`, a label and a sample
in `NotificationsSection.tsx`, and `notice:` at its call site. Whether a PR
merge is acted on at all stays per project (`on_pr_merge`).

**Stack.** Collapsed, the newest card sits in front and two older ones peek
out below it. Hovering the stack, or opening a card's menu (it renders
outside the stack, so moving onto it is a mouseleave), fans it out, shows
Clear all, and pauses every timer; each resumes with what it had left. Cards
slide in from the right and back out: a dismissed card stays mounted for the
220ms exit, so `toasts` in the store and the DOM disagree for that beat. Only
`transform` and `opacity` animate. Covered by `e2e/specs/toasts.e2e.ts`,
which hovers with synthetic `mouseover`/`mouseout` and opens the menu with a
synthetic `pointerdown`, because the macOS e2e window is hidden and a real
pointer never reaches it.
