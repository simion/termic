# Keyboard shortcuts

## Architecture

`src/lib/shortcuts.ts` is the single source of truth: `ShortcutId` union +
`SHORTCUT_DEFS` (each: `id`, `group`, `defaultBinding`, which is null for a
command that ships unbound, and an optional `gesture`; see "Gestures" below).
Hold-and-tap gestures live beside it in `GESTURE_SHORTCUTS`. A `Binding` is
`{ cmd, shift, alt, key }` where `cmd` folds Cmd=Ctrl, `key` is a normalized
token or `"1-9"` sentinel.

The rows' **wording is not in that file**: labels, hints and the mode select's
options are locale entries (`settings:shortcuts.defs.*`), reached by id
through `src/lib/shortcutCopy.ts`. The Shortcuts page and the cheat sheet both
draw the same rows, so one copy is the only way they cannot disagree, and a
new `ShortcutId` is a compile error until it has a key there. A dynamic key
like that is invisible to `usedKeys.test.ts` (it reads literals) and to
`parity.test.ts` (it only compares en against zh-CN), so
`shortcutCopy.test.ts` is what pins it: every id resolves to a label in both
languages, the hint set matches across them, and no copy is left behind for a
row that no longer exists.

**Adding a shortcut** = new `ShortcutId` + `SHORTCUT_DEFS` entry + `case` in
`useShortcuts` (for global ones). Help modal and settings editor are
data-driven from `SHORTCUT_DEFS`.

## Runtime

- **Resolved bindings** in prefs store (`usePrefs(s => s.shortcuts)`):
  `DEFAULT_BINDINGS` merged with localStorage overrides. Mutate via
  `setShortcut`/`resetShortcut`/`resetAllShortcuts`.
- **Global handler** (`src/hooks/useShortcuts.ts`): one `keydown` listener,
  matches via `bindingMatches(e, binding)`.
- **Contextual shortcuts** (need component state) handled inside the component
  with a capture-phase listener that `stopPropagation`s only when it claims
  the key. Shared chord meaning different things by context is expected, not a
  bug.
  - A component that stays MOUNTED while off screen (every visited task, every
    open tab) must gate that listener on an app-wide claim, not "am I laid
    out". Several instances answer the latter yes at once, and capture +
    `stopPropagation` means the loser doesn't just misfire, it eats the chord
    from whoever should have had it. Store state can't finish the job either:
    it doesn't model the bottom split, the right panel, or a modal on top. See
    the ⌘F bullet in [gotchas.md](gotchas.md#reactzustand-traps).
- **Help modal** (`ShortcutsHelpDialog`, triggered by `open-shortcuts`):
  read-only, grouped by `GROUP_ORDER`. Edit button jumps to Settings →
  Shortcuts.

## Mouse side buttons (GH #442)

The back and forward buttons (DOM `button` 3 and 4) are bindable, as the
key tokens `Mouse4` and `Mouse5`, with or without modifiers. There is no
mouse path through the registry: `useShortcuts` listens for `mousedown` in
the capture phase and re-dispatches a side-button press as a `keydown` on
`window` (`mouseAsKeydown` in `lib/shortcuts.ts`). The Settings recorder,
`bindingMatches`, the conflict check and the chip labels ("Mouse 5") then
treat it as any other key. A press some shortcut claimed is cancelled, so
WebKit does not also read it as back / forward. Left, middle and right are
not offered: they are clicking, pasting and the context menu. A bare side
button is a valid binding, like an F-key, because it types nothing.

The e2e case dispatches a synthetic `MouseEvent`, which proves the bridge
and not that a given WebView delivers a hardware side button as `button`
3 / 4. That half is a manual check per platform.

## What "Cmd" is on each platform, and what a real key looks like

One table serves all three platforms. `Binding.cmd` is Cmd on macOS, and off
macOS it is Ctrl OR the Windows / Super key (`eventCmd` in
`lib/shortcuts.ts`). The second half is what makes shortcuts usable from
INSIDE a terminal there: plain Ctrl+letter is the shell's (Ctrl+J is a line
feed, Ctrl+P is readline's previous line), so the terminal keeps all of them,
and of the Ctrl chords only the handful in `PASS_TO_APP` that also carry Shift
or Alt are handed to the app. Win+J on Windows and Super+J on Linux toggle the
terminal panel from a focused terminal exactly as ⌘J does on a Mac.

Three things a real key does on Linux that a synthetic `KeyboardEvent` never
shows. All three were measured with real X key events against WebKitGTK 2.52,
and `e2e/specs/shortcuts-linux.e2e.ts` presses every binding that way:

- **Super is never reported as a modifier.** Super+J arrives as `key: "j"`
  with `metaKey: false`, and `getModifierState` is false for `Super`, `OS`,
  `Meta` and `Hyper` alike. What does arrive is the Super key's own keydown
  and keyup (`key: "Super"`, `code: "OSLeft"`), so `shortcuts.ts` tracks the
  held state from those and clears it when the window loses focus (GNOME
  takes the focus, and the keyup, when Super is released alone). A press
  also lapses 1.5 s after its keydown, renewed by each key pressed while it
  is held: a keyup can vanish while the window keeps focus, and a stuck flag
  made every letter a shortcut (D split the pane) and every focused terminal
  drop its keys until the user switched windows. A terminal asks
  `superIsHeld()` in its key handler and returns false, or the bare letter
  is written to the PTY.
- **Shift+Tab is `key: "Unidentified"`** (X's `ISO_Left_Tab` keysym). Anything
  that means Tab reads `isTabKey`, which falls back to `code`. ⌃⇧⇥ never
  walked backwards before it did.
- **Shift turns punctuation into another character.** ⇧⌘[ arrives as `{`, so
  the default previous / next tab chords never matched. `eventKeyToken` takes
  Shift's effect back out, and a recorded binding stores the key, not the
  character.

Settings → Shortcuts says so on Linux (`shortcuts.terminalNote`), and draws
its key chips in the platform's order: `bindingGlyphs` emits Ctrl, Alt, Shift
off macOS, the order `bindingText` already printed, where the chips used to
read "Shift Ctrl A". Copy and paste in a terminal are the terminal's own (they
are handled in its key handler, before the Super guard), so Super+Shift+V
pastes like Ctrl+Shift+V does.

**Off macOS a terminal gives the app every chord that carries Shift or Alt
with Ctrl** (`isAppChordInTerminal`), and keeps plain Ctrl+letter for the
shell. That was always the stated rule and used to be applied to four
hand-picked shortcuts, so Ctrl+Alt+Left (pane left) or Ctrl+Alt+P (prompt
palette) pressed in a terminal went to the PTY as an escape sequence. The
terminal's own two are excluded: copy and paste. Ctrl+Shift+F is not among
them: it used to be the terminal's find, which made find-in-files unreachable
from the place focus nearly always is, so it goes to the app like any other
chord and a terminal's find is Ctrl+Alt+F.

**The desktop takes some chords before any application sees them**, and which
ones is a fact about the desktop, read here from GNOME's own settings on
Ubuntu 26.04 (`gsettings list-recursively | grep '<Super>'`), not from memory:

- Super+1 to 9 and Super+0 (dock applications), Super+A, D, H, L (lock), M, N,
  O, P, Q, S, V, Super+Tab, Super+Space, Super+arrows, Super+Page Up / Down.
- Super+Alt+Up / Down and Super+Alt+Left / Right.
- Ctrl+Alt+Up / Down (workspaces), Ctrl+Alt+T, Ctrl+Alt+Tab.

What that costs Termic on that desktop:

| Shortcut | Default | From inside a terminal |
| --- | --- | --- |
| Previous / next task | Ctrl+Alt+Up / Down | Nowhere: GNOME keeps both this and the Super form. Alt+Up / Down (sidebar row) does the same job outside a terminal; otherwise rebind |
| Pane left / right | Ctrl+Alt+Left / Right | Ctrl+Alt+Left / Right (the Super form is GNOME's) |
| Jump to tab 1 to 9 | Ctrl+1 to 9 | Not reachable: Super+digit is the dock's |
| Focus main agent, split right, new task, file finder, task finder | Ctrl+L, D, N, P, O | Not reachable: the shell keeps the Ctrl form and GNOME the Super one |
| Zoom reset | Ctrl+0 | Not reachable (Super+0 is the dock's) |
| Everything else | | Super+key, or Ctrl+Shift / Ctrl+Alt+key |

Those rows are a property of the default bindings on one desktop, not a bug in
the matcher, and every one is rebindable in Settings → Shortcuts. Choosing
Linux-specific defaults that avoid them is an open decision.

A grabbed chord must not leave Super "held". Measured under a window manager
that grabs Super+L and Super+Alt+Down (openbox with those two bound): the page
sees Super go down, never sees the grabbed key, sees Super come up, and the
next plain `j` is typed. Where the key-up is lost instead (the compositor
takes the focus with it), losing focus clears the flag.

Alt was considered as a second stand-in for Cmd and rejected: inside a
terminal Alt+letter belongs to the agent (Claude Code's Alt+T and Alt+P,
readline's Alt+B / F / D).

## Code navigation keys

The five editor jumps (`go-to-definition` F12, `find-usages` ⇧F12,
`go-to-implementation` ⌥⇧B, `go-to-type-definition` ⌥⇧T, `file-structure`
⌘F12) are ordinary `SHORTCUT_DEFS` entries, so they appear in the help sheet
and in Settings → Shortcuts like anything else. They were five literal key
strings in a CodeMirror keymap: they worked for whoever already knew F12,
could not be found, and could not be changed.

They stay a **CodeMirror keymap** rather than moving to the window handler,
because they must fire only while an editor has focus (F12 in a terminal
belongs to the terminal). `bindingToCmKey` converts a `Binding` into
CodeMirror's notation, and the keymap is built per editor mount, so a rebind
takes effect on the next open rather than instantly.

Two defaults are deliberately NOT IntelliJ's. ⌥⌘B (its go-to-implementation)
already toggles the right sidebar here, and the editor's copy fired on top of
it; the duplicate-chord test in `shortcuts.test.ts` is what surfaced that. ⌃⇧B
cannot be expressed at all, because a `Binding` folds Ctrl into Cmd and it
would read as ⌘⇧B on a Mac.

**F12 needs no modifier**, which is why `isValidBinding` exempts F1-F20: a
function key types nothing, so it cannot swallow input.

They live in their own **Code navigation** group, named after the feature and
therefore after the type-checking switch (`shortcutGroupLabel` in
`lib/shortcutCopy.ts`, the one group heading that is not a locale entry). Back
/ Forward stay in Navigation: they walk a folder listing's trail as well as
the symbol trail, so filing them here would describe half of what they do.

## Gestures, and the one command with no default chord

Two triggers in the app are not a chord. Recently used tabs is the user's to
set, modifier and key. Double-Shift is not rebindable (see below); what is
the user's is when it applies, and Search everywhere has an optional chord
beside it.

**Search everywhere** is an ordinary `SHORTCUT_DEFS` entry
(`search-everywhere`, group Code navigation) with `defaultBinding: null` and
`gesture: "double-shift"`. It ships **unbound**: every free chord is
somebody's muscle memory, and double-Shift already answers "how do I open it"
for everyone else. Recording a chord is optional, and the chord and
double-Shift are independent: either can be off while the other works. Its row
in Settings carries the chord recorder ("Not set" while unbound) and, beside
it, the double-Shift mode select. A recorded chord is in `PASS_TO_APP`
(TerminalPane), so it reaches the app with a terminal focused, the way
double-Shift does (that one is tracked on the window, so it never needed
passing). That holds as recorded only on macOS, and only for the Cmd press:
`terminalPassesToApp` leaves ⌃R with the shell even when ⌘R is bound, because
`bindingMatches` folds Ctrl into `cmd` and useShortcuts bails on a Mac Ctrl
chord in a terminal, so a handed-over ⌃R reached nobody. Off macOS a chord is
taken from a terminal only if it carries Shift or Alt; a plain Ctrl+letter
stays the shell's.

`defaultBinding: Binding | null` and
`BindingMap = Record<ShortcutId, Binding | null>` are what make that
possible. `bindingMatches` treats null as no match,
`bindingsEqual(null, null)` is true (so the reset button stays hidden
while the row is at its default), reset puts null back, and `loadShortcuts`
reads a stored null as "no override" (the whole map is persisted on every
change, so null is only ever the default, and a default added later still
reaches the profile). Only a command with another way in may ship unbound;
`shortcuts.test.ts` pins that list to `search-everywhere` (double-Shift) and
`review-pr` (Review a PR, reachable from the command palette and the
project `+` menu). Every consumer of
`shortcuts[id]` was moved onto the nullable type by the compiler, so a new one
has to handle "unbound" too.

**Recently used tabs** is a `GESTURE_SHORTCUTS` entry (`recent-tabs`,
`control: "hold-tap"`): a recorder for a `HoldGesture` plus the Off / On
select (`prefs.ctrlTabMode`, which keeps its historic name so stored prefs
carry over). It cannot be a `SHORTCUT_DEFS` entry, because a `Binding` folds
Cmd and Ctrl into one flag, and it needs keyup (see the next section).

The cheat sheet (Keyboard shortcuts in the palette) prints what each
currently IS: the recorded hold gesture (dropped while Off), and for
Search everywhere the chord if one is set plus the
double-Shift mode's own label if it is on, dropping the row only when both are
off. A sheet printing something inert is an instruction to press nothing.

**Double-Shift cannot be rebound, so what Settings offers is WHEN it
applies** (`prefs.doubleShiftMode`, the select on the Search everywhere row):

| mode | label the reader sees | |
| --- | --- | --- |
| `off` | Off | never |
| `left` | Double left Shift | **the default** |
| `outside-terminal` | Double Shift, not in a terminal | never while a terminal has focus |
| `any` | Double Shift | JetBrains' own behaviour |

Every label names the WHOLE gesture, and the row prints nothing else beside
the select. It first shipped reading "Double tap, left" next to a select
saying "Left Shift only": the same gesture named twice, in two vocabularies,
neither half meaning anything alone. `DOUBLE_SHIFT_MODES` is the one list, and
the command sheet prints the current mode's label from it, so the two
surfaces cannot word it differently. The recently-used-tabs select is the
exception and reads plain Off / On: its keys are on the recorder right beside
it, and since they can be any modifier and key, an option naming them could
not stay true.

The reason double-Shift needs a setting at all: this is two taps of the key
that starts every capital letter, and there is no other key to move it to.
The right-hand Shift is the one a touch typist holds for left-hand capitals,
so excluding it keeps the gesture while dropping the hand the accidents come
from, and under `left` a right-Shift press CANCELS a half-finished tap rather
than being ignored (left-right-left inside the window is typing, not a
request).

The location test is written as "not the right-hand one", never
`location === 1`: a synthetic event carries location 0, and a rule demanding 1
would turn the gesture off wherever the location is not reported.

### Conflicts

`conflicts(binds, gesture, ctrlTabMode)` in `lib/shortcuts.ts` is the one rule
set, pure and tested, and the Shortcuts page only draws its answer:

- **chord vs chord:** two rows on one signature, unless
  `NON_CONFLICTING_GROUPS` says they cannot both be live. Unbound rows clash
  with nothing.
- **gesture vs chord, only while the gesture is on:** a chord on the gesture's
  key with the same modifier, Shift either way (Shift
  reverses the walk, so ⌃⇧⇥ is the gesture too). The modifier is the one
  the chord is pressed with: a `cmd` chord meets a Cmd hold on macOS and a
  Ctrl hold elsewhere, an Option-only chord meets an alt hold, and a digit
  meets `jump-to-tab`'s 1-9 range. On macOS a Ctrl hold meets no `cmd`
  chord: `bindingMatches` would also accept ⌃; for a ⌘; chord, but ⌘; itself
  keeps working, so flagging it warned about nothing. Both rows are flagged
  "(the gesture wins)": the gesture's capture listener runs first and stops
  the event.
- **double-Shift vs anything:** never, it has no key.
- **Tab in a chord** never gets that far: `isReservedKey` refuses it in the
  chord recorder ("Tab cannot be part of a chord. Recently used tabs can use
  it."), because a `{cmd:true, key:"Tab"}` binding would fire on every ⌃⇥.

## Recently used tabs (⌃⇥ / ⌃⇧⇥, recordable)

Hold Ctrl, tap Tab to step back through the places you were actually looking
at, Shift to step the other way, release to land. A "place" is a
`(taskId, tabId)` pair, so it crosses tasks: used inside one task it degrades
into cycling that task's tabs.

It exists because every other navigation key here is POSITIONAL (⌥↑/↓, ⌥⌘↑/↓,
⌥⌘←/→, ⌘1..9), and none of them answers "take me back to the thing I
was just looking at". With eight agents open that is the question you ask
most, and the tab two slots to the left is not the tab you were in.

**Why it is not a `SHORTCUT_DEFS` entry.** A `Binding` cannot express it:
`bindingMatches` folds Cmd and Ctrl into one flag, so the nearest thing the
table could hold is `{cmd:true, key:"Tab"}`, which renders as ⌘⇥ and is dead
on macOS. It is also hold-and-tap rather than one chord, and it needs `keyup`,
which nothing else in the app does. `isValidBinding` therefore refuses Tab
outright (`isReservedKey`) — without that, recording ⌃⇥ as a chord would store
that half-dead binding and fire it on every press of the gesture, forever, on
top of the gesture itself.

**Both halves are recordable.** The gesture is a `HoldGesture`
(`{ hold: "ctrl" | "alt" | "cmd", code, key? }`, `lib/shortcuts.ts`), stored
as JSON in
`prefs.recentTabsGesture` (localStorage `recentTabsGesture`, synced). Absent
means ⌃⇥, so no profile needed a migration. It is read through
`readHoldGesture`, which turns anything unreadable, anything the recorder
would refuse, and a Cmd gesture on a platform without Cmd (synced from a Mac
to Linux) into the default, at read time only: the stored value is never
rewritten, so the Mac it came from keeps its choice. A well-formed gesture
refused that way is kept as `prefs.recentTabsGestureRefused`, and the Settings
row says so ("⌘; is saved but cannot be used here, so ⌃⇥ is in use") beside
the reset button; resetting is the one thing that writes over the stored
value, because it is the user choosing the default here.

The tapped key is recorded as **`KeyboardEvent.code`**, the physical key, not
`key`. With Option held, macOS turns letters into other characters and ` into
a dead key (`key: "Dead"`), so `key` would record something different on every
layout and never match its own next press. The modifier is matched by
`holdHeld` (exactly that one modifier down, Shift aside; Alt excludes AltGr)
and the landing by `holdReleased` (the flag going false). `endsGesture` in
`lib/ctrlTab.ts` takes the tap code, so a dead key's `key` cannot end the
walk.

A code is named after the US key in that place, though: on a German layout
`Semicolon` is ö. So the recorder also keeps the character the key typed
(`HoldGesture.key`, lower-cased) when there is a plain one: not for Tab or a
dead key, not under Shift, not under Option on macOS. It is display and
comparison only. The chips print it (`holdKeyGlyph`: ⌘Ö, not ⌘;), and
`conflicts` compares it with the chords, which are recorded by character
too (`bindingFromEvent`), so ⌘ö meets a ⌘ö chord and not ⌘;, which on that
layout is Shift+comma. A value stored without the field, from before it
existed or from a key that had no character, falls back to the US label of
the code, and still loads. The character is the recording machine's layout:
a gesture synced to a machine with another layout keeps printing the first
one's until it is recorded again there.

The recorder (`holdGestureFromEvent`) takes one held modifier plus a key and
ignores Shift (it reverses). The rules are `holdGestureError`, which the
stored-value parser shares. One principle: the walk's capture listener
`preventDefault`s and stops every press of the gesture, everywhere outside
Settings and dialogs, so the gesture may only take a key nothing else needs.
It refuses, with a message each:

- **none, or two modifiers**: "Hold exactly one of Ctrl, Option, Cmd and
  press a key." (Ctrl, Alt off macOS; Cmd is only a choice on macOS). Esc
  cancels the recording.
- **what the OS keeps**: ⌘⇥, ⌘\`, ⌘Space and ⌃Space on macOS. Elsewhere the
  Windows / Super key with anything, and Alt with Tab, F4, Space, \` (GNOME's
  switch between an application's windows), F1, F2, F7, F8 and F10 (GNOME's
  overview, run dialog, move, resize, maximize). "⌘⇥ belongs to the system,
  Termic never sees it." The logo key is named Super on Linux and Win on
  Windows (`holdModifierName`). These are checked first, so somebody who
  pressed ⌘⇥ with another modifier down is told the real reason.
- **Enter, Space, Backspace**: they drive the recorder itself. A message of
  their own; they used to get "hold exactly one", which told somebody who
  held exactly one that they had not.
- **arrows, Home, End, Page Up / Down**, with any modifier: Option and Ctrl
  move by word, Cmd to the line's ends, ⌃+arrow on macOS is Mission Control.
- **Ctrl + letter, digit, or a key that makes a control character**
  (`` [ \ ] / - ` ``): ^R, ^P, ^W are readline's, ^[ is ESC, ^\ is SIGQUIT,
  ^] is GS, ^/ and ^- (^_ once the walk's Shift is on it) are undo, ^\` is
  NUL in most terminals. All platforms.
- **Cmd + letter or digit** (macOS): copy, paste, cut, undo, quit, close.
  ⌘C recorded here would kill copy app-wide, and `conflicts` could not say
  so: ⌘C and ⌘V are the system's, not `SHORTCUT_DEFS`.
- **Option + letter or digit** (macOS): it types a character (å, ∫, ¡).
  Option + punctuation is allowed, matching the chord recorder, which takes
  Option with any key. It types too (…, æ), and Option + \` is the dead key
  for à and è: while that gesture is on, the walk's capture listener claims
  the key with `preventDefault` (which is what stops the dead-key
  composition), so the character is gone from every editor and prompt. That
  is a known trade-off the user chooses by recording it, not something the
  recorder protects against. Whether `preventDefault` really stops a real
  dead key in WKWebView is verified by hand, not by the suite: a synthetic
  event starts no composition.
- **Alt + any key with a character** (off macOS): Alt is Meta to the
  terminal, so Alt+B / F move by word and Alt+. yanks the last argument.
  Punctuation is no different from letters there.

Every key refusal names what DOES record with that modifier here
(`holdAllowedKeys`: Ctrl takes Tab ; ' , . = everywhere; Option takes
Tab \` ; ' , . =; Cmd takes ; ' , .; off macOS Alt takes only F3 F5 F6 F9
F11 F12), and
`shortcuts.test.ts` records every key the list names, so the advice cannot
point at a refusal. The default ⌃⇥ and at least one alternative stay
recordable on every platform.

Matching is by `code`, so the rules are about physical keys on a US layout:
on a German layout `BracketLeft` is ü, and Ctrl+ü is refused as Ctrl+[.
That errs on the side of refusing.

**A Cmd hold** (macOS): WebKit drops the keyup of a non-modifier key while Cmd
is held, so the tap's keyup may never arrive. Nothing depends on it: landing
reads the modifier's own release.

**Why it may take a Ctrl chord at all**, when GH #10 deliberately gave Ctrl to
the terminal: with the default, nothing observable is lost. xterm's
`evaluateKeyboardEvent` reads only `shiftKey` for Tab, so ⌃⇥ reaches the PTY
as a plain `\t` and ⌃⇧⇥ as a plain `ESC[Z`, byte-identical to ⇥ and ⇧⇥, which
are untouched. No program on the far end could tell the difference, so there
was no binding there to take. A rebound Ctrl gesture is held to the closest
rule the recorder can enforce: Ctrl + ; ' , . = make no control character, so
readline has nothing bound to them, but a TUI on an extended keyboard protocol
could tell them apart and would lose that key. The gesture is still switchable
off in Settings for anyone who wants the rule to have no exceptions.

**Three listeners, not the usual one.** A window **capture**-phase `keydown`,
because xterm listens on its own textarea and its `cancel()` calls
`stopPropagation` — anything on the bubble phase never sees the key. The same
phase keeps an Option hold out of the PTY: with Option as Meta, xterm would
send the tapped key as an ESC sequence. Plus `keyup` (the walk lands when the
held modifier comes up, detected off its flag rather than the released key's
name, as `modKeyClass` does) and `blur`. The blur listener is **non-capture**,
and that is load-bearing: `blur` does not bubble but it does capture, and the
walk itself causes element blurs by hiding the pane it is leaving, so a
capture listener would abort on the first tap. The walk remembers the gesture
it started with, so a config-sync pull that rebinds it mid-hold cannot change
which release lands it. It stands down while Settings is open, which is also
what lets the Settings recorder record the gesture itself.

**A step is a PREVIEW, not a visit** — `previewPlace` in the app store, not
`setActiveTask`/`setActiveTabId`. Selecting something is how this app decides
you have SEEN it: `setActiveTask` clears `unread` on every tab of the task and
demotes the active tab's done state, resets the departing tab's timestamps,
force-expands the project and its group (two localStorage writes), reorders
`recentTasks`, and replaces `view` wholesale, which closes Settings. Flashing
past a finished agent on the way somewhere else would destroy the one signal
saying it had finished. The real setters run once, on landing.

**The ring is a snapshot** taken on the first tap, and recording is suspended
for the duration. Each step changes what is on screen, which is what feeds the
recency list; walking the live list would reorder it under the next keypress.

**It only offers places it can reach for free.** `livePlaces` filters on
`mountedTasks`, not on "does this tab still exist". `stopTask` keeps a task
and its tabs but evicts it from `mountedTasks` and kills its PTYs, so the
weaker check would let ⌃⇥ resurrect a task the user explicitly stopped.
Navigation must never start a process — which is also why the ring is
session-only and is not seeded from the persisted `recentTasks` at startup.

The list itself is `store/recentPlaces.ts`, fed by a subscription in
`lib/recentPlacesTracker.ts` rather than from inside the setters, so all
thirty call sites of those two setters record for free (deep links, the CLI,
the palette, LSP navigation, the sidebar). The push is coalesced into a
microtask because picking a task and a tab is one act that three call sites
perform as two calls.

## Back and Forward (⌘[ / ⌘])

One chord, one idea: go back to where you just were. It used to mean three
things chosen by where focus happened to be (switch task, walk a folder
listing's trail, retrace a symbol jump), with the two histories claiming it
conditionally on top of task switching and each carrying an escape hatch so it
"never silently stole" the key.

All of that machinery existed to protect task switching, which ⌥⌘↑ / ⌥⌘↓
already do and do inside a split too (tabs have ⌥⌘← / ⌥⌘→). Removing it
removed the conditionals with it: the handler is now the folder listing if it
has somewhere to go, else the symbol jump trail, else nothing. A key that
quietly changes which task you are looking at once a history runs out is how
people lose their place.

The listing goes first because it is the more local history and the one you
can see. `dirHistoryTarget` (pure, unit-tested) decides which listing may
claim it from DOM-focus facts, rather than that logic living inline in the
handler.

The ids are `nav-back` / `nav-forward`. They were `task-prev` / `task-next`,
and before that `workspace-prev` / `workspace-next`; `lib/lsMigration.ts`
carries a user's rebind across both renames.

## Back and Forward through tabs and agents (⇧⌘[ / ⇧⌘])

The wider step: the tab you had in front before this one, in whatever task,
with two arrows after the profile button in the top bar (`PlaceNavButtons`).
`store/placeHistory.ts` is a browser's history: a trail in the order it was
walked, a cursor on it, and a new way from the middle drops what was ahead.
That is what the ⌃⇥ ring is not: it is most-recently-used, one entry per
place, so two steps in it need not retrace anything. One tracker feeds both
(`recentPlacesTracker.ts`). Closed tabs, split-pane tabs and stopped tasks are
stepped over (`placeTarget`), because navigating never starts an agent, and
the key is claimed with nowhere to go, or it would type into one.

These chords were previous / next tab. `tab-prev` / `tab-next` ship unbound
now, and ⌥⌘← / ⌥⌘→ step through the tabs when there is no vertical split, the
way ⌥⌘↑ / ⌥⌘↓ already fell back to tasks. A rebind of either id still holds.

## ⌥-click on a changed file row

Not a rebindable binding (it is a mouse modifier on one surface, not a
`useShortcuts` entry): ⌥-click on a row in the Git panel's Commit or Compare
list opens the FILE rather than its diff. The context menu's "Open file" is
the discoverable half of the same action; see docs/ui.md, "Two readings of one
changed file", for why the diff is not always the right reader.

## ⌘S in a diff

Not a `useShortcuts` entry: a CodeMirror keymap on the RIGHT side of a diff
whose right side is the file on disk (`unstaged`, `base:`, no scope). It
writes the file like the editor's ⌘S. On a read-only side (`staged`,
`commit:`, the left side, or while an editor tab holds unsaved changes to the
file) the binding returns false and the key falls through as before. See
docs/ui.md, "Editing in a diff (the right side)".

## Glyphs

`bindingGlyphs(b)` returns `["⌥","⇧","⌘", key]`. Help modal uses raw glyphs (⌘
⌥ ⇧); settings editor uses `glyphLabel` (Cmd/Ctrl, Option/Alt).
`isValidBinding` requires Cmd/Ctrl or Option to prevent swallowing normal
typing. The top-bar command-palette button (docs/ui.md) builds its tooltip the
same way, so a rebind retitles it.

## Kanban and Todos filter bar (`/` and ⌘F)

Contextual, in `BoardFilterBar`'s own capture listener, not `SHORTCUT_DEFS`.
The Kanban board and the Todos view both use that bar and both bind the
keys; the sidebar's copy of it does not. Each view is mounted only while it
is the view, and the overlay clears `activeTaskId`, so no task's find
handler competes for ⌘F while it is up.
It stands down for a modal (`[role="dialog"]` around the active element),
the Settings overlay (store flag only, it traps no focus), and, for `/`
alone, any editable control already holding the keyboard (`select` included,
`contenteditable="false"` not). ⌘F is matched with `bindingMatches`, so it
inherits the AltGr guard and the Ctrl fold off macOS, and it also stands
down when the user has bound ⌘F to a command in Settings: the listener runs
in the capture phase and stops propagation, so claiming it anyway would
swallow that binding before `useShortcuts` saw it. See docs/ui.md "Kanban
view" > Filtering.

## Prompt palette (⌥⌘P)

`prompt-palette` (default ⌥⌘P) is a plain single-chord shortcut that opens
`PromptPalette.tsx`: a searchable list of enabled prompts (fuzzy-filtered by
title only). Enter runs the highlighted one; while the query is empty, digits
`1-9` fire the top rows directly (a positional accelerator, Raycast-style, not
a persisted per-prompt key). Firing goes through `fireOrPickDestination` in
`src/lib/promptFire.ts`, which sends straight to the focused agent tab or
falls back to the shared destination-picker dialog
(`PromptDestinationDialog.tsx`) when there's no focused live agent. The
Prompts dropdown in `UnifiedBar.tsx` always opens the picker so you can tweak
the body and choose a target.

## Task finder (⌘O)

`task-finder` (default ⌘O) opens `TaskFinderDialog.tsx`: a centered
fuzzy-search palette to quickly jump to any active task across all
projects without touching the mouse or disturbing the sidebar tree layout.
The keyboard shortcut starts with Open selected when any unarchived task
has a live agent terminal, falling back to All when none do. This is checked
on each shortcut opening. Opening the finder from the command palette
starts with All. Each opening resets the query and filter to its opening
default. ⌘1 (Ctrl+1 off macOS) switches to All.
When the query is empty, it orders tasks by recency (`recentTasks`),
placing the current task first. Querying matches across task names, project
names, git branches, and agent CLIs. Enter activates the task
(`setActiveTask`) and focuses its main tab, while Escape restores focus to
whichever element was previously focused.

Quick filter shortcuts switch or toggle status filters on the fly: ⌘1
(All), ⌘2 (Working), ⌘3 (Settled), ⌘4 (Attention), ⌘5 (Review), ⌘6
(Backlog), and ⌘7 (Open). Open shows unarchived tasks with a live agent
terminal, including idle agents, across all statuses. Shells, editors, and
exited agents do not qualify. `is:open` or `status:open` selects the same
filter and can be combined with search text. A typed qualifier takes
priority over the selected footer filter; selecting the active filter again
returns to All while keeping the search text.
Explicitly selecting Open keeps that filter even when it has no results;
the opening fallback does not apply to search queries.
The footer bar renders interactive hint buttons displaying the current
active filter and its key chord (⌘1..7 on macOS, Ctrl+1..7 off macOS).

## Add selection to agent (⇧⌘L)

`add-selection-to-agent` is contextual, not global: it has no `case` in
`useShortcuts`. `EditorPane` owns it, and answers only when the selection is
non-empty AND the editor either holds DOM focus or is the visible active tab
(`focused ? focused !== v.dom : !isActive`) — the two are mutually exclusive,
so two mounted editors can never both fire on one press. With no selection it
does not `preventDefault`, so the chord falls through untouched.

⇧⌘L is what the agent-first editors converged on for this action (Cursor's
"Add selection to Chat", VS Code Copilot's "Add Selection to Chat"; Zed uses
⌘>), and it sits next to termic's own ⌘L "focus main agent".

It does not send anything. It opens the review-comment composer
(`dispatchSelectionComment` in `reviewCommentsExt.ts`) on the selected lines —
the same surface the diff pane uses, so editor remarks queue in the
`reviewComments` store alongside diff ones and go to the agent as ONE batch
from the pending-comments bar. The pointer route is the gutter icon that
appears next to a selection (the diff's labelled pill stays on the diff, see
[ui.md](ui.md#inline-review-comments-two-surfaces)). Both paths land in the
same place; neither writes to a PTY on its own.

## ⌘W inside a preview iframe

The keydown handler only hears keys the TOP document gets. The HTML preview
(and the diff's HTML view) is a `sandbox=""` iframe: opaque origin, no
scripts, so nothing can listen inside it. Click into one and ⌘W used to fall
through to macOS's default menu, whose Close Window owns ⌘W, and Termic
closed instead of the file.

`lib.rs` `app_menu` rebinds it: the menu's ⌘W item is **Close Tab**, which
emits `menu://close-tab` to the focused window, and `useShortcuts` runs the
same `closeInnermost()` as the keydown path (focus is on the `<iframe>`
element, which sits inside `[data-main-content]`, so the active tab closes).
Close Window stays in File and Window with no shortcut. A ⌘W the page DOES
handle never reaches the menu: the keydown `preventDefault` consumes it.

The stock item is found by its title, since muda does not expose its kind:
"Close Window" on macOS ("C&lose Window" with the mnemonic stripped),
"Close" on Windows. Matching only "Close" bound nothing on macOS, so the
fix above never ran in a release until 1.22.1's successor; `app_menu` now
logs `[menu] no Close Window item found` when nothing matches. To check a
build: the File menu shows Close Tab ⌘W (System Events, or just look).

## Go to line in a markdown preview (⌘G)

`preview-go-to-line` is contextual: no `case` in `useShortcuts`.
`MarkdownPreview` matches it in the same capture listener as its ⌘F and
behind the same gate (`ownsFind`, no modal or Settings overlay on top,
nothing else holding the keyboard, and in split view only once the reader
has clicked into the preview). It opens a small input in find's slot; Enter
scrolls to the innermost block holding the line (the next block from a
blank line) and flashes it. Past the end of the file it says so and stays
open.

Not ⌘L, the go to line of Xcode and IntelliJ: that is `focus-terminal`
here, and CodeMirror binds Mod-l to select line besides. Not ⌃G as such
either: a Binding folds Ctrl into Cmd, so it cannot be written. ⌘G gets
both for free, since the fold makes it match ⌃G on a Mac (VS Code's go to
line) and Ctrl+G off it (VS Code's again). CodeMirror's Mod-g (find next)
is untouched: the editor and the preview never hold focus at once, and the
gate leaves a focused `.cm-editor` alone.

While the preview's find bar is open, ⌘G / ⇧⌘G are find next / previous
instead (as in CodeMirror's own search), from the find input or anywhere
in the preview. That matches the literal keys, not the go-to-line binding,
so rebinding go to line does not move find next.

## ⌘W on an empty window closes the profile

`close-tab` closes the innermost thing there is to close, and when a window
has no task open the window itself is that thing. That is the browser
convention (a tab, then the last tab takes the window with it).

**Never the last window.** Closing that one is a QUIT, not a close: it is
governed by the close-action setting (menu bar / quit / ask) and by ⌘Q.
Escalating a tab-close key into a quit is how someone loses the agents they
had running, so ⌘W is a no-op there.

The check is split on purpose. `shouldCloseProfileWindow` (`lib/profileScope`)
decides only whether this window is empty enough for the shortcut to mean the
window; **Rust owns the window count**, in `window_close_if_not_last`. The
frontend learns about a sibling closing through an event, so its count can be
a moment stale, and being wrong in that direction quits the app.
