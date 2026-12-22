// User-visible UI preferences (separate from app data and transient UI state).
// Persisted to localStorage so they survive launches. Currently just the mono
// font, but built for future things (themes, terminal opacity, etc.).

import { LS_MUTED_NOTICES } from "@/lib/notices";
import { SEATBELT_AVAILABLE } from "@/lib/platform";
import { parseLauncherVisibility, type LauncherVisibility } from "@/lib/launcherUsage";
import { create } from "zustand";
import type { SandboxSelection } from "@/lib/types";
import { setDiagnosticsEnabled } from "@/lib/lsp/diagnosticsPref";
import { setChosenServers, setChosenCommands } from "@/lib/lsp/serverChoice";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listFontFamilies, listMonospaceFonts, sudoTouchIdSetOffer, themesImports, themesList, themesSaveImport } from "@/lib/ipc";
import {
  applyCustomVars, clearCustomVars, clearThemeCache, copyIdOf, isCustomId, mergeTerminal,
  readThemeCache, sanitizeImport, sanitizeTheme, writeThemeCache, type CustomTheme,
} from "@/lib/customTheme";
import {
  DEFAULT_BINDINGS,
  readHoldGesture,
  type Binding,
  type BindingMap,
  type DoubleShiftMode,
  type CtrlTabMode,
  type HoldGesture,
  type ShortcutId,
} from "@/lib/shortcuts";

// Re-exported so a component reading the pref can take its type from the same
// import, rather than knowing which of the two modules declared it.
export type { DoubleShiftMode, CtrlTabMode };
import {
  DEFAULT_COMPLETION_SOUND_ID,
  LS_COMPLETION_SOUND,
  LS_COMPLETION_SOUND_ID,
  isCompletionSoundId,
  readCompletionSoundEnabled,
  readCompletionSoundId,
  type CompletionSoundId,
} from "@/lib/notificationSounds";
import { scoped } from "@/lib/profileScope";
import { parseReaderSettings, sameReader, type ReaderSettings } from "@/lib/markdown/reader";
import { encodeOpenWithPick, parseOpenWithPick } from "@/lib/openWith";
import type { OpenWithPick } from "@/lib/types";
import { applyLanguage, parseLanguagePref, LS_LANGUAGE, type LanguagePref } from "@/lib/i18n";
import {
  BOARD_ARCHIVE_LIMIT_DEFAULT,
  parseBoardArchiveLimitMode,
  parseBoardPinnedColumns,
  type BoardArchiveLimitMode,
  type BoardStateColumn,
} from "@/lib/taskBoardState";
import {
  isStatusBucketCollapsed,
  nextIdFlags,
  parseIdFlags,
  parseStatusBucketCollapsed,
  type StatusBucket,
  type StatusBucketCollapsed,
  type StatusGroupCollapsed,
  type StatusTaskExpanded,
} from "@/lib/sidebarStatus";

/** The two readouts an agent's footer chip can carry. */
export const AGENT_FOOTER_PARTS = ["usage", "context"] as const;
export type AgentFooterPart = typeof AGENT_FOOTER_PARTS[number];
export type AgentFooterHidden = Partial<Record<AgentFooterPart, true>>;

const LS_EDITOR_FONT   = "editorFont";
const LS_EDITOR_THEME  = "editorThemeId";
const LS_EDITOR_THEME_LIGHT = "editorThemeIdLight";
const LS_TERMINAL_FONT = "terminalFont";
const LS_TERMINAL_SIZE = "terminalFontSize";
const LS_EDITOR_SIZE   = "editorFontSize";
const LS_LIGATURES     = "codeLigatures";
const LS_INLINE_BLAME  = "inlineBlame";
const LS_EDITOR_WORD_WRAP = "editorWordWrap";
const LS_CODE_NAV      = "codeIntelligence";
const LS_CODE_DIAGS    = "codeIntelDiagnostics";
const LS_CODE_SERVERS  = "codeIntelServers";
const LS_CODE_COMMANDS = "codeIntelCommands";
const LS_FOOTER_HIDDEN = "agentFooterHidden";
const LS_CONFIRM_CODE_NAV = "confirmBeforeCodeIntel";
const LS_THEME         = "themeMode";
const LS_DESKTOPNOTIF  = "desktopNotifications";
// The needs-you panel (GH #468): a floating window while a task waits.
const LS_ATTENTION_PANEL = "attentionPanel";
const LS_SETTLED_HIGHLIGHT = "settledHighlight";
const LS_CONFIRM_CLOSE_AGENT_TAB = "confirmBeforeCloseAgentTab";
const LS_CONFIRM_ARCHIVE_TASK = "confirmBeforeArchiveTask";
const LS_OFFER_TOUCH_ID_SUDO = "offerTouchIdForSudo";
const LS_CONFIRM_ACCOUNT_RESTART = "confirmBeforeAccountRestart";
const LS_ARCHIVE_DELETE_BRANCH = "archiveDeleteBranch";
const LS_FREE_IDLE_BUILD_DIRS = "freeIdleBuildDirs";
const LS_FREE_IDLE_BUILD_DIRS_DAYS = "freeIdleBuildDirsDays";
const LS_WORKING_INDICATOR = "workingIndicator";
const LS_PARTIAL_DONE_INDICATOR = "partialDoneIndicator";
const LS_ATTENTION_INDICATOR = "attentionIndicator";
const LS_DEFAULT_SANDBOX = "globalDefaultSandbox";
const LS_DEFAULT_SANDBOX_KIND = "globalDefaultSandboxKind";
const LS_SANDBOX_BYPASS  = "sandboxBypassPermissions";
const LS_DEFAULT_YOLO    = "defaultYolo";
const LS_ALLOW_SCOPE     = "sandboxAllowScope";
const LS_SECRETS_ALLOW_SCOPE = "secretsAllowScope";
const LS_TERMINAL_LETTERSPACING = "terminalLetterSpacing";
const LS_TERMINAL_SCROLLBACK   = "terminalScrollback";
const LS_TERMINAL_OPTION_AS_META = "terminalOptionAsMeta";
const LS_TERMINAL_GPU            = "terminalGpuEnabled";
const LS_TERMINAL_RENDERER       = "terminalRenderer";
const LS_TERMINAL_COPY_ON_SELECT = "terminalCopyOnSelect";
const LS_SHARE_SHELL_HISTORY   = "shareShellHistory";
const LS_TASK_EXPAND_MODE = scoped("taskExpandMode");
const LS_HIDE_INACTIVE_PROJECTS = scoped("hideInactiveProjects");
const LS_BOARD_ARCHIVE_LIMIT_MODE = scoped("boardArchiveLimitMode");
const LS_BOARD_ARCHIVE_LIMIT = scoped("boardArchiveLimit");
const LS_BOARD_PINNED_COLUMNS = scoped("boardPinnedColumns");
const LS_SHOW_STATUS_SECTION = scoped("showStatusSection");
// Project and group names in capitals (GH #506). On unless turned off.
const LS_UPPERCASE_NAMES = scoped("uppercaseNames");
const LS_SHOW_REMOTE = "showRemote";
const LS_SHOW_SEND_TO_MAIN = "showSendToMain";
const LS_STATUS_SECTION_COLLAPSED = scoped("statusSectionCollapsed");
const LS_SHOW_BOARD = scoped("showBoard");
const LS_SHOW_TODOS = scoped("showTodos");
const LS_PLAN_BADGE = scoped("planBadge");
const LS_PLAN_COLLAPSE_DONE = scoped("planCollapseDone");
const LS_SCHEDULED_NAV = scoped("scheduledNav");
const LS_NEW_TASK_BUTTON = scoped("newTaskButton");
const LS_REMOTE_DISPLAY = scoped("remoteDisplay");
const LS_LAUNCHER_VISIBILITY = scoped("launcherVisibility");
const LS_TASK_LOCATION_ICON = scoped("taskLocationIcon");
const LS_TASK_PR_BADGE = scoped("taskPrBadge");
const LS_TASK_BRANCH_NAME = scoped("taskBranchName");
const LS_STATUS_BUCKET_COLLAPSED = scoped("statusBucketCollapsed");
const LS_STATUS_TASK_EXPANDED = scoped("statusTaskExpanded");
const LS_STATUS_GROUP_COLLAPSED = scoped("statusGroupCollapsed");
export type AutoNameFollow = "always" | "once";
const LS_BRANCH_AS_TASK_NAME = "useBranchAsTaskName";
const LS_AUTO_NAME_FOLLOW = "autoNameFollow";
const LS_AUTO_NAME_ICON = "autoNameIcon";
const LS_PR_POLL_MINUTES = "prPollMinutes";
const LS_PR_SETTLED_MINUTES = "prSettledMinutes";
const LS_PR_COMMENTS_MINUTES = "prCommentsMinutes";
/** How often background work asks GitHub, in whole minutes. The pollers
 *  tick every minute; these decide when a call is due. */
export const PR_POLL_DEFAULTS = { open: 1, settled: 60, comments: 1 } as const;
/** A stored value below a minute, or not a number, is the default. */
const minutesPref = (k: string, fallback: number) => {
  const v = lsGetNum(k, fallback);
  return v >= 1 ? Math.round(v) : fallback;
};
const LS_DOUBLE_SHIFT_MODE = "doubleShiftMode";
const LS_CTRL_TAB_MODE = "ctrlTabMode";
// JSON `{hold, code, key?}` (lib/shortcuts.ts HoldGesture; `key` is a
// display label, and a value without it still loads). Absent means ⌃⇥, so a
// profile from before the gesture was recordable needs no migration.
const LS_RECENT_TABS_GESTURE = "recentTabsGesture";
const LS_MD_VIEW       = "markdownDefaultView";
const LS_SVG_VIEW      = "svgDefaultView";
const LS_HTML_VIEW     = "htmlDefaultView";
const LS_LOAD_REMOTE_IMAGES = "loadRemoteImages";
// JSON ReaderSettings (lib/markdown/reader.ts): one key, so the review menu's
// six layout controls are one object with one identity to subscribe to.
const LS_MD_READER = "markdownReader";
const LS_MD_OUTLINE = "markdownOutline";
const LS_MD_OUTLINE_SPLIT = "markdownOutlineSplit";
const LS_MD_SAVE_EDITS = "markdownSavePreviewEdits";
const LS_SIDEBAR_HOVER_REVEAL = "sidebarHoverReveal";
const LS_PROFILE_SIDEBAR_WASH = "profileSidebarWash";
const LS_FIND_IN_FILES_REGEX = "findInFilesRegex";
const LS_FIND_IN_FILES_MATCH_CASE = "findInFilesMatchCase";
const LS_BRANCH_PREFIX = "branchPrefix";
const LS_QUEUE_MIN_INTERVAL = "queueMinIntervalMs";
const LS_QUEUE_STALL_MS = "queueStallMs";
const LS_SHORTCUTS     = "shortcutBindings";
const LS_PANE_DIM      = "splitPaneDim";
const LS_PANE_DIM_AMT  = "splitPaneDimAmount";
const LS_UI_SCALE      = "uiScale";
const LS_SHOW_ALL_FONTS = "showAllInstalledFonts";
const LS_OPEN_WITH     = "openWithApp";

/** UI zoom bounds (percent). The whole webview is scaled via the CSS
 *  `zoom` property, so these are browser-zoom-style limits. */
const UI_SCALE_MIN = 50;
const UI_SCALE_MAX = 200;
const UI_SCALE_STEP = 10;
const clampUiScale = (pct: number): number =>
  Math.max(UI_SCALE_MIN, Math.min(UI_SCALE_MAX, Math.round(pct)));

/** Markdown edit-tab view: source editor, rendered preview, or both. */
export type MarkdownView = "source" | "preview" | "split";

/** Which xterm renderer backs a terminal. "webgl" is the default fast path.
 *  "canvas" rasterizes glyphs the same way but hands the compositor a plain
 *  2D canvas rather than a live GL surface. "dom" is xterm's fallback, which
 *  builds real DOM nodes per cell. */
export type TerminalRendererKind = "webgl" | "canvas" | "dom";

/** Narrow an untrusted localStorage string to a renderer kind. */
export const parseTerminalRenderer = (
  v: string | null | undefined,
  fallback: TerminalRendererKind,
): TerminalRendererKind =>
  v === "webgl" || v === "canvas" || v === "dom" ? v : fallback;

export type BuiltinThemeMode = "auto" | "light" | "dark" | "claude" | "claude-contrast" | "solarized" | "cobalt" | "matrix" | "rosepine" | "monokai" | "gruvbox" | "tokyo-night";
/** The user's selection: a built-in mode, or a custom theme file id
 *  (`custom:<file-stem>`, see lib/customTheme.ts). */
export type ThemeMode = BuiltinThemeMode | `custom:${string}`;
/** What `applyTheme` resolves a BUILT-IN mode to: a concrete palette name.
 *  `auto` is never returned; it gets mapped to light/dark based on OS
 *  preference. Custom ids resolve to themselves (see resolveThemeFull). */
export type ResolvedTheme = "light" | "dark" | "claude" | "claude-contrast" | "solarized" | "cobalt" | "matrix" | "rosepine" | "monokai" | "gruvbox" | "tokyo-night";

const VALID_MODES: ReadonlyArray<BuiltinThemeMode> = ["auto", "light", "dark", "claude", "claude-contrast", "solarized", "cobalt", "matrix", "rosepine", "monokai", "gruvbox", "tokyo-night"];
/** Defensive parse: localStorage may hold a theme id that's been
 *  removed in a later version. Fall back to "claude-contrast" (the default
 *  theme) instead of letting the unknown string flow through and
 *  silently land on the @theme default. NOTE: this also migrates the
 *  old "vscode" id for free — that theme was renamed to "claude", and
 *  any stale "vscode" string lands here and resolves to it. A custom id
 *  is only trusted when the first-paint cache holds its payload (the
 *  cache is written on every custom pick, so a cache miss means the
 *  theme can't be painted anyway — the startup refetch would just
 *  bounce it back to the fallback). */
function parseThemeMode(raw: string): ThemeMode {
  if ((VALID_MODES as readonly string[]).includes(raw)) return raw as ThemeMode;
  if (isCustomId(raw) && readThemeCache()?.id === raw) return raw;
  return "claude-contrast";
}

/** xterm theme objects keyed by resolved palette. Each must define enough
 *  of xterm's ITheme that the terminal looks at home in the surrounding
 *  chrome. ANSI 16 colors stay close to the parent palette's family so a
 *  `ls --color` looks consistent with the app's surface colors. */
export const TERMINAL_THEMES: Record<ResolvedTheme, Record<string, string>> = {
  dark: {
    background: "#0b0b0d",
    foreground: "#eceef1",
    cursor: "#d97757",
    cursorAccent: "#0b0b0d",
    selectionBackground: "rgba(51,117,240,0.75)",
    black: "#1a1a1d", red: "#ef5350", green: "#4caf50", yellow: "#f0b13a",
    blue: "#4c8bf5", magenta: "#c084fc", cyan: "#22d3ee", white: "#eceef1",
    brightBlack: "#6e747e", brightRed: "#ff6b66", brightGreen: "#7cd57e", brightYellow: "#ffd166",
    brightBlue: "#7fb1ff", brightMagenta: "#d7a4ff", brightCyan: "#67e8f9", brightWhite: "#ffffff",
  },
  claude: {
    // "Claude Soft" — terax-ai's warm-charcoal palette (formerly id "vscode").
    background: "#1f1e1d",
    foreground: "#dedad0",
    cursor: "#d97757",
    cursorAccent: "#1f1e1d",
    selectionBackground: "rgba(51,117,240,0.75)",
    black: "#1a1918", red: "#ef5350", green: "#4caf50", yellow: "#f0b13a",
    blue: "#4c8bf5", magenta: "#c084fc", cyan: "#22d3ee", white: "#f5f4ee",
    brightBlack: "#6e747e", brightRed: "#ff6b66", brightGreen: "#7cd57e", brightYellow: "#ffd166",
    brightBlue: "#7fb1ff", brightMagenta: "#d7a4ff", brightCyan: "#67e8f9", brightWhite: "#ffffff",
  },
  "claude-contrast": {
    // "Claude": Claude Soft's terminal, brighter text and the ANSI grey lifted: brightBlack #6e747e is
    // 3.6:1 on #1f1e1d, too faint for the dimmed text agents print in it.
    background: "#1f1e1d",
    foreground: "#f5f4ee",
    cursor: "#e2855f",
    cursorAccent: "#1f1e1d",
    selectionBackground: "rgba(51,117,240,0.75)",
    black: "#1a1918", red: "#ef5350", green: "#4caf50", yellow: "#f0b13a",
    blue: "#4c8bf5", magenta: "#c084fc", cyan: "#22d3ee", white: "#f5f4ee",
    brightBlack: "#8a8f98", brightRed: "#ff6b66", brightGreen: "#7cd57e", brightYellow: "#ffd166",
    brightBlue: "#7fb1ff", brightMagenta: "#d7a4ff", brightCyan: "#67e8f9", brightWhite: "#ffffff",
  },
  light: {
    background: "#faf9f6",
    foreground: "#1c1b1a",
    cursor: "#c25e3d",
    cursorAccent: "#faf9f6",
    selectionBackground: "rgba(51,117,240,0.40)",
    black: "#2b2926", red: "#b3322a", green: "#3f8a3f", yellow: "#a17415",
    blue: "#2c5fb3", magenta: "#7a3aa5", cyan: "#1c7c8e", white: "#3f3d3a",
    brightBlack: "#55534f", brightRed: "#d9453d", brightGreen: "#52a352", brightYellow: "#b88a26",
    brightBlue: "#3a7bd9", brightMagenta: "#9358c2", brightCyan: "#1f97ad", brightWhite: "#1c1b1a",
  },
  solarized: {
    // Solarized Dark canonical ANSI mapping (Ethan Schoonover).
    background: "#002b36",       // base03
    foreground: "#93a1a1",       // base1
    cursor: "#cb4b16",           // orange (canonical solarized cursor)
    cursorAccent: "#002b36",
    selectionBackground: "rgba(30,138,204,0.75)",
    black:   "#073642", red:     "#dc322f", green:   "#859900", yellow:  "#b58900",
    blue:    "#268bd2", magenta: "#d33682", cyan:    "#2aa198", white:   "#eee8d5",
    brightBlack:   "#586e75", brightRed:     "#cb4b16", brightGreen:   "#586e75", brightYellow:  "#657b83",
    brightBlue:    "#839496", brightMagenta: "#6c71c4", brightCyan:    "#93a1a1", brightWhite:   "#fdf6e3",
  },
  cobalt: {
    // Wes Bos / iTerm "Cobalt 2". Deep navy + bright accents; the
    // signature yellow cursor on dark blue is what makes it Cobalt.
    background: "#193549",
    foreground: "#e1efff",
    cursor: "#ffc600",
    cursorAccent: "#193549",
    selectionBackground: "rgba(255,198,0,0.45)",
    black: "#234a6a", red:     "#ff628c", green:   "#3ad900", yellow:  "#ffc600",
    blue:  "#9effff", magenta: "#fb94ff", cyan:    "#80ffbb", white:   "#e1efff",
    brightBlack: "#5a91b1", brightRed:     "#ff7da3", brightGreen:   "#5eea2e", brightYellow:  "#ffd54a",
    brightBlue:  "#b3ffff", brightMagenta: "#ffaaff", brightCyan:    "#a4ffd4", brightWhite:   "#ffffff",
  },
  matrix: {
    // Calmer Matrix - green where it matters (the agent's text + cursor)
    // but ANSI 16 keeps full contrast so git log / diffs stay readable.
    // The chrome (CSS vars) uses warm off-white gray; this terminal
    // palette is what the agent actually paints, kept slightly greener
    // for the CRT vibe without going full neon.
    background: "#050905",
    foreground: "#c8e1c0",
    cursor: "#3fb950",
    cursorAccent: "#050905",
    selectionBackground: "rgba(63,185,80,0.45)",
    black:   "#0d130d", red:     "#e07070", green:   "#3fb950", yellow:  "#d4c750",
    blue:    "#5a9fd6", magenta: "#c075c0", cyan:    "#50b0a8", white:   "#c8e1c0",
    brightBlack:   "#5a6058", brightRed:     "#e88a8a", brightGreen:   "#5fd06e", brightYellow:  "#e0d670",
    brightBlue:    "#7eb5e6", brightMagenta: "#d090d0", brightCyan:    "#70c8c0", brightWhite:   "#e8f0e0",
  },
  rosepine: {
    // Rosé Pine (main) — official ANSI mapping (matches Ghostty's built-in),
    // so agent TUIs look identical in termic and Ghostty. Brights stay equal
    // to normals except brightBlack=muted, per the official spec. Cursor
    // follows the termic convention of accent-colored cursors (rose, same
    // as the chrome accent); the official spec uses highlightHigh #524f67
    // if rose feels loud.
    background: "#191724",           // base
    foreground: "#e0def4",           // text
    cursor: "#ebbcba",               // rose — matches chrome accent
    cursorAccent: "#191724",
    selectionBackground: "#403d52",  // highlightMed (matches Ghostty)
    black: "#26233a",  red: "#eb6f92",     green: "#31748f",  yellow: "#f6c177",
    blue: "#9ccfd8",   magenta: "#c4a7e7", cyan: "#ebbcba",   white: "#e0def4",
    brightBlack: "#6e6a86", brightRed: "#eb6f92", brightGreen: "#31748f", brightYellow: "#f6c177",
    brightBlue: "#9ccfd8",  brightMagenta: "#c4a7e7", brightCyan: "#ebbcba", brightWhite: "#e0def4",
  },
  "tokyo-night": {
    // Tokyo Night as Omarchy ships it (themes/tokyo-night/colors.toml),
    // mapped to ANSI the way its Ghostty template does, but for brightBlack:
    // Omarchy's #414868 all but hides the hints agents print in it, so it is
    // lifted to ~3.9:1.
    background: "#1a1b26",
    foreground: "#a9b1d6",
    cursor: "#c0caf5",
    cursorAccent: "#1a1b26",
    selectionBackground: "#292e42",
    black: "#1a1b26", red: "#f7768e",     green: "#9ece6a", yellow: "#e0af68",
    blue:  "#7aa2f7", magenta: "#ad8ee6", cyan:  "#449dab", white:  "#a9b1d6",
    brightBlack: "#6b75a8", brightRed: "#ff7a93", brightGreen: "#b9f27c", brightYellow: "#ff9e64",
    brightBlue: "#7da6ff",  brightMagenta: "#bb9af7", brightCyan: "#0db9d7", brightWhite: "#c0caf5",
  },
  gruvbox: {
    // Gruvbox Dark exactly as COSMIC Terminal ships it (Pop!_OS,
    // cosmic-term color-schemes/Gruvbox Dark.ron), cursor included, so agent
    // TUIs look the same in both.
    background: "#282828",
    foreground: "#ebdbb2",
    cursor: "#ebdbb2",
    cursorAccent: "#282828",
    selectionBackground: "#504945",
    black: "#282828", red: "#cc241d",     green: "#98971a", yellow: "#d79921",
    blue:  "#458588", magenta: "#b16286", cyan:  "#689d6a", white:  "#a89984",
    brightBlack: "#928374", brightRed: "#fb4934", brightGreen: "#b8bb26", brightYellow: "#fabd2f",
    brightBlue: "#83a598",  brightMagenta: "#d3869b", brightCyan: "#8ec07c", brightWhite: "#ebdbb2",
  },
  monokai: {
    // Classic Monokai, ANSI mapped as Ghostty's "Monokai Classic" (blue is
    // the orange, cyan the blue), so agent TUIs look the same in both.
    // Brights equal normals except brightBlack. Orange cursor, matching the
    // chrome accent.
    background: "#272822",
    foreground: "#f8f8f2",
    cursor: "#fd971f",
    cursorAccent: "#272822",
    selectionBackground: "#49483e",
    black: "#272822", red: "#f92672",     green: "#a6e22e", yellow: "#e6db74",
    blue:  "#fd971f", magenta: "#ae81ff", cyan:  "#66d9ef", white:  "#fdfff1",
    brightBlack: "#6e7066", brightRed: "#f92672", brightGreen: "#a6e22e", brightYellow: "#e6db74",
    brightBlue:  "#fd971f", brightMagenta: "#ae81ff", brightCyan: "#66d9ef", brightWhite: "#fdfff1",
  },
};

/** Look up a custom theme's payload by its `custom:<slug>` id. The store's
 *  fetched list wins; before the first themes_list answer (module load,
 *  first paint) we fall back to the localStorage cache of the active theme. */
function customThemeById(id: string): CustomTheme | null {
  const s = usePrefs.getState();
  // imports only resolve while the palette previews one (see pickImportedTheme)
  const fromStore = s.customThemes.find(t => t.id === id) ?? s.importedThemes.find(t => t.id === id);
  if (fromStore) return fromStore;
  const cached = readThemeCache();
  return cached && cached.id === id ? cached : null;
}

/** Resolve the user's chosen theme to a concrete xterm palette. Custom
 *  themes merge their (sanitized) terminal overrides onto the built-in
 *  base matching their colorScheme, so a partial block stays readable. */
export function currentTerminalTheme(): Record<string, string> {
  const resolved = resolveThemeFull(usePrefs.getState().themeMode);
  if (isCustomId(resolved)) {
    const theme = customThemeById(resolved);
    if (!theme) return TERMINAL_THEMES.dark;
    const base = TERMINAL_THEMES[theme.colorScheme === "light" ? "light" : "dark"];
    return mergeTerminal(base, theme.terminal);
  }
  return TERMINAL_THEMES[resolved];
}

/** COLORFGBG is the long-standing convention agents (claude / gemini /
 *  codex) use to pick their TUI theme without a manual flag. Format is
 *  `fg;bg` where each is an ANSI color number; tools just check whether
 *  the bg value is "light" (1-6, 7, 15) or "dark" (0, 8, 16+). We emit
 *  conservative values - `0;15` (black on white) for light, `15;0`
 *  (white on black) for any dark-family palette. Set this on every
 *  PTY spawn alongside TERMIC_PORT etc. */
export function currentColorFgBg(): string {
  return resolveTheme(usePrefs.getState().themeMode) === "light" ? "0;15" : "15;0";
}

/** Minimum foreground/background contrast for the terminal (xterm's
 *  `minimumContrastRatio`). TERMINAL_THEMES only remaps the 16 indexed ANSI
 *  colors, so a CLI TUI themed for a dark background (Claude Code, gemini,
 *  codex) paints near-white *truecolor* fg that COLORFGBG can't redirect —
 *  invisible on a light terminal bg (#83). xterm darkens any fg below the
 *  ratio against its actual cell bg at paint time, which catches truecolor
 *  too. Only light-family palettes need it (dark themes already sit on a
 *  dark bg); 1 = off, a no-op with zero render cost. 4.5 = WCAG AA, the same
 *  default VS Code's integrated terminal ships. */
export function currentMinimumContrastRatio(): number {
  return resolveTheme(usePrefs.getState().themeMode) === "light" ? 4.5 : 1;
}

// Curated list of monospace fonts we probe for. JetBrains Mono ships
// locally via @fontsource so it's always present; the rest are detected at
// runtime via document.fonts.check(). We don't enumerate the system font
// catalog (WKWebView has no API for it) — this list covers ~95% of what real
// devs install. Add yours here if missing.
export const MONO_FONT_OPTIONS: { id: string; label: string; stack: string }[] = [
  { id: "jetbrains",     label: "JetBrains Mono",        stack: `"JetBrains Mono", monospace` },
  { id: "sfmono",        label: "SF Mono",               stack: `"SF Mono", ui-monospace, monospace` },
  { id: "menlo",         label: "Menlo",                 stack: `Menlo, monospace` },
  { id: "monaco",        label: "Monaco",                stack: `Monaco, monospace` },
  { id: "firacode",      label: "Fira Code",             stack: `"Fira Code", monospace` },
  { id: "firamono",      label: "Fira Mono",             stack: `"Fira Mono", monospace` },
  { id: "cascadiacode",  label: "Cascadia Code",         stack: `"Cascadia Code", monospace` },
  { id: "cascadiamono",  label: "Cascadia Mono",         stack: `"Cascadia Mono", monospace` },
  { id: "hack",          label: "Hack",                  stack: `Hack, monospace` },
  { id: "sourcecodepro", label: "Source Code Pro",       stack: `"Source Code Pro", monospace` },
  { id: "ibmplex",       label: "IBM Plex Mono",         stack: `"IBM Plex Mono", monospace` },
  { id: "geist",         label: "Geist Mono",            stack: `"Geist Mono", monospace` },
  { id: "iosevka",       label: "Iosevka",               stack: `Iosevka, monospace` },
  { id: "iosevkaterm",   label: "Iosevka Term",          stack: `"Iosevka Term", monospace` },
  { id: "iosevkanf",     label: "Iosevka Nerd Font",     stack: `"Iosevka Nerd Font", monospace` },
  { id: "victormono",    label: "Victor Mono",           stack: `"Victor Mono", monospace` },
  { id: "operatormono",  label: "Operator Mono",         stack: `"Operator Mono", monospace` },
  { id: "monolisa",      label: "MonoLisa",              stack: `MonoLisa, monospace` },
  { id: "berkeleymono",  label: "Berkeley Mono",         stack: `"Berkeley Mono", monospace` },
  { id: "commitmono",    label: "Commit Mono",           stack: `"Commit Mono", monospace` },
  { id: "comicmono",     label: "Comic Mono",            stack: `"Comic Mono", monospace` },
  { id: "comicshanns",   label: "Comic Shanns Mono",     stack: `"Comic Shanns Mono", monospace` },
  { id: "inconsolata",   label: "Inconsolata",           stack: `Inconsolata, monospace` },
  { id: "ubuntumono",    label: "Ubuntu Mono",           stack: `"Ubuntu Mono", monospace` },
  { id: "robotomono",    label: "Roboto Mono",           stack: `"Roboto Mono", monospace` },
  { id: "spacemono",     label: "Space Mono",            stack: `"Space Mono", monospace` },
  { id: "anonymouspro",  label: "Anonymous Pro",         stack: `"Anonymous Pro", monospace` },
  { id: "dejavusansmono",label: "DejaVu Sans Mono",      stack: `"DejaVu Sans Mono", monospace` },
  { id: "ptmono",        label: "PT Mono",               stack: `"PT Mono", monospace` },
  { id: "courierprime",  label: "Courier Prime",         stack: `"Courier Prime", monospace` },
  { id: "courier",       label: "Courier",               stack: `Courier, monospace` },
  { id: "couriernew",    label: "Courier New",           stack: `"Courier New", monospace` },
  { id: "consolas",      label: "Consolas",              stack: `Consolas, monospace` },
  { id: "lucidaconsole", label: "Lucida Console",        stack: `"Lucida Console", monospace` },
  { id: "andalemono",    label: "Andale Mono",           stack: `"Andale Mono", monospace` },
  { id: "monoid",        label: "Monoid",                stack: `Monoid, monospace` },
  { id: "monofur",       label: "Monofur",               stack: `Monofur, monospace` },
  { id: "anonymice",     label: "AnonymicePro Nerd Font", stack: `"AnonymicePro Nerd Font", monospace` },
  { id: "hasklig",       label: "Hasklig",               stack: `Hasklig, monospace` },
  { id: "input",         label: "Input Mono",            stack: `"Input Mono", monospace` },
  { id: "monaspaceneon", label: "Monaspace Neon",        stack: `"Monaspace Neon", monospace` },
  { id: "monaspaceradon",label: "Monaspace Radon",       stack: `"Monaspace Radon", monospace` },
  { id: "monaspaceargon",label: "Monaspace Argon",       stack: `"Monaspace Argon", monospace` },
  { id: "monaspacekrypton",label:"Monaspace Krypton",    stack: `"Monaspace Krypton", monospace` },
  { id: "monaspacexenon",label: "Monaspace Xenon",       stack: `"Monaspace Xenon", monospace` },
  { id: "intel",         label: "Intel One Mono",        stack: `"Intel One Mono", monospace` },
  // Meslo + the Powerline / Nerd Font patched variants — popular in iTerm2 setups.
  { id: "meslolgs",      label: "Meslo LG S",            stack: `"Meslo LG S", monospace` },
  { id: "meslolgm",      label: "Meslo LG M",            stack: `"Meslo LG M", monospace` },
  { id: "meslolgl",      label: "Meslo LG L",            stack: `"Meslo LG L", monospace` },
  { id: "meslolgsnf",    label: "MesloLGS NF",           stack: `"MesloLGS NF", "MesloLGS Nerd Font", monospace` },
  { id: "meslolgmnf",    label: "MesloLGM NF",           stack: `"MesloLGM NF", "MesloLGM Nerd Font", monospace` },
  { id: "meslolglnf",    label: "MesloLGL NF",           stack: `"MesloLGL NF", "MesloLGL Nerd Font", monospace` },
  { id: "meslopl",       label: "Meslo LG S for Powerline", stack: `"Meslo LG S for Powerline", monospace` },
];


/** The one font guaranteed on every install — ships with the app as a
 *  webfont (@fontsource), so the OS font catalog never sees it and the
 *  installed-only filter must exempt it explicitly. Exported so the picker
 *  can render it in its own "Bundled" optgroup. */
export const BUNDLED_FONT_ID = "jetbrains";

// CSS generic family keywords — never real installed families, so they
// don't participate in the installed check.
const CSS_GENERIC_FAMILIES = new Set(["monospace", "ui-monospace"]);

/** Concrete (non-generic) family names in a CSS stack, lowercased. */
function stackFamiliesLower(stack: string): string[] {
  return stack.split(",")
    .map(f => f.trim().replace(/^"|"$/g, ""))
    .filter(f => f && !CSS_GENERIC_FAMILIES.has(f.toLowerCase()))
    .map(f => f.toLowerCase());
}

/** Label-sort (case-insensitive) with the bundled default pinned first. */
export function sortFontOptions(list: typeof MONO_FONT_OPTIONS): typeof MONO_FONT_OPTIONS {
  return [...list].sort((a, b) => {
    if (a.id === BUNDLED_FONT_ID) return -1;
    if (b.id === BUNDLED_FONT_ID) return 1;
    return a.label.toLowerCase().localeCompare(b.label.toLowerCase());
  });
}

/** Pure core of availableMonoFontsAsync, split out for tests.
 *
 *  - installedFamilies: every family the OS reports (unfiltered — lib.rs
 *    list_font_families)
 *  - monospaceFamilies: the is_monospace()-filtered subset (lib.rs
 *    list_monospace_fonts), which becomes the `system:` extras
 *
 *  A curated entry survives only when one of its concrete families is
 *  installed (case-insensitive). Exemptions:
 *  - the bundled JetBrains Mono: a webfont, invisible to the OS catalog
 *  - stacks leaning on the `ui-monospace` generic: stock macOS registers
 *    SF Mono only as a hidden dot-family the catalog can't vouch for, but
 *    the generic resolves to it anyway
 *  - installedFamilies empty (enumeration failed / not settled yet):
 *    filtering is skipped rather than hiding everything
 *
 *  Extras dedup checks ALL families of each kept entry, not just the
 *  first — an entry kept via a fallback name ("MesloLGS NF" installed as
 *  "MesloLGS Nerd Font") must not reappear as a system: duplicate. */
export function mergeFontOptions(
  curated: typeof MONO_FONT_OPTIONS,
  installedFamilies: string[],
  monospaceFamilies: string[],
): typeof MONO_FONT_OPTIONS {
  const installed = new Set(installedFamilies.map(n => n.toLowerCase()));
  const kept = installed.size === 0 ? curated : curated.filter(o =>
    o.id === BUNDLED_FONT_ID ||
    /\bui-monospace\b/i.test(o.stack) ||
    stackFamiliesLower(o.stack).some(f => installed.has(f))
  );
  const covered = new Set(kept.flatMap(o => stackFamiliesLower(o.stack)));
  const extras = monospaceFamilies
    .filter(name => !covered.has(name.toLowerCase()))
    .map(name => ({
      id: `system:${name}`,
      label: name,
      stack: `"${name}", monospace`,
    }));
  return sortFontOptions([...kept, ...extras]);
}

/** The curated list, unfiltered but display-sorted. Synchronous fallback so
 *  the picker renders instantly; availableMonoFontsAsync() replaces it with
 *  the installed-only list once font-kit answers. No webview-side installed
 *  detection here: canvas probing proved unreliable in WKWebView for faces
 *  with unusual naming (dropped Meslo on macs that clearly had it) — the
 *  Rust enumeration is the only trusted source. */
export function availableMonoFonts() {
  return sortFontOptions(MONO_FONT_OPTIONS);
}

// Process-wide caches for the Rust-enumerated lists. Populated by the first
// successful availableMonoFontsAsync() call, kept until the app exits.
let _systemFontsCache: string[] | null = null;
let _familiesCache: string[] | null = null;

/** Returns the curated entries whose font is actually installed, MERGED with
 *  every monospace font Rust finds via font-kit. Fonts not in the curated map
 *  get an auto-generated entry (id = "system:<name>", label = family name,
 *  stack = family). Sorted for display (bundled default first, then A→Z).
 *
 *  `showAll` widens the extras source from the is_monospace() subset to the
 *  full family catalog — the escape hatch for monos the detection misses
 *  (see PrefsState.showAllInstalledFonts). Curated entries are still
 *  installed-filtered either way; only the monospace wall moves. */
export async function availableMonoFontsAsync(showAll = false): Promise<typeof MONO_FONT_OPTIONS> {
  let system = _systemFontsCache;
  let families = _familiesCache;
  if (!system || !families) {
    // Failures are NOT cached: an enumeration that dies (e.g. fired before
    // the IPC bridge settles) must retry on the next call, not permanently
    // hide every system font behind an empty cached list.
    try {
      [system, families] = await Promise.all([listMonospaceFonts(), listFontFamilies()]);
      _systemFontsCache = system;
      _familiesCache = families;
    } catch {
      // Both caches are only ever set together, so reaching here means
      // neither list is available — empty lists make mergeFontOptions
      // skip filtering entirely rather than hide everything.
      system = [];
      families = [];
    }
  }
  return mergeFontOptions(MONO_FONT_OPTIONS, families, showAll ? families : system);
}

/** Resolve a font id → CSS font-family stack, defaulting to JetBrains.
 *  Handles both curated ids and the `system:<family>` ids produced by
 *  availableMonoFontsAsync() — those never appear in MONO_FONT_OPTIONS,
 *  so without the prefix branch every system-enumerated pick silently
 *  fell back to the bundled JetBrains Mono (latin subset, no Nerd Font
 *  glyphs). */
export function stackFor(id: string) {
  if (id.startsWith("system:")) return `"${id.slice(7)}", monospace`;
  const opt = MONO_FONT_OPTIONS.find(o => o.id === id) || MONO_FONT_OPTIONS[0];
  return opt.stack;
}

interface PrefsState {
  /** UI language: "system" follows the OS (Chinese -> zh-CN, else en), or an
   *  explicit locale. Applies live via i18next; persisted to localStorage. */
  language: LanguagePref;
  /** Send OS notifications when an inactive tab's agent settles (output
   *  stopped changing). OFF by default — too noisy for many users. */
  desktopNotifications: boolean;
  attentionPanel: boolean;
  /** In-app notices turned off (lib/notices.ts keys). */
  mutedNotices: string[];
  /** Play a selectable notification sound when an inactive agent finishes
   *  a turn. OFF by default. */
  completionSound: boolean;
  /** Which notification sound to use when completion sound is enabled.
   *  Defaults to the app's default sound. */
  completionSoundId: CompletionSoundId;
  /** Highlight tasks / tabs whose agent has just settled (idle).
   *  ON by default — the brand-color icon swap on settle is the
   *  in-app "done" signal. Some users find it distracting and want
   *  the sidebar to stay calm regardless. */
  settledHighlight: boolean;
  /** Whether closing a non-shell terminal/agent tab asks for confirmation
   *  first. ON by default. Once the "+" menu's Resume section makes
   *  undoing a close one click away, users who've learned that can turn
   *  this off by unticking the dialog's "Show this every time" box — closing then
   *  happens immediately, with a toast pointing back at Resume. Dirty
   *  edit-tab closes are never gated by this; that confirm always fires. */
  confirmBeforeCloseAgentTab: boolean;
  /** Whether archiving a task asks for confirmation first. ON by default.
   *  Turned off by unticking "Show this every time" in the archive dialog, which
   *  ALSO freezes `archiveDeleteBranch` to whatever the delete-branch
   *  checkbox said at that moment — so a silent archive still honours the
   *  last explicit branch decision. Archiving can't be undone from inside
   *  Termic, so both halves are re-exposed in Settings, Tasks. */
  confirmBeforeArchiveTask: boolean;
  /** Whether a terminal sitting at a sudo password prompt offers to enable
   *  Touch ID for sudo (macOS). ON by default. Turned off by the banner's
   *  "Don't ask again", re-exposed in Settings, General. Mirrored to Rust
   *  (`sudo_touchid_set_offer`) so an opted-out user's PTYs skip the tty
   *  probe entirely. */
  offerTouchIdForSudo: boolean;
  /** Whether switching a task to another account ASKS before restarting the
   *  running agent. ON by default.
   *
   *  Off means the restart just happens on the switch, which is what someone
   *  who switches often wants: the dialog says the same thing every time and
   *  the action is recoverable (the conversation is resumed, and switching
   *  back is one more click). Turned off by unticking "Show this every time"
   *  in that dialog, and re-exposed here because a dialog you dismissed once
   *  is otherwise unreachable. */
  confirmBeforeAccountRestart: boolean;
  /** Whether a silent archive (see `confirmBeforeArchiveTask`) also deletes
   *  the task's git branch. OFF by default, matching the dialog checkbox's
   *  default. Ignored while the confirm dialog is on: there the checkbox is
   *  the answer. Never applies to main-checkout entries, which have no
   *  worktree branch to delete. */
  archiveDeleteBranch: boolean;
  /** Free regenerable build folders (node_modules, cargo target, ...) in the
   *  worktrees of open tasks idle for `freeIdleBuildDirsDays`. ON by
   *  default. See src/lib/idleBuildDirs.ts. */
  freeIdleBuildDirs: boolean;
  freeIdleBuildDirsDays: number;
  /** Show a spinner on an agent's tab (and sidebar icon) WHILE it's
   *  working. ON by default (an explicit off in localStorage is kept). The
   *  "working" workState is always tracked internally to drive work-done
   *  detection; this pref only controls whether it's surfaced. Work detection can occasionally get a
   *  signal stuck, so TerminalPane has an absolute ceiling that force-clears
   *  a stale "working" state regardless of sender signals. */
  workingIndicator: boolean;
  /** Draw the PARTIALLY DONE mark: some of what an agent delegated has
   *  reported back while the rest runs on (`lib/delegatedWork.ts`). ON by
   *  default, because on a turn with three subagents it is the only thing
   *  that moves between "started" and "finished".
   *
   *  Off is for someone who reads the intermediate mark as noise. It falls
   *  back to the background-work ring, NOT to done: the turn genuinely is
   *  not over, and the one thing this switch must never do is announce one
   *  early. */
  partialDoneIndicator: boolean;
  /** Draw the NEEDS ATTENTION bell: the agent is blocked on you. Its own
   *  switch since it is the one mark that is about you rather than about the
   *  agent, and the only one that can arrive when you are not looking. */
  attentionIndicator: boolean;
  /** Gates remote (http/https) images in the markdown preview. OFF by
   *  default: the webview sits outside the seatbelt + CONNECT proxy cage,
   *  so an `<img src="https://...">` fires an unprompted GET to whatever
   *  host untrusted markdown names (prompt injection, a dependency's
   *  README, a contributor's fork) — see docs/sandbox.md, "Known gap: the
   *  webview is outside the cage". A per-document affordance in the
   *  preview can unblock a single file without flipping this pref. */
  loadRemoteImages: boolean;
  /** When the sidebar is collapsed to the 56px icon rail, hovering it slides
   *  the full sidebar in as a floating overlay (Arc-style peek). OFF by
   *  default (issue #312): every row in the rail already carries an instant
   *  Tip on hover, so nothing goes unlabeled when this is off. Settings >
   *  Appearance > Interface > Sidebar. */
  sidebarHoverReveal: boolean;
  /** Carry the profile's accent wash from the title bar down the sidebar
   *  (`profileSidebarWashCss`). OFF by default. Not profile-scoped: it is a
   *  taste about how profiles are drawn, not a fact about one of them.
   *  Settings > Profiles. */
  profileSidebarWash: boolean;
  /** Find in files (⇧⌘F) treats the query as a POSIX ERE instead of a
   *  literal string. Toggled from the search bar itself, persisted so it
   *  survives a relaunch. */
  findInFilesRegex: boolean;
  /** Find in files matches the query's case. OFF by default, which is the
   *  case-insensitive search the dialog has always done. */
  findInFilesMatchCase: boolean;
  /** Default SandboxSelection for the NewTaskDialog's picker when neither
   *  the project's `default_sandbox_mode`/`default_sandbox` nor the user's
   *  own last-used habit (`newTaskLastSandboxMode`) is in effect. One
   *  app-wide pick (including Docker) instead of per-project bookkeeping.
   *  Edited from Settings -> Sandbox. */
  globalDefaultSandboxKind: SandboxSelection;
  /** When a task is sandboxed, auto-pass the agent's "bypass
   *  permissions" (YOLO) flag at spawn even if the YOLO toggle is off.
   *  ON by default: the seatbelt cage is the real security boundary, so
   *  the agent's own permission prompts are just friction. Users who
   *  still want the agent to ask inside a sandbox can turn this off. */
  sandboxBypassPermissions: boolean;
  /** New tasks start with YOLO on, unless their project says otherwise
   *  (`Project.default_yolo`). OFF by default. For a machine that is
   *  itself the sandbox (a dedicated Mac mini, a VM), where the agent's
   *  prompts are friction and a second cage is not wanted. It only SEEDS
   *  `Task.yolo` in the New Task dialog, the Race dialog and the sidebar
   *  quick-create; the CLI and MCP still need an explicit `--yolo`.
   *  Machine-level, so an unscoped key like the sandbox default above. */
  defaultYolo: boolean;
  /** Where the "Allow" button in the sandbox activity/blocked popover
   *  writes. `null` until the user picks once (the radio is mandatory
   *  on first use); their choice then becomes the app-wide default.
   *  - "agent"   → the agent registry (every task using that CLI)
   *  - "project" → this project's personal defaults (projects.json)
   *  - "repo"    → the committed `.termic.yaml` (team-shared) */
  allowScope: "agent" | "project" | "repo" | null;
  /** Where a role-rule row's Allow writes: this task's own allows, or the
   *  role every task on it shares. Defaults to the role. */
  secretsAllowScope: "task" | "role" | null;
  /** Color scheme: explicit dark/light, auto = follow system, or a
   *  `custom:<slug>` theme file id. */
  themeMode: ThemeMode;
  /** Sanitized custom themes from `<data_dir>/themes/*.json`. Fetched at
   *  startup and re-fetched every time the theme picker opens (no fs
   *  watcher — the dir is tiny and the command is async). The reference
   *  only changes when the on-disk content actually changed, so
   *  subscribers don't re-render on every picker hover. */
  customThemes: CustomTheme[];
  /** Sanitized Ghostty / Warp imports, chrome derived. Loaded only when
   *  the command palette's theme list opens (a few hundred files). Never
   *  the active theme outside a palette preview: picking one saves a
   *  native copy (pickImportedTheme). */
  importedThemes: CustomTheme[];
  /** Bumped when the ACTIVE custom theme's payload changed on a refetch
   *  (file edited while selected). Terminal panes key their live-swap
   *  effect on this so an edit updates xterm without a theme re-pick. */
  customThemeRev: number;
  /** The OS appearance, mirrored into the store so a macOS dark/light flip
   *  RE-RENDERS the subscribers that resolve a palette in JS. `themeMode`
   *  cannot do that job: under "auto" the string stays "auto" across a flip,
   *  so an effect keyed on it never re-runs and xterm keeps the old palette
   *  until the user re-picks a theme (GH: terminals ignored the OS flip).
   *  Written on every flip, not only under "auto", so it is already correct
   *  when the user switches back to auto later. */
  systemScheme: "light" | "dark";
  /** Font for the CodeMirror editor + diff viewer. */
  editorFontId: string;
  /** Syntax theme for the editor + diff viewer under a dark app theme
   *  (atomone, tokyo-night, …). The surface still tracks the app palette
   *  regardless of which syntax theme is chosen — only the token colors
   *  come from this. */
  editorThemeIdDark: string;
  /** Same as `editorThemeIdDark`, but for a light app theme. Kept separate
   *  so switching the app between light/dark doesn't force the same
   *  syntax theme on both (a dark-optimized theme can look wrong on a
   *  light app surface, and vice versa). */
  editorThemeIdLight: string;
  /** Font for the xterm terminals (main + aux). Kept separate because power
   *  users often want a Nerd Font for the shell but a clean prose-friendly
   *  font for the editor. */
  terminalFontId: string;
  /** xterm font size in px. Editor size is currently fixed at 13. */
  terminalFontSize: number;
  /** Extra pixels added to each xterm cell's advance. xterm.js measures
   *  the natural glyph advance and rounds to integer px, which produces
   *  a tighter cell than iTerm/Terminal.app at the same font. Bumping
   *  to 1 or 2 px adds the cushion. Integer only — fractional values
   *  misalign the WebGL atlas. */
  terminalLetterSpacing: number;
  /** Lines of scrollback kept in agent terminals. Aux terminal uses half this value. */
  terminalScrollback: number;
  /** Treat the macOS Option key as Meta in the terminal (xterm's
   *  `macOptionIsMeta`). When ON, Option+key sends an ESC-prefixed sequence so
   *  terminal editors (vim/emacs/nano) see Option as their Meta/Alt modifier,
   *  matching Terminal.app's "Use Option as Meta key". When OFF (default),
   *  Option produces the usual accented characters. (issue #11) */
  terminalOptionAsMeta: boolean;
  /** Use xterm's GPU (WebGL) renderer. ON (default) is the fast path on every
   *  platform. Some Linux/WebKitGTK setups initialize WebGL on a software
   *  rasterizer (llvmpipe), where it is far SLOWER than the DOM renderer and
   *  makes typing lag. Turning this OFF forces xterm's DOM renderer. Applies to
   *  terminals opened after the change (relaunch to switch every terminal). */
  terminalGpuEnabled: boolean;
  /** Which xterm renderer to attach. Supersedes the two-state
   *  `terminalGpuEnabled`, which could only pick between WebGL and DOM and so
   *  had no way to name the middle option: xterm's 2D-canvas renderer, which
   *  rasterizes glyphs like WebGL but composites one plain canvas layer
   *  instead of a live GL surface. The two stay in sync (see
   *  setTerminalRenderer) so the existing toggle keeps working; this is the
   *  value the renderer actually reads. Applies to terminals opened after the
   *  change (relaunch to switch every terminal). */
  terminalRenderer: TerminalRendererKind;
  /** iTerm-style copy-on-select: a finished mouse selection in any terminal
   *  is written to the clipboard automatically. ON by default. */
  terminalCopyOnSelect: boolean;
  /** Let Termic's terminals share command history: a command typed in one
   *  task is immediately visible to ↑ in every other open Termic terminal.
   *  ON by default.
   *
   *  This is not a terminal-rendering concern, but it has the same shape as
   *  the settings around it: a per-spawn fact read at shell start. Rust
   *  implements it by pointing the PTY's zsh at a startup shim (`ZDOTDIR`)
   *  that sources the user's real dotfiles and enables zsh's SHARE_HISTORY
   *  before their .zshrc runs, so their own settings still win. zsh only; fish already
   *  shares one history file by default, and bash has no equivalent env hook
   *  for an interactive login shell. Applies to terminals opened after the
   *  change. */
  shareShellHistory: boolean;
  editorFontSize: number;
  /** Whole-app zoom, in percent (100 = native). Applied via the webview's
   *  native page zoom (see applyUiScale), so it scales every chrome surface
   *  uniformly, terminals and editor included, like browser zoom. Independent
   *  of the per-pane terminal/editor font sizes. */
  uiScale: number;
  /** Enable font ligatures (=>, !==, ...) in the editor. */
  codeLigatures: boolean;
  /** Show git blame for the CURSOR'S LINE ONLY, as dimmed text after the
   *  code (VS Code's `git.blame.editorDecoration.enabled`). OFF by default,
   *  same as VS Code's own and the same opt-in shape as `loadRemoteImages`:
   *  with it off nothing is fetched and the extension is never constructed.
   *  Deliberately not a whole-file blame column either: see inlineBlameExt.ts
   *  for why every-line annotation is the expensive shape. */
  inlineBlame: boolean;
  /** Soft-wrap long lines in the editor instead of scrolling sideways. Off by
   *  default, like VS Code's `editor.wordWrap`. Display only: the file on disk
   *  is untouched. No toolbar control, on purpose: Settings and the command
   *  palette's "Toggle word wrap" are the two ways in. */
  editorWordWrap: boolean;
  /** Whether the editor OFFERS code intelligence (GH #174). ON by default: the
   *  offer costs one IPC call per editor open and nothing else, while burying
   *  it behind a settings toggle meant nobody found the feature. It never
   *  turns navigation on by itself — the chip is one click, and arming a
   *  checkout is where the real cost is agreed to (see docs/plans/lsp.md).
   *  Turning this OFF hides the chip everywhere, for people who never want
   *  it: no affordance, nothing imported, no language server. */
  codeIntelligence: boolean;
  /** Let the language server report type errors and warnings, on top of the
   *  navigation it is really here for.
   *
   *  OFF by default, which is a deliberate reversal. A type checker's opinion
   *  about code you are READING is mostly noise: a Django project without
   *  django-stubs underlines every model query, zuban calls a third-party
   *  admin widget's types an error, and a WXT extension reports its own
   *  generated globals as undefined. Every one of those is the environment
   *  rather than the code, each needs its own configuration to silence, and
   *  none of them helps you follow a symbol through a diff an agent just
   *  wrote, which is what this feature exists for.
   *
   *  Turning it off costs nothing else: hover, go to definition, find usages,
   *  the file outline, Search Everywhere and completion all come from the same
   *  server and are unaffected. Someone who wants the checker turns it on. */
  codeIntelDiagnostics: boolean;
  /** Which server to run for a language, by the name the catalog prints
   *  ({ python: "ty" }). A language with no entry uses termic's own order.
   *
   *  Machine-local, and deliberately not part of the project: whether this
   *  machine runs zuban or basedpyright is not a colleague's decision, and
   *  the answer usually follows what the person has installed. */
  codeIntelServers: Record<string, string>;
  /** A command line to run for a language instead of anything termic knows
   *  about ({ python: "pylsp" }). The escape hatch for a server we do not
   *  ship; a project can override it. */
  codeIntelCommands: Record<string, string>;
  /** Footer readouts the user switched OFF, per agent entry id. Stores only
   *  the exceptions, so an agent added later shows both by default and a
   *  record that fails to parse loses nothing but the opt-outs. */
  agentFooterHidden: Record<string, AgentFooterHidden>;
  /** Show the memory disclosure when arming a checkout for code intelligence.
   *  Ticking "don't ask again" in that prompt is what turns the second
   *  checkout into a single click. */
  confirmBeforeCodeIntel: boolean;
  /** List EVERY installed font family in the font pickers, not just the
   *  is_monospace()-detected subset. OFF by default: the wall exists because
   *  proportional fonts break terminal column math, but font-kit's monospace
   *  detection misses some legitimate monos (unusual naming, missing OS/2
   *  flags) and this is the escape hatch. */
  showAllInstalledFonts: boolean;
  /** How a task row's tab list (its "agents") expands in the sidebar:
   *  - "chevron": only the chevron toggles. Row click just activates.
   *               No auto-expand. Default — most predictable.
   *  - "click":   click on the active row's title also toggles, AND the
   *               task auto-expands when it grows to 2+ agents.
   *  - "always":  tasks are always expanded by default. The chevron
   *               still collapses, and that collapsed-state sticks. */
  taskExpandMode: "chevron" | "click" | "always";
  /** When true, projects with no active tasks are hidden from the
   *  sidebar list and folded behind a "Show N inactive" row at the bottom.
   *  Keeps a long project list (repos you've added but aren't actively
   *  working in) from crowding out the projects that have live agents. */
  hideInactiveProjects: boolean;
  /** How many archived tasks the board's Archived column renders, most
   *  recent first: the factory default, everything, or a custom number.
   *  A render cap only: the column badge always shows the full count, and
   *  History still lists every archived task. */
  boardArchiveLimitMode: BoardArchiveLimitMode;
  /** The custom cap, used only while boardArchiveLimitMode is "custom";
   *  taken as-is (no bounds by design). */
  boardArchiveLimit: number;
  /** Columns kept on the board even when empty. A pin is a SETTING, not a
   *  this-visit toggle: it used to be BoardView state and did not survive the
   *  view unmounting, which read as the column randomly disappearing. */
  boardPinnedColumns: BoardStateColumn[];
  /** The sidebar's STATUS section above PROJECTS (docs/ui.md "The sidebar's
   *  status section"). Off by default: it pays off with many parallel tasks
   *  and is clutter with two. */
  showStatusSection: boolean;
  /** Project and group headers in capitals; off shows names as typed. */
  uppercaseNames: boolean;
  /** Settings > Appearance > Remote in the sidebar: the REMOTE section (or,
   *  with nothing in it, the footer's globe). On by default; off for
   *  someone who never uses servers, phones or paired computers. */
  showRemote: boolean;
  /** Settings > Appearance > Window: the title bar's "Send to main" button
   *  on worktree tasks. Off by default: it is wide and most people merge
   *  their own way. */
  showSendToMain: boolean;
  /** Whether the sidebar's STATUS section is collapsed in place. */
  statusSectionCollapsed: boolean;
  /** The Kanban entry in the sidebar's primary nav, the only way into the
   *  board. On by default; off hides the entry for people who never use it. */
  showBoard: boolean;
  /** The Todos entry in the sidebar's primary nav, the triage workspace.
   *  On by default; off hides the entry for people who never use it. */
  showTodos: boolean;
  /** A task row's plan progress in the sidebar: the ring and done/total,
   *  the ring alone, or nothing. */
  planBadge: "full" | "ring" | "none";
  /** The Plan panel folds its completed steps into one line. */
  planCollapseDone: boolean;
  /** The Scheduled entry in the sidebar's primary nav: never, only while
   *  this profile has a schedule ("auto"), or always. Always by default, the
   *  shape it shipped in. */
  scheduledNav: ScheduledNavMode;
  /** The dashed "New task" button under a project's tasks: only on an empty
   *  project, "auto" (also under every project while there are two or
   *  fewer, where a long task list puts the header's `+` far from where the
   *  new task lands), or always. Auto by default. */
  newTaskButton: NewTaskButtonMode;
  remoteDisplay: RemoteDisplay;
  /** Per new-task-menu entry: where it shows. Only overrides are stored;
   *  `launcherVisibilityOf` (lib/launcherUsage) supplies the defaults. */
  launcherVisibility: Record<string, LauncherVisibility>;
  /** Which task rows in the sidebar tree draw their location glyph (link =
   *  main checkout, branch = worktree). Both by default. */
  taskLocationIcon: TaskLocationIconMode;
  /** What a sidebar task row draws for its PR: the state glyph, the number
   *  (`#367`), both, or nothing. The number alone by default: it carries the
   *  state's colour, so the glyph beside it says the same thing twice. */
  taskPrBadge: TaskPrBadgeMode;
  taskBranchName: TaskBranchNameMode;
  /** Per-bucket overrides of the default fold (count-only buckets start
   *  closed). Only buckets the user toggled are stored. */
  statusBucketCollapsed: StatusBucketCollapsed;
  /** Status rows expanded to their agent tabs. Separate from the tree's
   *  task collapse, so opening one here never opens the tree's. */
  statusTaskExpanded: StatusTaskExpanded;
  /** Group captions folded in the status section. Separate from the tree's
   *  task-group collapse, so folding one here never folds the tree's. */
  statusGroupCollapsed: StatusGroupCollapsed;
  /** When true (GH #260), a WORKTREE task is labelled by its branch
   *  everywhere it is named in the UI, instead of by the title typed at
   *  creation. A week-old task's typed name goes stale; the branch is what
   *  the PR, `git log` and every conversation about the work call it.
   *  Everything else keeps its name: a plain-folder task has no branch, and
   *  a main checkout's branch is the shared checkout's HEAD, not an
   *  identity. The typed name is never lost: it stays in the row tooltip
   *  and is what rename edits. Off by default.
   *
   *  The branch shown is the one frozen on the task record at creation,
   *  the same value the breadcrumb reads. Checking out a different
   *  branch inside the worktree does NOT rewrite it: reading live HEAD
   *  would mean a git call per sidebar row on every render. */
  useBranchAsTaskName: boolean;
  /** #512: a task you never named follows its agent's session title
   *  "always" (its later renames too) or takes it "once". */
  autoNameFollow: AutoNameFollow;
  /** The sparkle on a task whose name is still automatic. */
  autoNameIcon: boolean;
  /** Minutes between background checks of an open PR's status. */
  prPollMinutes: number;
  /** Minutes between checks of a merged or closed PR. */
  prSettledMinutes: number;
  /** Minutes between checks for new PR comments on watched tasks. */
  prCommentsMinutes: number;
  /** When double-Shift opens Search Everywhere. The one shortcut with no
   *  chord, so "give it a different key" is not on offer and the choice is
   *  about the gesture itself. The reason it needs one is real: it is two taps
   *  of the key that starts every capital letter, so a fast typist can open a
   *  dialog over what they are writing.
   *
   *    off              never.
   *    left             two taps of the LEFT Shift (the default). The right
   *                     one is what a touch typist holds for left-hand
   *                     capitals, which is where the accidents come from.
   *                     Cheap to hit on purpose, hard to hit by accident.
   *    any              either Shift, twice. JetBrains' own behaviour.
   *    outside-terminal either Shift, but never while a terminal has focus,
   *                     which is where most typing happens.
   *
   *  Lives with the shortcuts rather than with code navigation, because the
   *  dialog searches FILES first and symbols only where a checkout is armed. */
  doubleShiftMode: DoubleShiftMode;
  /** Whether the recently-used-tabs gesture is on (see CTRL_TAB_MODES). Its
   *  keys are `recentTabsGesture`, ⌃⇥ / ⌃⇧⇥ unless rebound; the name is
   *  historic, kept so stored prefs carry over.
   *
   *  It earns a switch because the gesture is claimed before the focused
   *  terminal sees the key, and with the default that is the one Ctrl chord
   *  termic keeps for itself: everything else with only Ctrl on it goes to
   *  the terminal (GH #10). Nothing observable is lost with ⌃⇥ (xterm sends
   *  it as a plain tab), and the recorder refuses the keys a terminal needs,
   *  but somebody who wants that rule to have no exceptions can have it. */
  ctrlTabMode: CtrlTabMode;
  /** Which modifier is held and which key is tapped for the recently-used-tabs
   *  walk. Read through `readHoldGesture`, so a value this platform cannot
   *  use (Cmd, synced from a Mac to Linux) reads as ⌃⇥ without being
   *  rewritten. */
  recentTabsGesture: HoldGesture;
  /** The stored gesture when this platform cannot use it (and the default is
   *  running instead), else null. Settings says so and offers the reset. */
  recentTabsGestureRefused: HoldGesture | null;
  /** Last-used view for markdown edit tabs (source / preview / split).
   *  New markdown tabs open in this mode, and toggling a tab's view
   *  updates it — so the app remembers however you last looked at a doc. */
  markdownDefaultView: MarkdownView;
  /** The markdown preview's reader settings (measure, wide content, type,
   *  line numbers), from the review menu. Every preview reads it. Replaced
   *  only when a value changes, so a selector on it is stable. */
  markdownReader: ReaderSettings;
  /** The outline rail in a markdown tab's preview-only view. OFF by default. */
  markdownOutline: boolean;
  /** The same in split view, its own switch: beside the editor the pane is
   *  half as wide, and the rail would take a column of it. OFF by default. */
  markdownOutlineSplit: boolean;
  /** Write a checkbox or block edit made on the preview straight to disk,
   *  unless the buffer was already dirty. ON by default (docs/markdown.md,
   *  "Edits"). */
  markdownSavePreviewEdits: boolean;
  /** Same three modes for SVG tabs (GH #247), tracked separately from
   *  markdown: clicking an .svg in the file tree has always shown the
   *  picture, so this defaults to "preview" even for someone whose markdown
   *  default is "source". */
  svgDefaultView: MarkdownView;
  /** Same three modes for HTML tabs, its own pref for the reason SVG has one:
   *  an agent's HTML report is something you open to read, so this defaults
   *  to "preview" whatever the markdown default is. */
  htmlDefaultView: MarkdownView;
  /** Prefix prepended to auto-generated worktree branch names in the New
   *  task dialog (e.g. "feature" → "feature/my-task"). Empty means no
   *  prefix. The user can still freely edit the branch field per task. */
  branchPrefix: string;
  /** Which app the title bar's folder button opens the task worktree in.
   *  Defaults to the file manager, which is what that button did before it
   *  became a picker.
   *
   *  Holds the label and kind as well as the key so the button can paint its
   *  icon and tooltip with no IPC: detection is a Rust call, and running it on
   *  a render path is docs/performance.md bear trap 5. Parsed ONCE here at
   *  module load, so the object identity is stable and an unrelated prefs
   *  write cannot invalidate the title bar's selector. */
  openWithApp: OpenWithPick;
  /** Minimum delay (ms) enforced between consecutive message-queue sends to
   *  the same agent. A throttle on the "ralph loop": even if the agent
   *  reports work-done in under this window (or a false "done" fires), the
   *  next queued message waits out the remainder. Default 10000 (10s). 0
   *  disables the floor. Applies to "Send now" too. */
  queueMinIntervalMs: number;
  /** How long an agent may look BUSY with nothing coming out of its PTY before
   *  a queued message is delivered anyway. Milliseconds.
   *
   *  The queue drains on work-done, so a work-done that never arrives is a
   *  queue that never drains: reported as an agent that "got stuck in a state
   *  and never received messages from other agents". The existing backstop
   *  clears a stuck spinner after twenty minutes and only for work-done-capable
   *  agents with a live PTY, which for a handoff between agents is
   *  indistinguishable from never.
   *
   *  Measured on OUTPUT, not on the clock: an agent that is really working
   *  prints something (a spinner tick, a token), so total silence is the honest
   *  signal that the done was missed. Default 240000 (4 minutes). 0 disables
   *  it, which restores the old behaviour exactly. */
  queueStallMs: number;
  /** Resolved keyboard shortcut bindings (defaults merged with the user's
   *  overrides). Read live by `useShortcuts`; edited from the Shortcuts
   *  settings page. */
  shortcuts: BindingMap;
  /** Dim inactive split panes. ON by default. */
  splitPaneDim: boolean;
  /** Dimming intensity 0–100 (percentage of black overlay). Default 30. */
  splitPaneDimAmount: number;

  setEditorFontId:    (id: string) => void;
  setLanguage:        (l: LanguagePref) => void;
  setEditorThemeIdDark:  (id: string) => void;
  setEditorThemeIdLight: (id: string) => void;
  setTerminalFontId:  (id: string) => void;
  setTerminalFontSize:(px: number) => void;
  setTerminalLetterSpacing:(px: number) => void;
  setTerminalScrollback:  (n: number) => void;
  setTerminalOptionAsMeta: (v: boolean) => void;
  setTerminalGpuEnabled: (v: boolean) => void;
  setShareShellHistory: (v: boolean) => void;
  setTerminalRenderer: (v: TerminalRendererKind) => void;
  setTerminalCopyOnSelect: (v: boolean) => void;
  setEditorFontSize:  (px: number) => void;
  /** Set whole-app zoom (percent, clamped to UI_SCALE_MIN..MAX). */
  setUiScale:         (pct: number) => void;
  /** Bump zoom by one step in either direction (for the Cmd +/- shortcuts). */
  nudgeUiScale:       (dir: 1 | -1) => void;
  setCodeLigatures:   (v: boolean) => void;
  setInlineBlame:     (v: boolean) => void;
  setEditorWordWrap:  (v: boolean) => void;
  toggleEditorWordWrap: () => void;
  setCodeIntelligence:  (v: boolean) => void;
  setCodeIntelDiagnostics: (v: boolean) => void;
  /** Pick the server for a language, or `null` to go back to termic's order. */
  setCodeIntelServer: (language: string, server: string | null) => void;
  /** Set the command line for a language, or `null` to stop using one. */
  setCodeIntelCommand: (language: string, command: string | null) => void;
  /** Show or hide one footer readout for one agent. */
  setAgentFooterShown: (agentId: string, part: AgentFooterPart, shown: boolean) => void;
  setConfirmBeforeCodeIntel: (v: boolean) => void;
  toggleInlineBlame:  () => void;
  setShowAllInstalledFonts: (v: boolean) => void;
  /** Restore every Appearance-section pref (fonts, sizes, weight,
   *  letter-spacing, ligatures) to `APPEARANCE_DEFAULTS`. Theme is
   *  left alone — it's not part of the Appearance page. */
  resetAppearance:    () => void;
  setThemeMode:       (m: ThemeMode) => void;
  /** Show `m` without persisting it: the command palette's live preview.
   *  Quitting mid-preview reopens on the last `setThemeMode`, and
   *  `loadCustomThemes` leaves the active theme alone until the palette
   *  commits or rolls back (both through `setThemeMode`). */
  previewThemeMode:   (m: ThemeMode) => void;
  /** Convenience: cycle auto → light → dark → auto. */
  cycleThemeMode:     () => void;
  /** Fetch + sanitize the custom theme files, then reconcile the active
   *  selection: file deleted → fall back to "claude-contrast" (persisted), file
   *  edited → re-apply vars + bump customThemeRev. Safe to fire often. */
  loadCustomThemes:   () => Promise<void>;
  loadImportedThemes: () => Promise<void>;
  /** Save import `id` (`custom:ghostty:x`) as a native theme file and switch
   *  to that copy, so the pick syncs and survives the source file. Rejects
   *  when the save fails, leaving the theme mode untouched. */
  pickImportedTheme:  (id: `custom:${string}`) => Promise<void>;
  setDesktopNotifications: (v: boolean) => void;
  setAttentionPanel: (v: boolean) => void;
  setNoticeMuted: (key: string, muted: boolean) => void;
  setCompletionSound: (v: boolean) => void;
  setCompletionSoundId: (id: CompletionSoundId) => void;
  setSettledHighlight: (v: boolean) => void;
  setConfirmBeforeCloseAgentTab: (v: boolean) => void;
  setConfirmBeforeArchiveTask: (v: boolean) => void;
  setOfferTouchIdForSudo: (v: boolean) => void;
  setConfirmBeforeAccountRestart: (v: boolean) => void;
  setArchiveDeleteBranch: (v: boolean) => void;
  setFreeIdleBuildDirs: (v: boolean) => void;
  setFreeIdleBuildDirsDays: (days: number) => void;
  setWorkingIndicator: (v: boolean) => void;
  setPartialDoneIndicator: (v: boolean) => void;
  setAttentionIndicator: (v: boolean) => void;
  setLoadRemoteImages: (v: boolean) => void;
  setSidebarHoverReveal: (v: boolean) => void;
  setProfileSidebarWash: (v: boolean) => void;
  setFindInFilesRegex: (v: boolean) => void;
  setFindInFilesMatchCase: (v: boolean) => void;
  setGlobalDefaultSandboxKind: (v: SandboxSelection) => void;
  setSandboxBypassPermissions: (v: boolean) => void;
  setDefaultYolo: (v: boolean) => void;
  setAllowScope: (s: "agent" | "project" | "repo" | null) => void;
  setSecretsAllowScope: (s: "task" | "role" | null) => void;
  setTaskExpandMode: (m: "chevron" | "click" | "always") => void;
  setHideInactiveProjects: (v: boolean) => void;
  setBoardArchiveLimitMode: (m: BoardArchiveLimitMode) => void;
  setBoardArchiveLimit: (n: number) => void;
  setBoardPinnedColumns: (cols: readonly BoardStateColumn[]) => void;
  setShowStatusSection: (v: boolean) => void;
  setUppercaseNames: (v: boolean) => void;
  setShowRemote: (v: boolean) => void;
  setShowSendToMain: (v: boolean) => void;
  setStatusSectionCollapsed: (v: boolean) => void;
  setShowBoard: (v: boolean) => void;
  setShowTodos: (v: boolean) => void;
  setPlanBadge: (v: "full" | "ring" | "none") => void;
  setPlanCollapseDone: (v: boolean) => void;
  setScheduledNav: (m: ScheduledNavMode) => void;
  setNewTaskButton: (m: NewTaskButtonMode) => void;
  setRemoteDisplay: (patch: Partial<RemoteDisplay>) => void;
  setLauncherVisibility: (id: string, v: LauncherVisibility | null) => void;
  setTaskLocationIcon: (m: TaskLocationIconMode) => void;
  setTaskPrBadge: (m: TaskPrBadgeMode) => void;
  setTaskBranchName: (m: TaskBranchNameMode) => void;
  setStatusBucketCollapsed: (bucket: StatusBucket, collapsed: boolean) => void;
  /** `liveIds`: the tasks that still exist, so dead ids are pruned on write. */
  setStatusTaskExpanded: (taskId: string, expanded: boolean, liveIds: readonly string[]) => void;
  /** `liveGroupIds`: the groups that still exist, pruned on write the same way. */
  setStatusGroupCollapsed: (groupId: string, collapsed: boolean, liveGroupIds: readonly string[]) => void;
  setUseBranchAsTaskName: (v: boolean) => void;
  setAutoNameFollow: (v: AutoNameFollow) => void;
  setAutoNameIcon: (v: boolean) => void;
  setPrPollMinutes: (v: number) => void;
  setPrSettledMinutes: (v: number) => void;
  setPrCommentsMinutes: (v: number) => void;
  setDoubleShiftMode: (v: DoubleShiftMode) => void;
  setCtrlTabMode: (v: CtrlTabMode) => void;
  setRecentTabsGesture: (g: HoldGesture) => void;
  setMarkdownDefaultView: (v: MarkdownView) => void;
  /** Merge into the reader settings (validated: see parseReaderSettings). */
  setMarkdownReader: (patch: Partial<ReaderSettings>) => void;
  setMarkdownOutline: (v: boolean) => void;
  setMarkdownOutlineSplit: (v: boolean) => void;
  setMarkdownSavePreviewEdits: (v: boolean) => void;
  setSvgDefaultView: (v: MarkdownView) => void;
  setHtmlDefaultView: (v: MarkdownView) => void;
  setBranchPrefix: (v: string) => void;
  setOpenWithApp: (p: OpenWithPick) => void;
  setQueueMinIntervalMs: (ms: number) => void;
  setQueueStallMs: (ms: number) => void;
  setSplitPaneDim: (v: boolean) => void;
  setSplitPaneDimAmount: (v: number) => void;
  /** Rebind a single shortcut. */
  setShortcut: (id: ShortcutId, binding: Binding) => void;
  /** Restore one shortcut to its factory binding. */
  resetShortcut: (id: ShortcutId) => void;
  /** Restore every shortcut to its factory binding. */
  resetAllShortcuts: () => void;
}

const lsGet = (k: string, fallback: string) => {
  try { return localStorage.getItem(k) ?? fallback; } catch { return fallback; }
};
const lsGetNum = (k: string, fallback: number) => {
  const v = Number(lsGet(k, String(fallback)));
  return Number.isFinite(v) ? v : fallback;
};
export type ScheduledNavMode = "off" | "auto" | "always";
/** Anything unrecognised is the default, so a hand-edited or older value
 *  never hides the entry. */
export function parseScheduledNav(raw: string): ScheduledNavMode {
  return raw === "off" || raw === "auto" ? raw : "always";
}
export type { LauncherVisibility } from "@/lib/launcherUsage";
export type NewTaskButtonMode = "empty" | "auto" | "always";
export function parseNewTaskButton(raw: string): NewTaskButtonMode {
  // Default "always": the button under a project's tasks is the visible way
  // to start one (the header's `+` is hover-only beside it). "empty" (only
  // where a project has none yet) is the opt-out in Settings.
  return raw === "auto" || raw === "empty" ? raw : "always";
}
/** Whether a project draws the "New task" button under its tasks. */
/** How the sidebar's REMOTE drawer draws other computers, set from its own
 *  display menu so remote rows can be quieter than local ones. */
export interface RemoteDisplay {
  /** A computer's and a project's New task "+": always, on hover, or never. */
  /** Each project's New task row under its tasks. */
  newTask: "always" | "never";
  /** The connect switch on a computer's row (it is always in the ⋯ menu). */
  /** The connect switch is on each computer's row unless hidden. Inverted
   *  from the earlier off-by-default option, so a saved "off" does not stick. */
  hideSwitch: boolean;
  /** Working / done counts on a computer row that is folded. */
  counts: boolean;
  /** Offline and switched-off computers: one "N offline" line, or a line each. */
  offline: "gather" | "each";
  /** A computer's projects with nothing running fold into "Inactive projects". */
  inactiveAtBottom: boolean;
}
export const REMOTE_DISPLAY_DEFAULT: RemoteDisplay = { newTask: "never", hideSwitch: false, counts: true, offline: "gather", inactiveAtBottom: false };
export function parseRemoteDisplay(raw: string): RemoteDisplay {
  try {
    const v = JSON.parse(raw) as Partial<RemoteDisplay>;
    const d = REMOTE_DISPLAY_DEFAULT;
    return {
      // Off by default; only an explicit "always" turns it on ("hover", the
      // earlier default, reads as the default).
      newTask: v.newTask === "always" ? "always" : d.newTask,
      hideSwitch: typeof v.hideSwitch === "boolean" ? v.hideSwitch : d.hideSwitch,
      counts: typeof v.counts === "boolean" ? v.counts : d.counts,
      offline: v.offline === "each" || v.offline === "gather" ? v.offline : d.offline,
      inactiveAtBottom: typeof v.inactiveAtBottom === "boolean" ? v.inactiveAtBottom : d.inactiveAtBottom,
    };
  } catch { return REMOTE_DISPLAY_DEFAULT; }
}

export function newTaskButtonShown(mode: NewTaskButtonMode, taskCount: number, projectCount: number): boolean {
  return taskCount === 0 || mode === "always" || (mode === "auto" && projectCount <= 2);
}
export type TaskLocationIconMode = "both" | "main" | "worktree" | "none";
export function parseTaskLocationIcon(raw: string): TaskLocationIconMode {
  return raw === "main" || raw === "worktree" || raw === "none" ? raw : "both";
}
export type TaskPrBadgeMode = "both" | "icon" | "number" | "none";
/** Where a sidebar task row prints its branch, separate from the location
 *  glyph: off, after the name, right-aligned on the row, or on a second line. */
export type TaskBranchNameMode = "none" | "inline" | "right" | "below";
export function parseTaskBranchName(raw: string): TaskBranchNameMode {
  return raw === "inline" || raw === "right" || raw === "below" ? raw : "none";
}
export function parseTaskPrBadge(raw: string): TaskPrBadgeMode {
  return raw === "both" || raw === "icon" || raw === "none" ? raw : "number";
}
/** Whether a task row in the tree draws its location glyph under `mode`. */
export function taskLocationIconShown(mode: TaskLocationIconMode, isMainCheckout: boolean | undefined): boolean {
  return mode === "both" || mode === (isMainCheckout ? "main" : "worktree");
}
/** Whether the Scheduled nav entry shows. "auto" counts ANY schedule on a
 *  live task, paused ones included: the view is where a paused schedule is
 *  switched back on, so pausing the only one must not remove the way to it. */
export function scheduledNavVisible(mode: ScheduledNavMode, hasSchedule: boolean): boolean {
  return mode === "always" || (mode === "auto" && hasSchedule);
}

const lsGetBool = (k: string, fallback: boolean) => lsGet(k, fallback ? "1" : "0") === "1";

/** Resolve the stored keybinding overrides onto the defaults. Merging onto
 *  defaults (rather than trusting the stored blob) means commands added in a
 *  later version always have a binding even if the saved JSON predates them,
 *  and a malformed entry just falls back to its default. */
function loadShortcuts(): BindingMap {
  const merged: BindingMap = { ...DEFAULT_BINDINGS };
  try {
    const raw = localStorage.getItem(LS_SHORTCUTS);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, Partial<Binding> | null>;
      // "open-shortcuts" was removed as a bindable shortcut in 0.17.4 — wipe any stored binding.
      if ("open-shortcuts" in parsed) {
        delete parsed["open-shortcuts"];
        try { localStorage.setItem(LS_SHORTCUTS, JSON.stringify(parsed)); } catch {}
      }
      for (const id of Object.keys(merged) as ShortcutId[]) {
        const b = parsed[id];
        // null is "unbound". The whole map is persisted on every change, so a
        // command that ships without a chord (search-everywhere) is stored as
        // null, and null is only ever its default: read it as "no override",
        // so a default added in a later version still reaches this profile.
        if (b === null) continue;
        if (b && typeof b.key === "string"
            && typeof b.cmd === "boolean" && typeof b.shift === "boolean" && typeof b.alt === "boolean") {
          merged[id] = { cmd: b.cmd, shift: b.shift, alt: b.alt, key: b.key };
        }
      }
    }
  } catch {}
  return merged;
}

function persistShortcuts(map: BindingMap) {
  try { localStorage.setItem(LS_SHORTCUTS, JSON.stringify(map)); } catch {}
}

/** Factory defaults for the Appearance section — single source of
 *  truth for both first-launch fallbacks and the "Reset to defaults"
 *  button. Default weight is 500 (Medium), not 400: xterm's WebGL
 *  addon rasterizes glyphs through Canvas2D, and WKWebView's Canvas2D
 *  path renders noticeably lighter than Core Text (what iTerm /
 *  Terminal.app use). 500 closes most of that gap out of the box. */
export const APPEARANCE_DEFAULTS = {
  editorFontId:          "jetbrains",
  terminalFontId:        "jetbrains",
  terminalFontSize:      13,
  terminalLetterSpacing: 1,
  terminalScrollback:    5000,
  terminalOptionAsMeta:  false,
  terminalGpuEnabled:    true,
  terminalRenderer:      "webgl" as TerminalRendererKind,
  shareShellHistory:     true,
  editorFontSize:        13,
  uiScale:               100,
  codeLigatures:         true,
  inlineBlame:           false,
  editorWordWrap:        false,
  codeIntelligence:        true,
  codeIntelDiagnostics:    false,
  codeIntelServers:        {},
  codeIntelCommands:       {},
  showAllInstalledFonts: false,
} as const;

/** A corrupt blob falls back to "no preference", which is the default order:
 *  every language still gets a server. */
const lsRecord = (key: string): Record<string, string> => {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string" && v),
    ) as Record<string, string>;
  } catch { return {}; }
};
/** Which footer readouts are hidden, per agent. Only `true` survives the
 *  parse: anything else is read as "shown", the default. */
function readFooterHidden(): Record<string, AgentFooterHidden> {
  try {
    const raw = localStorage.getItem(LS_FOOTER_HIDDEN);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, AgentFooterHidden> = {};
    for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const e: AgentFooterHidden = {};
      for (const part of AGENT_FOOTER_PARTS) {
        if ((v as Record<string, unknown>)[part] === true) e[part] = true;
      }
      if (Object.keys(e).length) out[id] = e;
    }
    return out;
  } catch { return {}; }
}
// Migrated from the old boolean LS_DEFAULT_SANDBOX (on = "enforce", off =
// "off") the first time this reads - the new key wins once it exists, so
// the migration only ever applies once per browser profile. No Rust side
// to migrate: this was always a local-only pref, never persisted settings.
function readInitialDefaultSandboxKind(): SandboxSelection {
  const stored = lsGet(LS_DEFAULT_SANDBOX_KIND, "");
  // No Seatbelt on this OS: only off and docker are choices here.
  if (!SEATBELT_AVAILABLE) return stored === "docker" ? "docker" : "off";
  if (stored === "off" || stored === "monitor" || stored === "enforce" || stored === "enforce-fs" || stored === "docker") {
    return stored;
  }
  return lsGetBool(LS_DEFAULT_SANDBOX, false) ? "enforce" : "off";
}

/** Every field of the store that comes from localStorage, parsed now.
 *
 *  The ONE parse path. Module load seeds the store from it, and
 *  `reloadPrefsFromStorage` runs it again when config sync has written keys
 *  behind the store's back (src/lib/configSync.ts), so a stored value can
 *  never be read two different ways. Pure: it reads, it never writes. */
function readStoredPrefs() {
  const initialEditorFont   = lsGet(LS_EDITOR_FONT, APPEARANCE_DEFAULTS.editorFontId);
  const initialEditorThemeDark  = lsGet(LS_EDITOR_THEME, "auto");
  // Seeds from the pre-split value on first read (no LS_EDITOR_THEME_LIGHT
  // key yet) so an existing explicit pick (or "auto") keeps applying to
  // both modes exactly as before, until the user overrides light on its own.
  const initialEditorThemeLight = lsGet(LS_EDITOR_THEME_LIGHT, initialEditorThemeDark);
  const initialTerminalFont = lsGet(LS_TERMINAL_FONT, APPEARANCE_DEFAULTS.terminalFontId);
  const initialTerminalSize = lsGetNum(LS_TERMINAL_SIZE, APPEARANCE_DEFAULTS.terminalFontSize);
  const initialTerminalLetterSpacing = Math.max(0, Math.round(lsGetNum(LS_TERMINAL_LETTERSPACING, APPEARANCE_DEFAULTS.terminalLetterSpacing)));
  const initialTerminalScrollback    = Math.max(1000, Math.min(100000, Math.round(lsGetNum(LS_TERMINAL_SCROLLBACK, APPEARANCE_DEFAULTS.terminalScrollback))));
  const initialTerminalOptionAsMeta  = lsGetBool(LS_TERMINAL_OPTION_AS_META, APPEARANCE_DEFAULTS.terminalOptionAsMeta);
  const initialTerminalGpuEnabled    = lsGetBool(LS_TERMINAL_GPU, APPEARANCE_DEFAULTS.terminalGpuEnabled);
  // No stored renderer means this profile predates the three-way pref, so honour
  // whatever the old boolean said rather than snapping everyone back to WebGL.
  const initialTerminalRenderer      = parseTerminalRenderer(
    lsGet(LS_TERMINAL_RENDERER, ""),
    initialTerminalGpuEnabled ? "webgl" : "dom",
  );
  const initialTerminalCopyOnSelect  = lsGetBool(LS_TERMINAL_COPY_ON_SELECT, true);
  const initialShareShellHistory     = lsGetBool(LS_SHARE_SHELL_HISTORY, APPEARANCE_DEFAULTS.shareShellHistory);
  const initialEditorSize   = lsGetNum(LS_EDITOR_SIZE, APPEARANCE_DEFAULTS.editorFontSize);
  const initialUiScale      = clampUiScale(lsGetNum(LS_UI_SCALE, APPEARANCE_DEFAULTS.uiScale));
  const initialLigatures    = lsGetBool(LS_LIGATURES, APPEARANCE_DEFAULTS.codeLigatures);
  const initialInlineBlame  = lsGetBool(LS_INLINE_BLAME, APPEARANCE_DEFAULTS.inlineBlame);
  const initialWordWrap     = lsGetBool(LS_EDITOR_WORD_WRAP, APPEARANCE_DEFAULTS.editorWordWrap);
  const initialCodeNav      = lsGetBool(LS_CODE_NAV, APPEARANCE_DEFAULTS.codeIntelligence);
  const initialCodeDiags    = lsGetBool(LS_CODE_DIAGS, APPEARANCE_DEFAULTS.codeIntelDiagnostics);
  const initialCodeServers = lsRecord(LS_CODE_SERVERS);
  const initialCodeCommands = lsRecord(LS_CODE_COMMANDS);
  /** Show the memory disclosure when arming a checkout. Ticking "don't ask
   *  again" is what makes the second checkout a single click. */
  const initialConfirmCodeNav = lsGetBool(LS_CONFIRM_CODE_NAV, true);
  const initialShowAllFonts = lsGetBool(LS_SHOW_ALL_FONTS, APPEARANCE_DEFAULTS.showAllInstalledFonts);
  const initialTheme        = parseThemeMode(lsGet(LS_THEME, "claude-contrast"));
  const initialDesktopNotif = lsGetBool(LS_DESKTOPNOTIF, false);
  const initialMutedNotices = (() => {
    try { const v = JSON.parse(lsGet(LS_MUTED_NOTICES, "[]")); return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []; }
    catch { return []; }
  })();
  const initialCompletionSound = readCompletionSoundEnabled();
  const initialCompletionSoundId = readCompletionSoundId();
  // WIP feature - the "agent has settled" heuristic produces false
  // positives often enough that the highlight is noise more than
  // Default ON. Claude Code's title classifier (Braille spinner glyph
  // while working, "✳" brand prefix when idle — see TerminalPane.tsx
  // classifyTitle) gives us a reliable busy→idle edge for Claude;
  // Codex/Gemini have explicit "Ready"/"Working" title states. Existing
  // users who toggled it OFF keep their setting (lsGetBool returns the
  // stored value when present).
  const initialSettledHighlight = lsGetBool(LS_SETTLED_HIGHLIGHT, true);
  const initialConfirmCloseAgentTab = lsGetBool(LS_CONFIRM_CLOSE_AGENT_TAB, true);
  const initialConfirmArchiveTask = lsGetBool(LS_CONFIRM_ARCHIVE_TASK, true);
  const initialOfferTouchIdForSudo = lsGetBool(LS_OFFER_TOUCH_ID_SUDO, true);
  const initialConfirmAccountRestart = lsGetBool(LS_CONFIRM_ACCOUNT_RESTART, true);
  const initialArchiveDeleteBranch = lsGetBool(LS_ARCHIVE_DELETE_BRANCH, false);
  // OFF by default — experimental re-introduction of the work-in-progress
  // spinner. Opt in via Settings → General.
  const initialWorkingIndicator = lsGetBool(LS_WORKING_INDICATOR, true);
  const initialPartialDoneIndicator = lsGetBool(LS_PARTIAL_DONE_INDICATOR, true);
  // Seeded from `settledHighlight` when this key is absent, which is every
  // install that predates the switch. Attention used to ride that pref, so
  // somebody who had turned the work-done UI off to stop being interrupted
  // would otherwise get bells back on upgrade: a preference silently reversed
  // is worse than one that was never offered.
  const initialAttentionIndicator = lsGetBool(
    LS_ATTENTION_INDICATOR,
    lsGetBool(LS_SETTLED_HIGHLIGHT, true),
  );
  // OFF by default (issue #69): closing the remote-image sandbox gap must not
  // silently start firing image requests for existing users.
  const initialLoadRemoteImages = lsGetBool(LS_LOAD_REMOTE_IMAGES, false);
  const initialSidebarHoverReveal = lsGetBool(LS_SIDEBAR_HOVER_REVEAL, false);
  const initialProfileSidebarWash = lsGetBool(LS_PROFILE_SIDEBAR_WASH, false);
  const initialFindInFilesRegex = lsGetBool(LS_FIND_IN_FILES_REGEX, false);
  const initialFindInFilesMatchCase = lsGetBool(LS_FIND_IN_FILES_MATCH_CASE, false);
  const initialDefaultSandboxKind = readInitialDefaultSandboxKind();
  // ON by default — sandboxed agents bypass their own permission prompts
  // because the seatbelt is the real boundary. Users can opt out.
  const initialSandboxBypass = lsGetBool(LS_SANDBOX_BYPASS, true);
  const initialDefaultYolo = lsGetBool(LS_DEFAULT_YOLO, false);
  const initialAllowScope: "agent" | "project" | "repo" | null = (() => {
    const raw = lsGet(LS_ALLOW_SCOPE, "");
    return raw === "agent" || raw === "project" || raw === "repo" ? raw : null;
  })();
  // null until set from Activity's "Allow by default" menu: a first Allow asks.
  const initialSecretsAllowScope: "task" | "role" | null = (() => {
    const raw = lsGet(LS_SECRETS_ALLOW_SCOPE, "");
    return raw === "task" || raw === "role" ? raw : null;
  })();
  const initialTaskExpandMode: "chevron" | "click" | "always" = (() => {
    const raw = lsGet(LS_TASK_EXPAND_MODE, "chevron");
    return raw === "click" || raw === "always" ? raw : "chevron";
  })();
  const initialHideInactiveProjects = lsGet(LS_HIDE_INACTIVE_PROJECTS, "") === "1";
  const initialBoardArchiveLimitMode = parseBoardArchiveLimitMode(lsGet(LS_BOARD_ARCHIVE_LIMIT_MODE, "default"));
  const initialBoardArchiveLimit = (() => {
    const n = lsGetNum(LS_BOARD_ARCHIVE_LIMIT, BOARD_ARCHIVE_LIMIT_DEFAULT);
    return Number.isFinite(n) ? n : BOARD_ARCHIVE_LIMIT_DEFAULT;
  })();
  const initialBoardPinnedColumns = parseBoardPinnedColumns(lsGet(LS_BOARD_PINNED_COLUMNS, ""));
  const initialShowStatusSection = lsGet(LS_SHOW_STATUS_SECTION, "") === "1";
  const initialUppercaseNames = lsGet(LS_UPPERCASE_NAMES, "") !== "0";
  const initialShowRemote = lsGetBool(LS_SHOW_REMOTE, true);
  const initialShowSendToMain = lsGetBool(LS_SHOW_SEND_TO_MAIN, false);
  const initialStatusSectionCollapsed = lsGet(LS_STATUS_SECTION_COLLAPSED, "") === "1";
  const initialShowBoard = lsGet(LS_SHOW_BOARD, "") !== "0";
  const initialShowTodos = lsGet(LS_SHOW_TODOS, "") !== "0";
  const storedPlanBadge = lsGet(LS_PLAN_BADGE, "");
  const initialPlanBadge: PrefsState["planBadge"] = storedPlanBadge === "ring" || storedPlanBadge === "none" ? storedPlanBadge : "full";
  const initialScheduledNav = parseScheduledNav(lsGet(LS_SCHEDULED_NAV, ""));
  const initialNewTaskButton = parseNewTaskButton(lsGet(LS_NEW_TASK_BUTTON, ""));
  const initialRemoteDisplay = parseRemoteDisplay(lsGet(LS_REMOTE_DISPLAY, ""));
  const initialLauncherVisibility = parseLauncherVisibility(lsGet(LS_LAUNCHER_VISIBILITY, ""));
  const initialTaskLocationIcon = parseTaskLocationIcon(lsGet(LS_TASK_LOCATION_ICON, ""));
  const initialTaskPrBadge = parseTaskPrBadge(lsGet(LS_TASK_PR_BADGE, ""));
  const initialTaskBranchName = parseTaskBranchName(lsGet(LS_TASK_BRANCH_NAME, ""));
  const initialStatusBucketCollapsed = parseStatusBucketCollapsed(lsGet(LS_STATUS_BUCKET_COLLAPSED, ""));
  const initialStatusTaskExpanded = parseIdFlags(lsGet(LS_STATUS_TASK_EXPANDED, ""));
  const initialStatusGroupCollapsed = parseIdFlags(lsGet(LS_STATUS_GROUP_COLLAPSED, ""));
  const initialUseBranchAsTaskName = lsGet(LS_BRANCH_AS_TASK_NAME, "") === "1";
  // Absent means never set, and the gesture ships on, left-Shift only.
  const initialDoubleShiftMode: DoubleShiftMode = (() => {
    const raw = lsGet(LS_DOUBLE_SHIFT_MODE, "left");
    return raw === "off" || raw === "any" || raw === "outside-terminal" ? raw : "left";
  })();
  // Absent means never set, and the gesture ships on.
  const initialCtrlTabMode: CtrlTabMode = lsGet(LS_CTRL_TAB_MODE, "on") === "off" ? "off" : "on";
  const storedRecentTabs = readHoldGesture(lsGet(LS_RECENT_TABS_GESTURE, "") || null);
  const initialMarkdownView: MarkdownView = (() => {
    const raw = lsGet(LS_MD_VIEW, "source");
    return raw === "preview" || raw === "split" ? raw : "source";
  })();
  const initialMarkdownReader = (() => {
    try { return parseReaderSettings(JSON.parse(lsGet(LS_MD_READER, "null"))); }
    catch { return parseReaderSettings(null); }
  })();
  const initialSvgView: MarkdownView = (() => {
    const raw = lsGet(LS_SVG_VIEW, "preview");
    return raw === "source" || raw === "split" ? raw : "preview";
  })();
  const initialHtmlView: MarkdownView = (() => {
    const raw = lsGet(LS_HTML_VIEW, "preview");
    return raw === "source" || raw === "split" ? raw : "preview";
  })();
  const initialBranchPrefix = lsGet(LS_BRANCH_PREFIX, "feature");
  // Decoded here rather than in a selector: parsing per read would mint a fresh
  // object on every store notification and re-render the title bar on writes
  // that have nothing to do with it (bear trap 5). A bad value degrades to the
  // file manager, never throws — this runs before first paint.
  const initialOpenWith = parseOpenWithPick(lsGet(LS_OPEN_WITH, ""));
  // Clamp 0–120s. Default 10s — fast loops (or false "done" oscillation)
  // shouldn't fire prompts at the agent faster than this.
  const initialQueueMinInterval = Math.max(0, Math.min(120000, Math.round(lsGetNum(LS_QUEUE_MIN_INTERVAL, 10000))));
  // Clamp 0 (off) or 30s–60min. Default 4 minutes: long enough that an agent
  // thinking quietly is not interrupted, short enough that a handoff from another
  // agent is not lost for the rest of the session.
  const initialQueueStall = (() => {
    const raw = Math.round(lsGetNum(LS_QUEUE_STALL_MS, 240000));
    if (raw <= 0) return 0;
    return Math.max(30000, Math.min(3600000, raw));
  })();
  return {
    language: parseLanguagePref(lsGet(LS_LANGUAGE, "system")),
    themeMode: initialTheme,
    desktopNotifications: initialDesktopNotif,
    attentionPanel: lsGetBool(LS_ATTENTION_PANEL, false),
    mutedNotices: initialMutedNotices,
    completionSound: initialCompletionSound,
    completionSoundId: initialCompletionSoundId,
    settledHighlight: initialSettledHighlight,
    confirmBeforeCloseAgentTab: initialConfirmCloseAgentTab,
    confirmBeforeArchiveTask: initialConfirmArchiveTask,
    offerTouchIdForSudo: initialOfferTouchIdForSudo,
    confirmBeforeAccountRestart: initialConfirmAccountRestart,
    archiveDeleteBranch: initialArchiveDeleteBranch,
    freeIdleBuildDirs: lsGetBool(LS_FREE_IDLE_BUILD_DIRS, true),
    freeIdleBuildDirsDays: Math.max(1, Math.min(365, Math.round(lsGetNum(LS_FREE_IDLE_BUILD_DIRS_DAYS, 14)))),
    workingIndicator: initialWorkingIndicator,
    partialDoneIndicator: initialPartialDoneIndicator,
    attentionIndicator: initialAttentionIndicator,
    loadRemoteImages: initialLoadRemoteImages,
    sidebarHoverReveal: initialSidebarHoverReveal,
    profileSidebarWash: initialProfileSidebarWash,
    findInFilesRegex: initialFindInFilesRegex,
    findInFilesMatchCase: initialFindInFilesMatchCase,
    globalDefaultSandboxKind: initialDefaultSandboxKind,
    sandboxBypassPermissions: initialSandboxBypass,
    defaultYolo: initialDefaultYolo,
    allowScope: initialAllowScope,
    secretsAllowScope: initialSecretsAllowScope,
    editorFontId: initialEditorFont,
    editorThemeIdDark: initialEditorThemeDark,
    editorThemeIdLight: initialEditorThemeLight,
    terminalFontId: initialTerminalFont,
    terminalFontSize: initialTerminalSize,
    terminalLetterSpacing: initialTerminalLetterSpacing,
    terminalScrollback: initialTerminalScrollback,
    terminalOptionAsMeta: initialTerminalOptionAsMeta,
    terminalGpuEnabled: initialTerminalGpuEnabled,
    terminalRenderer: initialTerminalRenderer,
    terminalCopyOnSelect: initialTerminalCopyOnSelect,
    shareShellHistory: initialShareShellHistory,
    editorFontSize: initialEditorSize,
    uiScale: initialUiScale,
    codeLigatures: initialLigatures,
    inlineBlame: initialInlineBlame,
    editorWordWrap: initialWordWrap,
    codeIntelligence: initialCodeNav,
    codeIntelDiagnostics: initialCodeDiags,
    codeIntelServers: initialCodeServers,
    codeIntelCommands: initialCodeCommands,
    agentFooterHidden: readFooterHidden(),
    confirmBeforeCodeIntel: initialConfirmCodeNav,
    showAllInstalledFonts: initialShowAllFonts,
    taskExpandMode: initialTaskExpandMode,
    hideInactiveProjects: initialHideInactiveProjects,
    boardArchiveLimitMode: initialBoardArchiveLimitMode,
    boardArchiveLimit: initialBoardArchiveLimit,
    boardPinnedColumns: initialBoardPinnedColumns,
    showStatusSection: initialShowStatusSection,
    uppercaseNames: initialUppercaseNames,
    showRemote: initialShowRemote,
    showSendToMain: initialShowSendToMain,
    statusSectionCollapsed: initialStatusSectionCollapsed,
    showBoard: initialShowBoard,
    showTodos: initialShowTodos,
    planBadge: initialPlanBadge,
    planCollapseDone: lsGet(LS_PLAN_COLLAPSE_DONE, "") === "1",
    scheduledNav: initialScheduledNav,
    newTaskButton: initialNewTaskButton,
    remoteDisplay: initialRemoteDisplay,
    launcherVisibility: initialLauncherVisibility,
    taskLocationIcon: initialTaskLocationIcon,
    taskPrBadge: initialTaskPrBadge,
    taskBranchName: initialTaskBranchName,
    statusBucketCollapsed: initialStatusBucketCollapsed,
    statusTaskExpanded: initialStatusTaskExpanded,
    statusGroupCollapsed: initialStatusGroupCollapsed,
    useBranchAsTaskName: initialUseBranchAsTaskName,
    autoNameFollow: (lsGet(LS_AUTO_NAME_FOLLOW, "") === "once" ? "once" : "always") as AutoNameFollow,
    autoNameIcon: lsGet(LS_AUTO_NAME_ICON, "") !== "0",
    prPollMinutes: minutesPref(LS_PR_POLL_MINUTES, PR_POLL_DEFAULTS.open),
    prSettledMinutes: minutesPref(LS_PR_SETTLED_MINUTES, PR_POLL_DEFAULTS.settled),
    prCommentsMinutes: minutesPref(LS_PR_COMMENTS_MINUTES, PR_POLL_DEFAULTS.comments),
    doubleShiftMode: initialDoubleShiftMode,
    ctrlTabMode: initialCtrlTabMode,
    recentTabsGesture: storedRecentTabs.gesture,
    recentTabsGestureRefused: storedRecentTabs.refused,
    markdownDefaultView: initialMarkdownView,
    markdownReader: initialMarkdownReader,
    markdownOutline: lsGetBool(LS_MD_OUTLINE, false),
    markdownOutlineSplit: lsGetBool(LS_MD_OUTLINE_SPLIT, false),
    markdownSavePreviewEdits: lsGetBool(LS_MD_SAVE_EDITS, true),
    svgDefaultView: initialSvgView,
    htmlDefaultView: initialHtmlView,
    branchPrefix: initialBranchPrefix,
    openWithApp: initialOpenWith,
    queueMinIntervalMs: initialQueueMinInterval,
    queueStallMs: initialQueueStall,
    shortcuts: loadShortcuts(),
    splitPaneDim: lsGetBool(LS_PANE_DIM, true),
    splitPaneDimAmount: Math.max(0, Math.min(100, Math.round(lsGetNum(LS_PANE_DIM_AMT, 10)))),
  };
}

const stored = readStoredPrefs();
setDiagnosticsEnabled(stored.codeIntelDiagnostics);
// Same mirror, for the server choice: read once at load, then on every change.
setChosenServers(stored.codeIntelServers);
setChosenCommands(stored.codeIntelCommands);

/** True while the palette previews a theme (`previewThemeMode`), until the
 *  next `setThemeMode` commits or rolls it back. */
let previewing = false;
/** The last `themes_imports` answer and what it was published as, so an
 *  unchanged scan is one compare. */
let lastImports: { raw: string; themes: CustomTheme[] } | null = null;

export const usePrefs = create<PrefsState>(set => ({
  ...stored,
  customThemes: [],
  importedThemes: [],
  customThemeRev: 0,
  systemScheme: readSystemScheme(),

  setEditorFontId: (id) => {
    try { localStorage.setItem(LS_EDITOR_FONT, id); } catch {}
    applyEditorFont(id);
    set({ editorFontId: id });
  },
  setLanguage: (l) => {
    if (usePrefs.getState().language === l) return;  // bear trap 8
    try { localStorage.setItem(LS_LANGUAGE, l); } catch {}
    applyLanguage(l);
    set({ language: l });
  },
  setEditorThemeIdDark: (id) => {
    try { localStorage.setItem(LS_EDITOR_THEME, id); } catch {}
    set({ editorThemeIdDark: id });
  },
  setEditorThemeIdLight: (id) => {
    try { localStorage.setItem(LS_EDITOR_THEME_LIGHT, id); } catch {}
    set({ editorThemeIdLight: id });
  },
  setTerminalFontId: (id) => {
    try { localStorage.setItem(LS_TERMINAL_FONT, id); } catch {}
    // Terminal font does NOT touch --font-mono (which the editor uses);
    // it's read by xterm directly via currentTerminalStack().
    set({ terminalFontId: id });
  },
  setTerminalFontSize: (px) => {
    try { localStorage.setItem(LS_TERMINAL_SIZE, String(px)); } catch {}
    set({ terminalFontSize: px });
  },
  setTerminalLetterSpacing: (px) => {
    // Clamp to non-negative integer. Fractional values misalign the
    // WebGL atlas; very high values break TUI column math.
    const clamped = Math.max(0, Math.min(6, Math.round(px)));
    try { localStorage.setItem(LS_TERMINAL_LETTERSPACING, String(clamped)); } catch {}
    set({ terminalLetterSpacing: clamped });
  },
  setTerminalScrollback: (n) => {
    const clamped = Math.max(1000, Math.min(100000, Math.round(n)));
    try { localStorage.setItem(LS_TERMINAL_SCROLLBACK, String(clamped)); } catch {}
    set({ terminalScrollback: clamped });
  },
  setTerminalOptionAsMeta: (v) => {
    try { localStorage.setItem(LS_TERMINAL_OPTION_AS_META, v ? "1" : "0"); } catch {}
    set({ terminalOptionAsMeta: v });
  },
  // The boolean and the three-way pref are two views of one setting, so both
  // setters write both keys. Letting them drift would mean the toggle and the
  // renderer disagreed about what is mounted, and only the winner would be
  // visible in the UI. Flipping the boolean back ON restores WebGL rather than
  // canvas: "on" has always meant the GPU fast path.
  setTerminalGpuEnabled: (v) => {
    const kind: TerminalRendererKind = v ? "webgl" : "dom";
    try {
      localStorage.setItem(LS_TERMINAL_GPU, v ? "1" : "0");
      localStorage.setItem(LS_TERMINAL_RENDERER, kind);
    } catch {}
    set({ terminalGpuEnabled: v, terminalRenderer: kind });
  },
  setTerminalRenderer: (v) => {
    const gpu = v === "webgl";
    try {
      localStorage.setItem(LS_TERMINAL_RENDERER, v);
      localStorage.setItem(LS_TERMINAL_GPU, gpu ? "1" : "0");
    } catch {}
    set({ terminalRenderer: v, terminalGpuEnabled: gpu });
  },
  setTerminalCopyOnSelect: (v) => {
    try { localStorage.setItem(LS_TERMINAL_COPY_ON_SELECT, v ? "1" : "0"); } catch {}
    set({ terminalCopyOnSelect: v });
  },
  setShareShellHistory: (v) => {
    try { localStorage.setItem(LS_SHARE_SHELL_HISTORY, v ? "1" : "0"); } catch {}
    set({ shareShellHistory: v });
  },
  setEditorFontSize: (px) => {
    try { localStorage.setItem(LS_EDITOR_SIZE, String(px)); } catch {}
    set({ editorFontSize: px });
  },
  setUiScale: (pct) => {
    const clamped = clampUiScale(pct);
    try { localStorage.setItem(LS_UI_SCALE, String(clamped)); } catch {}
    applyUiScale(clamped);
    set({ uiScale: clamped });
  },
  nudgeUiScale: (dir) => {
    usePrefs.getState().setUiScale(usePrefs.getState().uiScale + dir * UI_SCALE_STEP);
  },
  setCodeLigatures: (v) => {
    try { localStorage.setItem(LS_LIGATURES, v ? "1" : "0"); } catch {}
    set({ codeLigatures: v });
  },
  setInlineBlame: (v) => {
    if (usePrefs.getState().inlineBlame === v) return;  // no-op writes re-run every selector
    try { localStorage.setItem(LS_INLINE_BLAME, v ? "1" : "0"); } catch {}
    set({ inlineBlame: v });
  },
  setEditorWordWrap: (v) => {
    if (usePrefs.getState().editorWordWrap === v) return;
    try { localStorage.setItem(LS_EDITOR_WORD_WRAP, v ? "1" : "0"); } catch {}
    set({ editorWordWrap: v });
  },
  toggleEditorWordWrap: () => {
    usePrefs.getState().setEditorWordWrap(!usePrefs.getState().editorWordWrap);
  },
  setConfirmBeforeCodeIntel: (v) => {
    if (usePrefs.getState().confirmBeforeCodeIntel === v) return;
    try { localStorage.setItem(LS_CONFIRM_CODE_NAV, v ? "1" : "0"); } catch {}
    set({ confirmBeforeCodeIntel: v });
  },
  setCodeIntelligence: (v) => {
    if (usePrefs.getState().codeIntelligence === v) return;  // bear trap 8
    try { localStorage.setItem(LS_CODE_NAV, v ? "1" : "0"); } catch {}
    set({ codeIntelligence: v });
  },
  setCodeIntelCommand: (language, command) => {
    const value = command?.trim() || null;
    const cur = usePrefs.getState().codeIntelCommands;
    if ((cur[language] ?? null) === value) return;  // bear trap 8
    const next = { ...cur };
    if (value) next[language] = value;
    else delete next[language];
    try { localStorage.setItem(LS_CODE_COMMANDS, JSON.stringify(next)); } catch {}
    setChosenCommands(next);
    set({ codeIntelCommands: next });
  },
  setAgentFooterShown: (agentId, part, shown) => {
    const cur = usePrefs.getState().agentFooterHidden;
    if (!cur[agentId]?.[part] === shown) return;  // bear trap 8
    const entry = { ...cur[agentId] };
    if (shown) delete entry[part]; else entry[part] = true;
    const next = { ...cur };
    if (Object.keys(entry).length) next[agentId] = entry; else delete next[agentId];
    try { localStorage.setItem(LS_FOOTER_HIDDEN, JSON.stringify(next)); } catch {}
    set({ agentFooterHidden: next });
  },
  setCodeIntelServer: (language, server) => {
    const cur = usePrefs.getState().codeIntelServers;
    if ((cur[language] ?? null) === server) return;  // bear trap 8
    const next = { ...cur };
    if (server) next[language] = server;
    else delete next[language];
    try { localStorage.setItem(LS_CODE_SERVERS, JSON.stringify(next)); } catch {}
    // Mirrored into a DOM-free module the resolver paths can read without
    // importing this store: see lib/lsp/serverChoice.ts.
    setChosenServers(next);
    set({ codeIntelServers: next });
  },
  setCodeIntelDiagnostics: (v) => {
    if (usePrefs.getState().codeIntelDiagnostics === v) return;  // bear trap 8
    try { localStorage.setItem(LS_CODE_DIAGS, v ? "1" : "0"); } catch {}
    // Mirrored into a DOM-free module the diagnostics paths can read without
    // importing this store: see lib/lsp/diagnosticsPref.ts.
    setDiagnosticsEnabled(v);
    set({ codeIntelDiagnostics: v });
  },
  toggleInlineBlame: () => {
    usePrefs.getState().setInlineBlame(!usePrefs.getState().inlineBlame);
  },
  setShowAllInstalledFonts: (v) => {
    try { localStorage.setItem(LS_SHOW_ALL_FONTS, v ? "1" : "0"); } catch {}
    set({ showAllInstalledFonts: v });
  },
  resetAppearance: () => {
    // Route through the individual setters so each one's side
    // effects fire (localStorage write, applyEditorFont, clamps).
    const d = APPEARANCE_DEFAULTS;
    const s = usePrefs.getState();
    s.setEditorFontId(d.editorFontId);
    s.setTerminalFontId(d.terminalFontId);
    s.setTerminalFontSize(d.terminalFontSize);
    s.setTerminalLetterSpacing(d.terminalLetterSpacing);
    s.setTerminalScrollback(d.terminalScrollback);
    s.setTerminalOptionAsMeta(d.terminalOptionAsMeta);
    // Forget the renderer choice: with nothing stored the next launch takes
    // the default, so a later change of default reaches this profile too.
    try {
      localStorage.removeItem(LS_TERMINAL_RENDERER);
      localStorage.removeItem(LS_TERMINAL_GPU);
    } catch {}
    usePrefs.setState({ terminalRenderer: "webgl", terminalGpuEnabled: true });
    s.setShareShellHistory(d.shareShellHistory);
    s.setEditorFontSize(d.editorFontSize);
    s.setUiScale(d.uiScale);
    s.setCodeLigatures(d.codeLigatures);
    s.setInlineBlame(d.inlineBlame);
    s.setEditorWordWrap(d.editorWordWrap);
    s.setCodeIntelligence(d.codeIntelligence);
    s.setCodeIntelDiagnostics(d.codeIntelDiagnostics);
    s.setShowAllInstalledFonts(d.showAllInstalledFonts);
  },
  setThemeMode: (m) => {
    previewing = false;
    // Picking a custom theme refreshes the first-paint cache so applyTheme
    // (and the next launch's module-load paint) has the payload at hand.
    if (isCustomId(m)) {
      const theme = usePrefs.getState().customThemes.find(t => t.id === m);
      if (theme) writeThemeCache(theme);
    }
    try { localStorage.setItem(LS_THEME, m); } catch {}
    applyTheme(m);
    set({ themeMode: m });
  },
  previewThemeMode: (m) => {
    previewing = true;
    if (usePrefs.getState().themeMode === m) return;
    applyTheme(m);
    set({ themeMode: m });
  },
  loadCustomThemes: async () => {
    let files;
    try { files = await themesList(); } catch { return; }
    const themes = files.map(sanitizeTheme);
    const prev = usePrefs.getState().customThemes;
    // Only publish a new array when the content changed — subscribers
    // (picker, terminal panes) shouldn't re-render on a no-op refetch.
    if (JSON.stringify(prev) !== JSON.stringify(themes)) set({ customThemes: themes });
    const mode = usePrefs.getState().themeMode;
    // a preview is not the user's theme: whatever is highlighted (an import,
    // which is never in this list, or a file the cache does not hold) is
    // settled by the commit or rollback
    if (previewing || !isCustomId(mode)) return;
    const active = themes.find(t => t.id === mode);
    if (!active) {
      // The active theme's file was deleted — fall back to the default
      // theme and persist so the pref doesn't dangle on a dead id.
      clearThemeCache();
      usePrefs.getState().setThemeMode("claude-contrast");
      return;
    }
    const cached = readThemeCache();
    if (!cached || JSON.stringify(cached) !== JSON.stringify(active)) {
      // The active theme's file was edited — re-apply live.
      writeThemeCache(active);
      applyTheme(mode);
      set(s => ({ customThemeRev: s.customThemeRev + 1 }));
    }
  },
  loadImportedThemes: async () => {
    let files;
    try { files = await themesImports(); } catch { return; }
    // compared before sanitizing: deriving the chrome for a few hundred
    // themes on every list open is the expensive part, and it is usually
    // the same list
    const raw = JSON.stringify(files);
    if (raw === lastImports?.raw && usePrefs.getState().importedThemes === lastImports.themes) return;
    const themes = files.map(f => sanitizeImport(f, TERMINAL_THEMES));
    lastImports = { raw, themes };
    set({ importedThemes: themes });
  },
  pickImportedTheme: async (id) => {
    const theme = usePrefs.getState().importedThemes.find(t => t.id === id);
    if (!theme) throw new Error(`unknown imported theme ${id}`);
    // saved as already resolved, so the copy paints exactly like the preview
    const stem = await themesSaveImport({ ...theme, id: id.slice("custom:".length) });
    await usePrefs.getState().loadCustomThemes();
    usePrefs.getState().setThemeMode(`custom:${stem}`);
  },
  setDesktopNotifications: (v) => {
    try { localStorage.setItem(LS_DESKTOPNOTIF, v ? "1" : "0"); } catch {}
    set({ desktopNotifications: v });
  },
  setAttentionPanel: (v) => {
    if (v === usePrefs.getState().attentionPanel) return;
    try { localStorage.setItem(LS_ATTENTION_PANEL, v ? "1" : "0"); } catch {}
    set({ attentionPanel: v });
  },
  setNoticeMuted: (key, muted) => {
    const cur = usePrefs.getState().mutedNotices;
    if (cur.includes(key) === muted) return;
    const next = muted ? [...cur, key] : cur.filter((k: string) => k !== key);
    try { localStorage.setItem(LS_MUTED_NOTICES, JSON.stringify(next)); } catch {}
    set({ mutedNotices: next });
  },
  setCompletionSound: (v) => {
    try { localStorage.setItem(LS_COMPLETION_SOUND, v ? "1" : "0"); } catch {}
    set({ completionSound: v });
  },
  setCompletionSoundId: (id) => {
    const next = isCompletionSoundId(id) ? id : DEFAULT_COMPLETION_SOUND_ID;
    try { localStorage.setItem(LS_COMPLETION_SOUND_ID, next); } catch {}
    set({ completionSoundId: next });
  },
  setSettledHighlight: (v) => {
    try { localStorage.setItem(LS_SETTLED_HIGHLIGHT, v ? "1" : "0"); } catch {}
    set({ settledHighlight: v });
  },
  setConfirmBeforeCloseAgentTab: (v) => {
    try { localStorage.setItem(LS_CONFIRM_CLOSE_AGENT_TAB, v ? "1" : "0"); } catch {}
    set({ confirmBeforeCloseAgentTab: v });
  },
  setOfferTouchIdForSudo: (v) => {
    if (usePrefs.getState().offerTouchIdForSudo === v) return;
    try { localStorage.setItem(LS_OFFER_TOUCH_ID_SUDO, v ? "1" : "0"); } catch {}
    set({ offerTouchIdForSudo: v });
    sudoTouchIdSetOffer(v).catch(() => {});
  },
  setConfirmBeforeArchiveTask: (v) => {
    try { localStorage.setItem(LS_CONFIRM_ARCHIVE_TASK, v ? "1" : "0"); } catch {}
    set({ confirmBeforeArchiveTask: v });
  },
  setConfirmBeforeAccountRestart: (v) => {
    try { localStorage.setItem(LS_CONFIRM_ACCOUNT_RESTART, v ? "1" : "0"); } catch {}
    set({ confirmBeforeAccountRestart: v });
  },
  setArchiveDeleteBranch: (v) => {
    try { localStorage.setItem(LS_ARCHIVE_DELETE_BRANCH, v ? "1" : "0"); } catch {}
    set({ archiveDeleteBranch: v });
  },
  setFreeIdleBuildDirs: (v) => {
    try { localStorage.setItem(LS_FREE_IDLE_BUILD_DIRS, v ? "1" : "0"); } catch {}
    set({ freeIdleBuildDirs: v });
  },
  setFreeIdleBuildDirsDays: (days) => {
    const clamped = Math.max(1, Math.min(365, Math.round(days)));
    try { localStorage.setItem(LS_FREE_IDLE_BUILD_DIRS_DAYS, String(clamped)); } catch {}
    set({ freeIdleBuildDirsDays: clamped });
  },
  setWorkingIndicator: (v) => {
    try { localStorage.setItem(LS_WORKING_INDICATOR, v ? "1" : "0"); } catch {}
    set({ workingIndicator: v });
  },
  setPartialDoneIndicator: (v) => {
    try { localStorage.setItem(LS_PARTIAL_DONE_INDICATOR, v ? "1" : "0"); } catch {}
    set({ partialDoneIndicator: v });
  },
  setAttentionIndicator: (v) => {
    try { localStorage.setItem(LS_ATTENTION_INDICATOR, v ? "1" : "0"); } catch {}
    set({ attentionIndicator: v });
  },
  setLoadRemoteImages: (v) => {
    try { localStorage.setItem(LS_LOAD_REMOTE_IMAGES, v ? "1" : "0"); } catch {}
    set({ loadRemoteImages: v });
  },
  setSidebarHoverReveal: (v) => {
    try { localStorage.setItem(LS_SIDEBAR_HOVER_REVEAL, v ? "1" : "0"); } catch {}
    set({ sidebarHoverReveal: v });
  },
  setProfileSidebarWash: (v) => set(s => {
    if (s.profileSidebarWash === v) return s;
    try { localStorage.setItem(LS_PROFILE_SIDEBAR_WASH, v ? "1" : "0"); } catch {}
    return { profileSidebarWash: v };
  }),
  setFindInFilesRegex: (v) => {
    try { localStorage.setItem(LS_FIND_IN_FILES_REGEX, v ? "1" : "0"); } catch {}
    set({ findInFilesRegex: v });
  },
  setFindInFilesMatchCase: (v) => {
    try { localStorage.setItem(LS_FIND_IN_FILES_MATCH_CASE, v ? "1" : "0"); } catch {}
    set({ findInFilesMatchCase: v });
  },
  setGlobalDefaultSandboxKind: (v) => {
    try { localStorage.setItem(LS_DEFAULT_SANDBOX_KIND, v); } catch {}
    set({ globalDefaultSandboxKind: v });
  },
  setSandboxBypassPermissions: (v) => {
    try { localStorage.setItem(LS_SANDBOX_BYPASS, v ? "1" : "0"); } catch {}
    set({ sandboxBypassPermissions: v });
  },
  setDefaultYolo: (v) => {
    try { localStorage.setItem(LS_DEFAULT_YOLO, v ? "1" : "0"); } catch {}
    set({ defaultYolo: v });
  },
  setAllowScope: (s) => {
    try { localStorage.setItem(LS_ALLOW_SCOPE, s ?? ""); } catch {}
    set({ allowScope: s });
  },
  setSecretsAllowScope: (s) => {
    try { localStorage.setItem(LS_SECRETS_ALLOW_SCOPE, s ?? ""); } catch {}
    set({ secretsAllowScope: s });
  },
  setTaskExpandMode: (m) => {
    try { localStorage.setItem(LS_TASK_EXPAND_MODE, m); } catch {}
    set({ taskExpandMode: m });
  },
  setHideInactiveProjects: (v) => {
    try { localStorage.setItem(LS_HIDE_INACTIVE_PROJECTS, v ? "1" : "0"); } catch {}
    set({ hideInactiveProjects: v });
  },
  setBoardArchiveLimitMode: (m) => {
    try { localStorage.setItem(LS_BOARD_ARCHIVE_LIMIT_MODE, m); } catch {}
    set({ boardArchiveLimitMode: m });
  },
  setBoardArchiveLimit: (n) => {
    // Taken as-is on purpose: the custom value has no bounds. A non-finite
    // (never producible by the number input, guarded anyway) falls back to
    // the factory default instead of landing in LS.
    const v = Number.isFinite(n) ? n : BOARD_ARCHIVE_LIMIT_DEFAULT;
    try { localStorage.setItem(LS_BOARD_ARCHIVE_LIMIT, String(v)); } catch {}
    set({ boardArchiveLimit: v });
  },
  setBoardPinnedColumns: (cols) => {
    // Normalised through the same parser the initial read uses, so the stored
    // value and the in-memory one can never disagree about order or dupes.
    const v = parseBoardPinnedColumns(JSON.stringify(cols));
    try { localStorage.setItem(LS_BOARD_PINNED_COLUMNS, JSON.stringify(v)); } catch {}
    set({ boardPinnedColumns: v });
  },
  // The status-section setters bail on an unchanged value (returning `s` is
  // a no-op notify): a fold click re-renders the section, and a repeated one
  // should not.
  setShowRemote: (v) => set(s => {
    if (s.showRemote === v) return s;
    try { localStorage.setItem(LS_SHOW_REMOTE, v ? "1" : "0"); } catch {}
    return { showRemote: v };
  }),
  setShowSendToMain: (v) => set(s => {
    if (s.showSendToMain === v) return s;
    try { localStorage.setItem(LS_SHOW_SEND_TO_MAIN, v ? "1" : "0"); } catch {}
    return { showSendToMain: v };
  }),
  setUppercaseNames: (v) => set(s => {
    if (s.uppercaseNames === v) return s;
    try { localStorage.setItem(LS_UPPERCASE_NAMES, v ? "1" : "0"); } catch {}
    return { uppercaseNames: v };
  }),
  setShowStatusSection: (v) => set(s => {
    if (s.showStatusSection === v) return s;
    try { localStorage.setItem(LS_SHOW_STATUS_SECTION, v ? "1" : "0"); } catch {}
    return { showStatusSection: v };
  }),
  setStatusSectionCollapsed: (v) => set(s => {
    if (s.statusSectionCollapsed === v) return s;
    try { localStorage.setItem(LS_STATUS_SECTION_COLLAPSED, v ? "1" : "0"); } catch {}
    return { statusSectionCollapsed: v };
  }),
  setShowBoard: (v) => set(s => {
    if (s.showBoard === v) return s;
    try { localStorage.setItem(LS_SHOW_BOARD, v ? "1" : "0"); } catch {}
    return { showBoard: v };
  }),
  setShowTodos: (v) => set(s => {
    if (s.showTodos === v) return s;
    try { localStorage.setItem(LS_SHOW_TODOS, v ? "1" : "0"); } catch {}
    return { showTodos: v };
  }),
  setPlanBadge: (v) => set(s => {
    if (s.planBadge === v) return s;
    try { localStorage.setItem(LS_PLAN_BADGE, v); } catch {}
    return { planBadge: v };
  }),
  setPlanCollapseDone: (v) => set(s => {
    if (s.planCollapseDone === v) return s;
    try { localStorage.setItem(LS_PLAN_COLLAPSE_DONE, v ? "1" : "0"); } catch {}
    return { planCollapseDone: v };
  }),
  setScheduledNav: (m) => set(s => {
    if (s.scheduledNav === m) return s;
    try { localStorage.setItem(LS_SCHEDULED_NAV, m); } catch {}
    return { scheduledNav: m };
  }),
  setNewTaskButton: (m) => set(s => {
    if (s.newTaskButton === m) return s;
    try { localStorage.setItem(LS_NEW_TASK_BUTTON, m); } catch {}
    return { newTaskButton: m };
  }),
  setRemoteDisplay: (patch) => set(s => {
    const next = { ...s.remoteDisplay, ...patch };
    if ((Object.keys(next) as (keyof RemoteDisplay)[]).every(k => next[k] === s.remoteDisplay[k])) return s;
    try { localStorage.setItem(LS_REMOTE_DISPLAY, JSON.stringify(next)); } catch {}
    return { remoteDisplay: next };
  }),
  // null drops the override, back to the entry's default.
  setLauncherVisibility: (id, v) => set(s => {
    if ((s.launcherVisibility[id] ?? null) === v) return s;
    const next = { ...s.launcherVisibility };
    if (v === null) delete next[id]; else next[id] = v;
    try { localStorage.setItem(LS_LAUNCHER_VISIBILITY, JSON.stringify(next)); } catch {}
    return { launcherVisibility: next };
  }),
  setTaskLocationIcon: (m) => set(s => {
    if (s.taskLocationIcon === m) return s;
    try { localStorage.setItem(LS_TASK_LOCATION_ICON, m); } catch {}
    return { taskLocationIcon: m };
  }),
  setTaskBranchName: (m) => set(s => {
    if (s.taskBranchName === m) return s;
    try { localStorage.setItem(LS_TASK_BRANCH_NAME, m); } catch {}
    return { taskBranchName: m };
  }),
  setTaskPrBadge: (m) => set(s => {
    if (s.taskPrBadge === m) return s;
    try { localStorage.setItem(LS_TASK_PR_BADGE, m); } catch {}
    return { taskPrBadge: m };
  }),
  setStatusBucketCollapsed: (bucket, collapsed) => set(s => {
    // Effective state, not the stored override: an absent override already
    // means the default, so writing the default would change nothing.
    if (isStatusBucketCollapsed(bucket, s.statusBucketCollapsed) === collapsed) return s;
    const next = { ...s.statusBucketCollapsed, [bucket]: collapsed };
    try { localStorage.setItem(LS_STATUS_BUCKET_COLLAPSED, JSON.stringify(next)); } catch {}
    return { statusBucketCollapsed: next };
  }),
  setStatusTaskExpanded: (taskId, expanded, liveIds) => set(s => {
    const next = nextIdFlags(s.statusTaskExpanded, taskId, expanded, liveIds);
    if (next === s.statusTaskExpanded) return s;
    try { localStorage.setItem(LS_STATUS_TASK_EXPANDED, JSON.stringify(next)); } catch {}
    return { statusTaskExpanded: next };
  }),
  setStatusGroupCollapsed: (groupId, collapsed, liveGroupIds) => set(s => {
    const next = nextIdFlags(s.statusGroupCollapsed, groupId, collapsed, liveGroupIds);
    if (next === s.statusGroupCollapsed) return s;
    try { localStorage.setItem(LS_STATUS_GROUP_COLLAPSED, JSON.stringify(next)); } catch {}
    return { statusGroupCollapsed: next };
  }),
  setUseBranchAsTaskName: (v) => {
    try { localStorage.setItem(LS_BRANCH_AS_TASK_NAME, v ? "1" : "0"); } catch {}
    set({ useBranchAsTaskName: v });
  },
  setAutoNameFollow: (v) => {
    try { localStorage.setItem(LS_AUTO_NAME_FOLLOW, v); } catch {}
    set({ autoNameFollow: v });
  },
  setAutoNameIcon: (v) => {
    try { localStorage.setItem(LS_AUTO_NAME_ICON, v ? "1" : "0"); } catch {}
    set({ autoNameIcon: v });
  },
  setPrPollMinutes: (v) => {
    try { localStorage.setItem(LS_PR_POLL_MINUTES, String(v)); } catch {}
    set({ prPollMinutes: v });
  },
  setPrSettledMinutes: (v) => {
    try { localStorage.setItem(LS_PR_SETTLED_MINUTES, String(v)); } catch {}
    set({ prSettledMinutes: v });
  },
  setPrCommentsMinutes: (v) => {
    try { localStorage.setItem(LS_PR_COMMENTS_MINUTES, String(v)); } catch {}
    set({ prCommentsMinutes: v });
  },
  setDoubleShiftMode: (v) => {
    try { localStorage.setItem(LS_DOUBLE_SHIFT_MODE, v); } catch {}
    set({ doubleShiftMode: v });
  },
  setCtrlTabMode: (v) => {
    try { localStorage.setItem(LS_CTRL_TAB_MODE, v); } catch {}
    set({ ctrlTabMode: v });
  },
  setRecentTabsGesture: (g) => {
    const { recentTabsGesture: cur, recentTabsGestureRefused: refused } = usePrefs.getState();
    // Not a no-op while a refused gesture is stored: setting the default it
    // already runs is the reset, which writes over the unusable value.
    if (!refused && cur.hold === g.hold && cur.code === g.code && cur.key === g.key) return;
    // `key` only when there is one: an absent field is what the parser reads
    // as "use the US label".
    const next: HoldGesture = g.key ? { hold: g.hold, code: g.code, key: g.key } : { hold: g.hold, code: g.code };
    try { localStorage.setItem(LS_RECENT_TABS_GESTURE, JSON.stringify(next)); } catch {}
    set({ recentTabsGesture: next, recentTabsGestureRefused: null });
  },
  setMarkdownDefaultView: (v) => {
    try { localStorage.setItem(LS_MD_VIEW, v); } catch {}
    set({ markdownDefaultView: v });
  },
  setMarkdownReader: (patch) => {
    const cur = usePrefs.getState().markdownReader;
    const next = parseReaderSettings({ ...cur, ...patch });
    if (sameReader(cur, next)) return;  // bear trap 8
    try { localStorage.setItem(LS_MD_READER, JSON.stringify(next)); } catch {}
    set({ markdownReader: next });
  },
  setMarkdownOutline: (v) => {
    if (usePrefs.getState().markdownOutline === v) return;
    try { localStorage.setItem(LS_MD_OUTLINE, v ? "1" : "0"); } catch {}
    set({ markdownOutline: v });
  },
  setMarkdownOutlineSplit: (v) => {
    if (usePrefs.getState().markdownOutlineSplit === v) return;
    try { localStorage.setItem(LS_MD_OUTLINE_SPLIT, v ? "1" : "0"); } catch {}
    set({ markdownOutlineSplit: v });
  },
  setMarkdownSavePreviewEdits: (v) => {
    if (usePrefs.getState().markdownSavePreviewEdits === v) return;
    try { localStorage.setItem(LS_MD_SAVE_EDITS, v ? "1" : "0"); } catch {}
    set({ markdownSavePreviewEdits: v });
  },
  setSvgDefaultView: (v) => {
    try { localStorage.setItem(LS_SVG_VIEW, v); } catch {}
    set({ svgDefaultView: v });
  },
  setHtmlDefaultView: (v) => {
    try { localStorage.setItem(LS_HTML_VIEW, v); } catch {}
    set({ htmlDefaultView: v });
  },
  setBranchPrefix: (v) => {
    // Store as-typed (normalization happens at the use site in
    // NewTaskDialog) so a trailing "/" isn't stripped mid-keystroke.
    try { localStorage.setItem(LS_BRANCH_PREFIX, v); } catch {}
    set({ branchPrefix: v });
  },
  setOpenWithApp: (p) => {
    try { localStorage.setItem(LS_OPEN_WITH, encodeOpenWithPick(p)); } catch {}
    set({ openWithApp: p });
  },
  setQueueMinIntervalMs: (ms) => {
    const clamped = Math.max(0, Math.min(120000, Math.round(ms)));
    try { localStorage.setItem(LS_QUEUE_MIN_INTERVAL, String(clamped)); } catch {}
    set({ queueMinIntervalMs: clamped });
  },
  setQueueStallMs: (ms) => {
    const r = Math.round(ms);
    const clamped = r <= 0 ? 0 : Math.max(30000, Math.min(3600000, r));
    try { localStorage.setItem(LS_QUEUE_STALL_MS, String(clamped)); } catch {}
    set({ queueStallMs: clamped });
  },
  setSplitPaneDim: (v) => {
    try { localStorage.setItem(LS_PANE_DIM, v ? "1" : "0"); } catch {}
    set({ splitPaneDim: v });
  },
  setSplitPaneDimAmount: (v) => {
    const clamped = Math.max(0, Math.min(100, Math.round(v)));
    try { localStorage.setItem(LS_PANE_DIM_AMT, String(clamped)); } catch {}
    set({ splitPaneDimAmount: clamped });
  },
  setShortcut: (id, binding) => {
    const next = { ...usePrefs.getState().shortcuts, [id]: binding };
    persistShortcuts(next);
    set({ shortcuts: next });
  },
  resetShortcut: (id) => {
    const next = { ...usePrefs.getState().shortcuts, [id]: DEFAULT_BINDINGS[id] };
    persistShortcuts(next);
    set({ shortcuts: next });
  },
  resetAllShortcuts: () => {
    const next: BindingMap = { ...DEFAULT_BINDINGS };
    persistShortcuts(next);
    set({ shortcuts: next });
  },
  cycleThemeMode: () => {
    // Cycle only the original three for the keyboard shortcut - explicit
    // espresso/solarized picks live in the dropdown. Cycling through 5
    // states blindly with a single button feels random.
    const order: ThemeMode[] = ["auto", "light", "dark"];
    const cur = usePrefs.getState().themeMode;
    const next = order[(order.indexOf(cur) + 1) % order.length];
    try { localStorage.setItem(LS_THEME, next); } catch {}
    applyTheme(next);
    set({ themeMode: next });
  },
}));

/** Re-read every stored field and publish only the ones whose value moved,
 *  in ONE `set`. For config sync, which writes localStorage behind the
 *  store's back (another machine's prefs, or another window's apply): a pull
 *  that changed nothing must re-render nothing (docs/performance.md, bear
 *  trap 8), which routing through the per-key setters would not give, since
 *  most of them write unconditionally. Runs the side effects the setters own
 *  for exactly the fields that changed. Returns their names. */
export function reloadPrefsFromStorage(): string[] {
  const fresh = readStoredPrefs();
  const cur = usePrefs.getState();
  const patch: Record<string, unknown> = {};
  for (const k of Object.keys(fresh) as (keyof typeof fresh)[]) {
    if (!samePref(cur[k], fresh[k])) patch[k] = fresh[k];
  }
  const changed = Object.keys(patch);
  if (!changed.length) return changed;
  if ("themeMode" in patch) {
    if (isCustomId(fresh.themeMode)) {
      const theme = cur.customThemes.find(t => t.id === fresh.themeMode);
      if (theme) writeThemeCache(theme);
    }
    applyTheme(fresh.themeMode);
  }
  if ("editorFontId" in patch) applyEditorFont(fresh.editorFontId);
  if ("uiScale" in patch) applyUiScale(fresh.uiScale);
  if ("language" in patch) applyLanguage(fresh.language);
  if ("codeIntelDiagnostics" in patch) setDiagnosticsEnabled(fresh.codeIntelDiagnostics);
  if ("codeIntelServers" in patch) setChosenServers(fresh.codeIntelServers);
  if ("codeIntelCommands" in patch) setChosenCommands(fresh.codeIntelCommands);
  usePrefs.setState(patch as Partial<PrefsState>);
  return changed;
}

/** Value equality for a parsed pref: objects and arrays (shortcuts, the
 *  footer map, pinned columns) are rebuilt on every read, so identity would
 *  call every one of them changed. */
function samePref(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Legacy resolver kept for callers that only care about light-vs-dark
 *  (toolbar icon swap, editor auto, COLORFGBG, system colorScheme hint).
 *  Espresso + Solarized both collapse to "dark"; a custom theme collapses
 *  to its declared colorScheme. This single mapping is why editor-auto
 *  and COLORFGBG need zero custom-theme awareness of their own. */
export function resolveTheme(mode: ThemeMode): "light" | "dark" {
  const full = resolveThemeFull(mode);
  if (isCustomId(full)) return customThemeById(full)?.colorScheme ?? "dark";
  return full === "light" ? "light" : "dark";
}

/** Resolve to the concrete palette name (light / dark / espresso /
 *  solarized). `auto` only ever maps to light or dark - the OS doesn't
 *  speak espresso/solarized; those require an explicit user pick.
 *  Custom ids pass through as-is. */
export function resolveThemeFull(
  mode: ThemeMode,
  system: "light" | "dark" = readSystemScheme(),
): ResolvedTheme | `custom:${string}` {
  if (mode === "auto") return system;
  return mode;
}

/** The OS appearance, read live. Guarded because `matchMedia` is absent in
 *  some non-browser environments; dark is the app's default family. */
export function readSystemScheme(): "light" | "dark" {
  if (typeof window === "undefined" || !window.matchMedia) return "dark";
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** React binding for `resolveThemeFull` — the one a component should use.
 *  Subscribes to `systemScheme` as well as `themeMode`, so an OS flip under
 *  "auto" re-renders the caller; and it returns the RESOLVED palette id, so a
 *  flip while an explicit theme is picked changes nothing and re-runs nothing.
 *  That distinction is load-bearing for the terminal panes: keying their swap
 *  effect on the raw `systemScheme` would re-assign `options.theme` — and
 *  repaint every mounted xterm — for a palette that did not change. */
export function useResolvedThemeFull(): ResolvedTheme | `custom:${string}` {
  const mode = usePrefs(s => s.themeMode);
  const system = usePrefs(s => s.systemScheme);
  return resolveThemeFull(mode, system);
}

/** Swap the html element's palette. Built-ins toggle their CSS class;
 *  custom themes push their colors as inline vars (inline beats a
 *  class-defined var in the cascade, so a partial theme falls back
 *  per-key to whatever class is underneath). We always toggle every class
 *  AND reconcile the inline vars so nothing from the previous theme bleeds
 *  through after a switch in either direction.
 *
 *  A custom theme keeps the `light` class when it declares
 *  `colorScheme: "light"`: the @theme defaults are the DARK palette, so
 *  without this a light theme that omits `fg` would paint near-white text
 *  on its own near-white `bg`. Its own keys still win (inline > class), and
 *  dark customs need no class since @theme is already their fallback. */
export function applyTheme(mode: ThemeMode) {
  const resolved = resolveThemeFull(mode);
  const custom = isCustomId(resolved) ? customThemeById(resolved) : null;
  const html = document.documentElement;
  html.classList.toggle("light",     custom ? custom.colorScheme === "light" : resolved === "light");
  html.classList.toggle("dark",      resolved === "dark");
  html.classList.toggle("claude",    resolved === "claude");
  html.classList.toggle("claude-contrast", resolved === "claude-contrast");
  html.classList.toggle("solarized", resolved === "solarized");
  html.classList.toggle("cobalt",    resolved === "cobalt");
  html.classList.toggle("matrix",    resolved === "matrix");
  html.classList.toggle("rosepine",  resolved === "rosepine");
  html.classList.toggle("monokai",   resolved === "monokai");
  html.classList.toggle("gruvbox",   resolved === "gruvbox");
  html.classList.toggle("tokyo-night", resolved === "tokyo-night");
  if (custom) {
    applyCustomVars(html, custom.ui);
    // Color-scheme tells the browser to use light/dark form controls +
    // scrollbars; the theme file declares which family it belongs to.
    html.style.colorScheme = custom.colorScheme;
  } else {
    // Built-in (or a custom id whose payload is gone — every class is
    // off, so this degrades to the @theme Dark+ defaults).
    clearCustomVars(html);
    html.style.colorScheme = resolved === "light" ? "light" : "dark";
  }
}

// Apply at module load so the first paint matches the user's preference.
applyTheme(stored.themeMode);

// Live-track system-theme changes. The store write is unconditional (see
// `systemScheme`); only the CSS-class swap is gated on being in auto mode.
if (typeof window !== "undefined" && window.matchMedia) {
  window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    const scheme = readSystemScheme();
    if (usePrefs.getState().systemScheme !== scheme) usePrefs.setState({ systemScheme: scheme });
    if (usePrefs.getState().themeMode === "auto") applyTheme("auto");
  });
}

/** Editor font drives the --font-mono CSS var so any `font-mono` class +
 *  CodeMirror picks it up via `var(--font-mono)`. */
export function applyEditorFont(id: string) {
  document.documentElement.style.setProperty("--font-mono", stackFor(id));
}

/** Whole-app zoom via the webview's NATIVE page zoom (WKWebView
 *  pageZoom), the same mechanism as a browser's Cmd +/-. This reflows
 *  the layout to fit the window, unlike the CSS `zoom` property which
 *  (in this WebKit) scales the root past the viewport and clips the
 *  right/bottom. It also scales every surface uniformly, so a root
 *  font-size tweak (defeated by the app's hardcoded px) isn't needed.
 *  Async + best-effort: the invoke is a no-op until the webview is up. */
export function applyUiScale(pct: number) {
  const factor = clampUiScale(pct) / 100;
  // getCurrentWebview() throws synchronously when the Tauri internals aren't
  // present (outside the app / in tests); the .catch only covers the async
  // setZoom. Guard so module load never crashes off-Tauri.
  try {
    getCurrentWebview().setZoom(factor).catch(() => {});
  } catch {
    // no webview to scale — no-op
  }
}

export const currentEditorStack   = () => stackFor(usePrefs.getState().editorFontId);

/** Terminal font stack with a bundled fallback injected before the
 *  generic `monospace`. JetBrains Mono (static 400/700 masters) ships
 *  with the app and covers glyphs many monospace fonts lack — notably
 *  the Romanian comma-below ș/ț (U+0219/U+021B). Without it, a glyph
 *  missing from the chosen font falls back to the OS `monospace`. */
export const currentTerminalStack = () => {
  const stack = stackFor(usePrefs.getState().terminalFontId);
  return stack.replace(/\bmonospace\s*$/, '"JetBrains Mono", monospace');
};

// Apply editor font at module load so the first paint uses the right font.
applyEditorFont(stored.editorFontId);

// Apply saved zoom at module load so the first paint is already scaled.
applyUiScale(stored.uiScale);

// Warm the system font enumeration at startup so the Settings font pickers
// have the full list by the time one first mounts. Without this the first
// dropdown open raced the scan and only showed the curated subset (the
// native select popup won't take options added while it's open).
availableMonoFontsAsync().catch(() => {});
