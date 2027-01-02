//! Agent accounts (GH #278): where each agent keeps its login, and the store
//! an extra account gets so it shares everything but that.
//!
//! One set of rules for every place an agent runs as the user: the desktop
//! (its own agents, src-tauri/src/lib.rs) and a termic-server
//! (termic-server/src/accounts.rs). Nothing here knows which one it is in;
//! the caller says where the home, the main config dir and the store are.
//! docs/agent-accounts.md has the measurements behind the tables.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::atomic::write_atomic;
use crate::fs_link::{self, copy_dir_all};

static LOG: OnceLock<fn(&str)> = OnceLock::new();

/// Where this module's log lines go: the app's log, or the server's.
pub fn set_log(f: fn(&str)) {
    let _ = LOG.set(f);
}

fn dlog(m: &str) {
    if let Some(f) = LOG.get() {
        f(m);
    }
}

// ───────────────────────────── the tables ─────────────────────────────

/// How ONE agent's login can be pointed somewhere else (GH #278).
///
/// This is the account switcher's whole per-agent knowledge, and it is
/// deliberately a table of FACTS rather than a per-agent abstraction: when an
/// agent moves its credential, the fix is one row here, not a new impl.
///
/// Every variant exists because an agent measured that way; there is no
/// speculative shape. See docs/agent-accounts.md for the
/// measurements, and `login_store` below for which agent is which.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginStore {
    /// The variable IS the config dir. `CLAUDE_CONFIG_DIR=<store>`.
    ConfigDir { env: &'static str },
    /// The variable is a PARENT and the agent appends a fixed name to it.
    /// `GEMINI_CLI_HOME=<store>` puts the config in `<store>/.gemini`.
    /// Setting it to the config dir itself nests one level too deep.
    ParentDir { env: &'static str, child: &'static str },
    /// A generic XDG root the agent hangs its own directory off, and which
    /// OTHER tools in the same environment also read. Broader than the agent,
    /// which is a thing the UI has to admit rather than hide.
    XdgRoot { env: &'static str, child: &'static str },
    /// No dedicated variable at all: only a `HOME` override moves the login,
    /// so the store has to be a home-shaped directory.
    HomeOnly { child: &'static str },
    /// The variable moves the LOGIN, but that directory also holds the agent's
    /// own binary or bundled assets, so it can never be handed to Docker as a
    /// mount target: mounting an empty dir over it shadows the binary and the
    /// agent vanishes.
    ///
    /// grok is the whole reason this variant exists, and it is worth keeping
    /// separate from `ConfigDir` rather than adding a flag: the two facts
    /// ("the login follows this var" and "this dir is safe to relocate
    /// wholesale") look like one and are not, and conflating them is how the
    /// Docker mount would silently break.
    SelfHostingDir { env: &'static str },
}

/// Where this agent's LOGIN can be relocated to, or `None` when nobody has
/// measured it.
///
/// `None` is honest, not a gap to fill with a guess: an agent whose boundary
/// is unknown must not get an account switcher that silently shares one login
/// between "accounts". `every_builtin_agent_has_a_measured_login_store` fails
/// when a new built-in arrives without a row, so adding an agent forces the
/// measurement rather than deferring it.
pub fn login_store(base_id: &str) -> Option<LoginStore> {
    use LoginStore::*;
    match base_id {
        // Measured: relocating the var moves the whole config dir, dotfile
        // included, and claude's Keychain service is keyed by a hash OF THAT
        // PATH, which is what lets two accounts be live at once.
        "claude" => Some(ConfigDir { env: "CLAUDE_CONFIG_DIR" }),
        "codex" => Some(ConfigDir { env: "CODEX_HOME" }),
        // Measured on cursor-agent 2026.10.01-e373342, three ways, because a
        // signed-out machine cannot show a login MOVING and that is exactly
        // the case §1b warns reads as a pass.
        //
        // 1. `CURSOR_CONFIG_DIR=$(mktemp -d) cursor-agent status` wrote
        //    `cli-config.json` directly INTO that dir, not into a child, which
        //    is what makes this ConfigDir rather than ParentDir. (`HOME` and
        //    `XDG_CONFIG_HOME` both produce a child: `$HOME/.cursor`,
        //    `$XDG_CONFIG_HOME/cursor`.)
        // 2. The bundled resolver reads
        //    `process.env.CURSOR_CONFIG_DIR || process.env.XDG_CONFIG_HOME ||
        //    <home>/.cursor`, so the variable is first, not a fallback.
        // 3. The credential is a FILE in that dir (`auth.json`), not a keyring
        //    item: the install greps zero for `find-generic-password`,
        //    `SecKeychain` and `keytar`. That is the question §1b says the
        //    directory probe cannot answer on its own, and it is what makes a
        //    second account actually separate here rather than two settings
        //    files over one shared token.
        //
        // The binary lives elsewhere (`~/.local/share/cursor-agent`), so this
        // is not the SelfHostingDir trap: Docker mounting a volume over the
        // config dir cannot shadow the agent's own executable.
        "cursor" => Some(ConfigDir { env: "CURSOR_CONFIG_DIR" }),
        // NOT SUPPORTED, and this is a correction rather than an omission.
        //
        // copilot keeps its credential in the OS keyring under a FIXED service
        // name (`copilot-cli`; libsecret on Linux, Keychain on macOS), so
        // COPILOT_HOME moves the config dir and the plaintext fallback but NOT
        // the credential. Two "accounts" would share one login, silently,
        // which is the exact failure this table exists to prevent. Its own
        // docs point at `/user switch` for multiple logins.
        //
        // `COPILOT_GITHUB_TOKEN` would isolate, but taking that route means
        // termic HOLDING a token, and the one rule this feature is built on is
        // that termic never handles a secret (docs/agent-accounts.md).
        //
        // Also never measured: copilot was not installed when the rest of the
        // fleet was, and signing in needs a real GitHub account.
        "copilot" => None,
        // Measured on agy 1.6.3 (macOS) and 1.6.7 (Linux): agy is not gemini
        // and reads NONE of gemini's variables. With `GEMINI_CLI_HOME` at an
        // empty dir it wrote nothing there and stayed signed in, so until
        // 2.6.21 two agy "accounts" shared one login. What moves it is HOME,
        // and only together with its file storage (`login_companion_env`):
        // with HOME alone a Mac still finds the one Keychain item. The store
        // is therefore home-shaped, and `build_home_farm` makes it a usable
        // home for what agy runs.
        "agy" | "antigravity" => Some(HomeOnly { child: ".gemini" }),
        // Measured: the login follows GROK_HOME. But the BINARY (`~/.grok/bin`)
        // and bundled skills live in that same tree, so relocating the auth is
        // NOT the same as moving the dir, and Docker must keep declining it.
        "grok" => Some(SelfHostingDir { env: "GROK_HOME" }),
        // Measured: only XDG_DATA_HOME moved it. Generic, shared with other
        // tools in the same environment.
        "opencode" => Some(XdgRoot { env: "XDG_DATA_HOME", child: "opencode" }),
        // Measured on a live 3000.10.21: `XDG_DATA_HOME=<empty> devin auth
        // status` prints "Not logged in" and names
        // `<empty>/devin/credentials.toml` as where it looked. The credential
        // is a plain file in the data dir, so a relocated root carries it.
        "devin" => Some(XdgRoot { env: "XDG_DATA_HOME", child: "devin" }),
        // NOT SUPPORTED until the keychain question is answered.
        //
        // Measured that XDG_CONFIG_HOME moves muse's metadata INDEX, and the
        // agent then reports itself signed out. That is not the same as the
        // credential moving: the index says `storage: "keychain"`, so the
        // secret is in the OS store and may well be one item shared by both
        // "accounts". A probe that only watches for "signed out" cannot tell
        // those apart, which is precisely how a silent shared login gets
        // shipped. Resolve the keying, then enable this.
        "muse" => None,
        // Measured: no dedicated variable exists; a HOME override does isolate
        // it (`ready` became `credentials_not_configured`).
        "pi" => Some(HomeOnly { child: ".pi" }),
        // Measured on a live 18.6.0: pointing PI_CONFIG_DIR at an empty dir
        // and running `omp usage` printed "No credentials found", while the
        // unmodified environment listed two signed-in accounts. The credential
        // is a plain SQLite row in the agent dir's `agent.db`, not a keyring
        // item, so a relocated root genuinely carries it — the copilot trap
        // does not apply.
        //
        // PI_CODING_AGENT_DIR (the agent dir INSIDE the root, default
        // `~/.omp/agent`) also moves the login and OUTRANKS PI_CONFIG_DIR when
        // both are set (measured: real root + empty agent dir = signed out).
        // PI_CONFIG_DIR is the one to relocate anyway: it moves the whole
        // `~/.omp` tree, which is exactly what Docker mounts, so the var and
        // the mount stay the same path the way claude's are. A user who set
        // PI_CODING_AGENT_DIR themselves would defeat a clone's isolation;
        // that is their override winning, and it is spelled out here so the
        // failure mode is findable.
        "omp" => Some(ConfigDir { env: "PI_CONFIG_DIR" }),
        _ => None,
    }
}

/// Why an agent deliberately has NO login store, in words a user can read.
///
/// The second half of the table above, and it has to exist separately: `None`
/// from `login_store` would otherwise mean both "nobody has looked at this
/// yet" and "we looked, and it cannot be isolated", which need opposite
/// responses. An agent in neither table is the first case and fails a test.
///
/// The text is shown in Settings, so it says what is true of the AGENT rather
/// than what termic did not do.
pub fn login_unsupported_reason(base_id: &str) -> Option<&'static str> {
    match base_id {
        // Measured by research, not by this machine: the keyring service name
        // is fixed, so the directory variable moves everything EXCEPT the
        // credential.
        "copilot" => Some(
            "GitHub Copilot keeps its login in the OS keyring under one fixed name, so a second \
             set would share the same credential. Use its own `/user switch` instead.",
        ),
        // The index moves; whether the keychain item behind it does is
        // unresolved, and shipping the optimistic answer would silently share
        // one login between two "accounts".
        "muse" => Some(
            "Muse stores its credential in the OS keychain and termic has not confirmed that a \
             second set would get its own, so it does not offer one yet.",
        ),
        _ => None,
    }
}

/// What an ACCOUNT's store shares with the agent's primary config dir
/// (GH #278).
///
/// Relocating a config dir moves EVERYTHING, not just the credential. Measured
/// on a real `~/.claude`: transcripts (`projects/`), `history.jsonl`,
/// `settings.json` (permissions, hooks and termic's own status line),
/// `CLAUDE.md`, plugins. A second account therefore started as a blank agent:
/// no instructions, no permissions, no usage reporting, and `--resume` unable
/// to find the conversation the user was in the middle of. That is the exact
/// thing the switcher exists to protect.
///
/// So the store is a SYMLINK FARM. It owns the credential and nothing else;
/// every entry here points back at the primary dir, so there is ONE copy and
/// drift is impossible rather than merely unlikely. Claude's settings writer
/// follows symlinks and writes through, so an in-session `/config` change made
/// on either account lands in the same file.
///
/// Deliberately a LIST of what is shared rather than a list of what is not:
/// an entry nobody has thought about stays the account's own, which is the
/// safe direction. Getting it backwards would share a credential.
/// The directory termic installs its hook scripts into, mirrored from
/// `agent_hooks::SCRIPT_DIR`. Named here because a shared config that points
/// at scripts the account cannot see is worse than no sharing at all.
pub const SCRIPT_DIR_NAME: &str = "termic-hooks";

pub fn shared_config_entries(base_id: &str) -> &'static [&'static str] {
    match base_id {
        // NOT shared, and this is the whole point: `.credentials.json` (the
        // Linux credential) and `.claude.json` (account identity + per-project
        // trust). On macOS the credential is in the Keychain under a service
        // name hashed from THIS directory, which is what makes two live
        // accounts possible at all.
        "claude" => &[
            "settings.json", "CLAUDE.md", "projects", "history.jsonl",
            "plugins", "commands", "agents", "skills", "shell-snapshots",
            // termic's OWN hook scripts, and they are not optional: the
            // shared `settings.json` names them by ABSOLUTE path, so an
            // account whose directory lacks them gets an agent that fails
            // every hook on every turn:
            //
            //   /root/.claude/termic-hooks/working.sh: not found
            //
            // On the host that path resolves anyway (it points into the
            // primary dir); inside a container it is a container path, so the
            // directory has to be there. Sharing the settings without the
            // scripts they name is the half-move that produced this.
            SCRIPT_DIR_NAME,
        ],
        // Same shape for codex: `auth.json` is the credential and stays the
        // account's own; config, instructions and transcripts are shared.
        "codex" => &[
            "config.toml", "AGENTS.md", "sessions", "history.jsonl", "prompts",
            SCRIPT_DIR_NAME,
        ],
        // Own: `antigravity-cli/antigravity-oauth-token`. `config` holds the
        // MCP servers, hooks and permissions, which `agy mcp add` already
        // keeps once for every account.
        "agy" | "antigravity" => &[
            "antigravity-cli/conversations", "antigravity-cli/conversation_summaries.db", "antigravity-cli/brain",
            "antigravity-cli/implicit", "antigravity-cli/annotations", "antigravity-cli/history.jsonl",
            "antigravity-cli/settings.json", "config", "trustedFolders.json", "GEMINI.md", "AGENTS.md", "skills",
            SCRIPT_DIR_NAME,
        ],
        _ => &[],
    }
}

/// One thing an extra account shares with the agent's main login (a symlink
/// to it), or keeps a copy of its own. `shared_config_entries` is the union
/// of their entries (a test holds them equal); `mcp` has none: claude keeps
/// MCP servers in `.claude.json` and their sign-ins with the login, so it is
/// a copy kept in step (lib.rs `sync_claude_mcp`), not a link.
pub struct ShareItem {
    pub key: &'static str,
    pub entries: &'static [&'static str],
    /// Shared unless the user says otherwise. MCP is not: each account signs
    /// in to its own servers (2.5.28).
    pub default_on: bool,
    /// Always shared. Conversations, because switching a task between
    /// accounts resumes the same session; termic's hook scripts, because the
    /// settings name them.
    pub locked: bool,
}

pub fn share_items(base_id: &str) -> &'static [ShareItem] {
    const fn item(key: &'static str, entries: &'static [&'static str], default_on: bool, locked: bool) -> ShareItem {
        ShareItem { key, entries, default_on, locked }
    }
    const CLAUDE: &[ShareItem] = &[
        item("conversations", &["projects", "history.jsonl", "shell-snapshots"], true, true),
        item("termic", &[SCRIPT_DIR_NAME], true, true),
        item("settings", &["settings.json"], true, false),
        item("instructions", &["CLAUDE.md"], true, false),
        item("skills", &["skills", "commands", "agents"], true, false),
        item("plugins", &["plugins"], true, false),
        item("mcp", &[], false, false),
    ];
    const CODEX: &[ShareItem] = &[
        item("conversations", &["sessions", "history.jsonl"], true, true),
        item("termic", &[SCRIPT_DIR_NAME], true, true),
        // codex keeps its MCP servers in config.toml with everything else.
        item("config", &["config.toml"], true, false),
        item("instructions", &["AGENTS.md"], true, false),
        item("skills", &["prompts"], true, false),
    ];
    const AGY: &[ShareItem] = &[
        item(
            "conversations",
            &[
                "antigravity-cli/conversations", "antigravity-cli/conversation_summaries.db", "antigravity-cli/brain",
                "antigravity-cli/implicit", "antigravity-cli/annotations", "antigravity-cli/history.jsonl",
            ],
            true,
            true,
        ),
        item("termic", &[SCRIPT_DIR_NAME], true, true),
        item("settings", &["antigravity-cli/settings.json", "config", "trustedFolders.json"], true, false),
        item("instructions", &["GEMINI.md", "AGENTS.md"], true, false),
        item("skills", &["skills"], true, false),
    ];
    match base_id {
        "claude" => CLAUDE,
        "codex" => CODEX,
        "agy" | "antigravity" => AGY,
        _ => &[],
    }
}

/// Is `item` shared for an account, given its saved choices?
pub fn item_shared(it: &ShareItem, choices: Option<&HashMap<String, bool>>) -> bool {
    it.locked || choices.and_then(|c| c.get(it.key)).copied().unwrap_or(it.default_on)
}

/// Does this agent tell termic how much of its plan is spent (GH #277)?
///
/// The automatic account switch needs a number to act on, so it is offered
/// only where this is true. Everywhere else the switch is manual, which is the
/// half that works for all eight built-ins.
///
/// FOUR agents, and none is a guess: claude and agy push percentages through
/// the status line termic installs (agy's carries its per-bucket `quota`,
/// measured on 1.2.6), codex answers `agent_usage.rs` over JSON-RPC, and devin
/// answers it over the Connect `GetUserStatus` call its own TUI header reads.
/// copilot also reports a number (its quota cache) but is NOT here: it has no
/// login store, so an automatic switch would have nothing to switch to. An agent gets a `true` here
/// only once one of those paths actually produces numbers for it, because the
/// cost of being wrong is an "auto-switch" toggle that silently never fires.
/// See `docs/ideas/usage-footer.md` for why the transports differ.
///
/// A clone resolves through `base_agent_id` first, exactly like the login
/// table, so a second claude entry reports usage for the same reason the
/// original does.
pub fn reports_usage(base_id: &str) -> bool {
    // omp: `omp usage --json` (measured 18.6.0) prints structured per-provider
    // limits with window ids and usedFraction — a real cold transport, and it
    // has a login store (PI_CONFIG_DIR), so the switch has somewhere to go.
    matches!(base_id, "claude" | "codex" | "devin" | "agy" | "omp")
}

/// Extra variables an agent needs before its login REALLY follows the store.
///
/// Empty for almost everything. It exists for the case where relocating the
/// directory makes an agent SAY it is signed out while the credential stays
/// shared in an OS keyring, which is a false positive a probe cannot see.
pub fn login_companion_env(base_id: &str) -> &'static [(&'static str, &'static str)] {
    match base_id {
        // agy keeps its token in the OS keyring under a fixed name unless
        // this is set; then it is `antigravity-cli/antigravity-oauth-token`
        // in its config dir, which follows HOME. Undocumented, so `make
        // login-probe` is what would notice it going away.
        "agy" | "antigravity" => &[("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1")],
        _ => &[],
    }
}

/// The variable that IS an agent's whole config dir, or `None`.
///
/// Derived from [`login_store`] rather than kept as a second table: two
/// hand-maintained copies is exactly the drift this module exists to prevent.
///
/// Only `ConfigDir` qualifies, and that restriction is load-bearing rather
/// than tidiness. Docker sets this variable to the container path it mounted,
/// so handing it a `ParentDir` would make gemini write to `<mount>/.gemini`
/// (one level below the mount, i.e. into the throwaway layer) and an
/// `XdgRoot` would redirect unrelated tools in the container.
pub fn config_relocation_env(base_id: &str) -> Option<&'static str> {
    match login_store(base_id) {
        Some(LoginStore::ConfigDir { env }) => Some(env),
        _ => None,
    }
}

/// The environment that points `base_id` at `store` for its login.
///
/// One place, so a caller never has to know which shape an agent is. Returns
/// empty for an agent with no measured boundary, which means "this agent
/// cannot hold a second account" and must be surfaced rather than silently
/// producing a shared login.
pub fn login_env(base_id: &str, store: &Path) -> Vec<(String, String)> {
    let Some(shape) = login_store(base_id) else { return Vec::new() };
    let p = store.to_string_lossy().into_owned();
    let mut out: Vec<(String, String)> = login_companion_env(base_id)
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    out.extend(match shape {
        // The store IS the config dir, or the parent/root the agent hangs its
        // own directory off. In every directory shape the caller passes the
        // same store path and this decides what the agent is told.
        LoginStore::ConfigDir { env } => vec![(env.into(), p)],
        LoginStore::SelfHostingDir { env } => vec![(env.into(), p)],
        LoginStore::ParentDir { env, .. } => vec![(env.into(), p)],
        LoginStore::XdgRoot { env, .. } => vec![(env.into(), p)],
        // Node reads the home dir from USERPROFILE on Windows, not HOME, so
        // relocating only HOME there would leave a second account quietly
        // sharing the first one's login.
        LoginStore::HomeOnly { .. } => {
            let mut v = vec![("HOME".to_string(), p.clone())];
            if cfg!(windows) {
                v.push(("USERPROFILE".into(), p));
            }
            v
        }
        // No directory at all. The token is not known here: the caller reads
        // it from the account's own store, so this only names the variable.
    });
    out
}

pub fn state_dirs(agent_id: &str) -> &'static [&'static str] {
    match agent_id {
        // claude and codex relocate their ENTIRE config dir via an env var
        // (CLAUDE_CONFIG_DIR / CODEX_HOME — see docker.rs's `agent_config`),
        // which folds HOME-root dotfiles in too (claude's `.claude.json`
        // sits inside `$CLAUDE_CONFIG_DIR` once relocated) — one dir covers
        // everything, so there is nothing else to list.
        "claude" => &[".claude"],
        "codex" => &[".codex"],
        "copilot" => &[".copilot"],
        // The CONFIG dir only, deliberately. Cursor's versioned binary lives
        // in `.local/share/cursor-agent`, and this table is what Docker mounts
        // from the host: listing it would shadow the cursor-agent the image
        // installed, which is the exact failure that makes grok and devin
        // permanent Docker exceptions. Seatbelt gets the binary tree from the
        // registry's `sandbox_allowed_paths` instead, which Docker does not
        // read. One dir here is what lets cursor be a KNOWN_SAFE_AGENT.
        "cursor" => &[".cursor"],
        // agy shares the `.gemini` config shape (Gemini-family CLI) plus
        // its own `.antigravity`.
        "agy" | "antigravity" => &[".gemini", ".antigravity"],
        // opencode follows XDG: config in `.config/opencode`, auth +
        // session DB in `.local/share/opencode`.
        "opencode" => &[".config/opencode", ".local/share/opencode"],
        // pi (Earendil): global settings + trust file live under
        // `~/.pi/agent/`, so the whole `.pi` tree is the config dir. Safe to
        // mount in Docker ONLY because the image installs pi from npm (the
        // binary lands in the global prefix, outside HOME) - pi's own
        // install.sh can put it in `~/.pi/agent/bin`, which would be grok's
        // situation exactly. See assets/Dockerfile.default.
        "pi" => &[".pi"],
        // Muse Code follows XDG: auth + enterprise config in `.config/muse`,
        // session logs / bundled skills / plugin cache in
        // `.local/share/muse`. Neither holds the binary (the launcher shim
        // and its versioned `muse-bin-<version>` sibling live in
        // `.local/bin`), so unlike grok these are safe to mount over in
        // Docker — see assets/Dockerfile.default.
        "muse" => &[".config/muse", ".local/share/muse"],
        // grok: binary, bundled skills, and config all live under `.grok`
        // with no clean relocation env. Listed here for Seatbelt (which
        // allows the real path regardless); `docker::agent_config` still
        // declines to support it — see findings.md's "outlier" writeup.
        "grok" => &[".grok"],
        // Devin (Cognition): config.json + hooks in `.config/devin` (FIRST,
        // so it is where hooks install and what Docker would call the config
        // dir), credentials + sessions + the CLI's own versioned binaries in
        // `.local/share/devin`, user-level plans/extensions in `.devin`, and
        // telemetry in `.cache/devin`. `.local/share/devin` holding the
        // binary is exactly grok's collision, so Docker keeps declining it.
        "devin" => &[".config/devin", ".local/share/devin", ".devin", ".cache/devin"],
        // omp keeps EVERYTHING under `.omp`: the agent dir (agent.db
        // credentials, sessions, extensions — where termic's plugin installs,
        // `agent/extensions/termic.ts`), plus cache/logs/run siblings. The
        // binary installs to `~/.local/bin/omp`, OUTSIDE this tree, so a
        // Docker mount over `.omp` does not shadow it (grok's problem does
        // not apply). Measured 18.6.0; `PI_INSTALL_DIR` could move it but
        // nothing in termic sets that.
        "omp" => &[".omp"],
        _ => &[],
    }
}


/// `~` and `$HOME` in a user-typed env value. They type these by hand in
/// Settings, so a literal `~/.next-claude` has to become a real path rather
/// than a directory called `~` (which is what the file tree in the reporter's
/// screenshot was already showing).
pub fn expand_home(raw: &str, home: &Path) -> PathBuf {
    let t = raw.trim();
    if t == "~" || t == "$HOME" {
        return home.to_path_buf();
    }
    for prefix in ["~/", "$HOME/"] {
        if let Some(rest) = t.strip_prefix(prefix) {
            return home.join(rest);
        }
    }
    PathBuf::from(t)
}

// ───────────────────────────── the store ──────────────────────────────

/// Marker written once a store has been wired up, so the spawn path can skip
/// the work without stat-ing every entry on every launch.
pub const ACCOUNT_FARM_MARKER: &str = ".termic-shared-v1";

/// Wire an account's store to share everything but the credential (GH #278).
///
/// See `agent_dirs::shared_config_entries` for WHY. This is the mechanical
/// half: for each shared entry that exists in the primary dir and is absent
/// from the store, drop a symlink.
///
/// Rules that matter:
///
/// - **Never replaces anything.** An entry the account already has is left
///   exactly as it is, so a store somebody has already signed into or edited
///   is never clobbered by a later repair pass.
/// - **Skips what the primary does not have.** Linking a path that does not
///   exist yet would create a dangling link that the agent then writes
///   through to nowhere.
/// - **Idempotent**, and marked, so the spawn path can call it on every launch
///   to repair stores created before this existed.
///
/// Returns the number of links made, which is what the tests assert on.
pub fn build_account_farm(primary: &Path, store: &Path, entries: &[&str]) -> std::io::Result<usize> {
    fs::create_dir_all(store)?;
    let mut made = 0;
    for name in entries {
        let src = primary.join(name);
        let dst = store.join(name);
        // `symlink_metadata`, not `exists`: a link we made on an earlier pass
        // whose target has since gone would report false for `exists` and be
        // linked again, which fails.
        if dst.symlink_metadata().is_ok() {
            continue;
        }
        if !src.exists() {
            continue;
        }
        if let Some(d) = dst.parent() {
            fs::create_dir_all(d)?;
        }
        if fs_link::symlink_any(&src, &dst).is_ok() {
            made += 1;
        }
    }
    let _ = fs::write(store.join(ACCOUNT_FARM_MARKER), b"");
    Ok(made)
}


/// Filesystem-safe form of an account name.
///
/// The name IS the key, so it becomes a path segment. Frozen once created,
/// because for claude the store path is hashed into the Keychain service name
/// and a rename would silently log that account out. The same words as a
/// profile's slug (profiles.rs `slugify`), which named the stores that exist.
pub fn account_slug(name: &str) -> String {
    let mut s = String::new();
    for c in name.to_lowercase().chars() {
        let c = if c.is_ascii_alphanumeric() { c } else { '-' };
        if c != '-' || !s.ends_with('-') {
            s.push(c);
        }
    }
    let s: String = s.trim_matches('-').chars().take(48).collect();
    let s = s.trim_matches('-');
    if s.is_empty() { "profile".into() } else { s.into() }
}

/// The agent's config dir inside an account's store: the store itself, or
/// the directory the agent makes in it.
pub fn config_in_store(base_id: &str, store: &Path) -> PathBuf {
    match login_store(base_id) {
        Some(LoginStore::ParentDir { child, .. } | LoginStore::XdgRoot { child, .. } | LoginStore::HomeOnly { child }) => store.join(child),
        _ => store.to_path_buf(),
    }
}

/// Make an account's store share everything but the login with the agent's
/// main config dir (`primary`). Called when the account is made and before
/// every start on it: cheap when there is nothing to do, and it links what
/// the main login has gained since.
///
/// `primary_env` is the main login's own CLAUDE_CONFIG_DIR (a clone's), which
/// names its Keychain item. `choices` is what the user set per item.
pub fn wire_store(base_id: &str, home: &Path, primary: &Path, primary_env: Option<&Path>, store: &Path, choices: Option<&HashMap<String, bool>>) {
    let items = share_items(base_id);
    let config = config_in_store(base_id, store);
    // A store that IS the primary dir would link every entry to itself. That
    // is the adopted account, which relocates nothing and never gets here,
    // but the guard is cheap and the failure would be spectacular.
    if items.is_empty() || primary == config || home == store {
        return;
    }
    if matches!(base_id, "agy" | "antigravity") {
        if let Err(e) = build_home_farm(base_id, home, store) {
            dlog(&format!("[accounts] could not wire the home of {}: {e}", store.display()));
        }
    }
    let shared = |key: &str| items.iter().find(|i| i.key == key).is_some_and(|i| item_shared(i, choices));
    // Not marker-gated: MCP servers live in a file the account owns, so they
    // are a copy and have to be refreshed on every spawn to stay the same.
    if base_id == "claude" {
        if shared("mcp") {
            let _ = fs::remove_file(store.join(CLAUDE_MCP_OWN));
            sync_claude_mcp(primary, store);
            sync_claude_mcp_oauth(primary, primary_env, store);
        } else if !store.join(CLAUDE_MCP_OWN).exists() {
            unshare_claude_mcp(primary, primary_env, store);
        }
        skip_claude_onboarding(primary, store);
    }
    let entries = |on: bool| -> Vec<&str> { items.iter().filter(|i| shared(i.key) == on).flat_map(|i| i.entries.iter().copied()).collect() };
    unshare_entries(primary, &config, &entries(false));
    // Every spawn: an entry the primary gains later (a first skill) is
    // linked then. It never replaces what the account has.
    if let Err(e) = build_account_farm(primary, &config, &entries(true)) {
        dlog(&format!("[accounts] could not wire {}: {e}", store.display()));
    }
}

/// An agent whose login only a moved HOME separates still runs the user's
/// shell, git and ssh, which all look in HOME. So its store is a home that
/// links to everything in the real one, except the agent's own directories.
pub fn build_home_farm(base_id: &str, home: &Path, store: &Path) -> std::io::Result<()> {
    let own = state_dirs(base_id);
    let link = |from: &Path, to: &Path, skip: &[&str]| -> std::io::Result<()> {
        fs::create_dir_all(to)?;
        for e in fs::read_dir(from)?.flatten() {
            let name = e.file_name();
            let dst = to.join(&name);
            if skip.iter().any(|s| name == std::ffi::OsStr::new(s)) || dst.symlink_metadata().is_ok() {
                continue;
            }
            let _ = fs_link::symlink_any(e.path(), &dst);
        }
        Ok(())
    };
    // `.config` is a directory of its own: agy keeps a part of its sign-in in
    // `.config/antigravity`.
    link(home, store, &[own, &[".config"]].concat())?;
    let cfg = home.join(".config");
    if cfg.is_dir() {
        link(&cfg, &store.join(".config"), &["antigravity"])?;
    }
    Ok(())
}

/// A new claude config dir opens on the theme picker, which has nothing to do
/// with who is signed in. What the main login already answered is carried
/// over, into a `.claude.json` claude has made (see `sync_claude_mcp`).
fn skip_claude_onboarding(primary: &Path, store: &Path) {
    let read = |p: &Path| fs::read_to_string(p).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
    let dst = store.join(".claude.json");
    let Some(mut to) = read(&dst) else { return };
    if to.get("hasCompletedOnboarding").is_some() {
        return;
    }
    let Some(from) = claude_json_of(primary).and_then(|p| read(&p)) else { return };
    let Some(obj) = to.as_object_mut() else { return };
    let mut any = false;
    for k in ["hasCompletedOnboarding", "lastOnboardingVersion", "theme"] {
        if let Some(v) = from.get(k) {
            obj.insert(k.into(), v.clone());
            any = true;
        }
    }
    if any {
        if let Err(e) = serde_json::to_vec_pretty(&to).map_err(std::io::Error::other).and_then(|b| write_atomic(&dst, &b)) {
            dlog(&format!("[accounts] could not carry the onboarding into {}: {e}", store.display()));
        }
    }
}

/// claude's default dir keeps `.claude.json` at HOME root; a relocated one
/// (CLAUDE_CONFIG_DIR) keeps it inside.
fn claude_json_of(config: &Path) -> Option<PathBuf> {
    [Some(config.join(".claude.json")), config.parent().map(|p| p.join(".claude.json"))].into_iter().flatten().find(|p| p.is_file())
}

/// The email and plan claude records for a login (`oauthAccount` in its
/// `.claude.json`). `main`: the agent's ordinary login, whose file sits
/// beside its config dir.
pub fn claude_identity(config: &Path, main: bool) -> (Option<String>, Option<String>) {
    let file = if main { claude_json_of(config) } else { Some(config.join(".claude.json")) };
    let acct = file.and_then(|f| {
        let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(f).ok()?).ok()?;
        v.get("oauthAccount").cloned()
    });
    let s = |k: &str| acct.as_ref()?.get(k).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from);
    (s("emailAddress"), s("planDisplayName"))
}

/// The files an agent keeps its login in, inside its config dir; any one of
/// them means signed in. Empty where the login is not a file (claude on a
/// Mac: the Keychain) or nobody has measured it.
pub fn login_files(base_id: &str) -> &'static [&'static str] {
    match base_id {
        "claude" if cfg!(target_os = "linux") => &[".credentials.json"],
        "codex" if cfg!(target_os = "linux") => &["auth.json"],
        "agy" | "antigravity" => &["antigravity-cli/antigravity-oauth-token"],
        _ => &[],
    }
}

/// Has the agent signed in to this account? `config` is its config dir
/// (`config_in_store`). By the login's file where that is known, else by the
/// agent having written anything of its own there. Never reads a login.
pub fn signed_in(base_id: &str, config: &Path) -> bool {
    let files = login_files(base_id);
    if !files.is_empty() {
        return files.iter().any(|f| config.join(f).is_file());
    }
    fs::read_dir(config).map(|d| d.flatten().any(|e| !farm_planted(&e))).unwrap_or(false)
}

/// The agent's own sign-in, for a machine with no browser: it prints a link
/// (and takes a code), and ends once signed in. Measured on Linux: claude
/// 2.1.358, codex-cli 0.180.0, agy 1.6.7.
pub fn sign_in_argv(base_id: &str) -> Option<&'static [&'static str]> {
    match base_id {
        "claude" => Some(&["claude", "auth", "login"]),
        "codex" => Some(&["codex", "login", "--device-auth"]),
        "agy" | "antigravity" => Some(&["agy", "login", "--no-browser"]),
        _ => None,
    }
}

/// Marks an account whose MCP servers and sign-ins are its own: the copies
/// termic made while they were shared have been taken out once.
pub const CLAUDE_MCP_OWN: &str = ".termic-mcp-own";
/// Entries termic COPIED into an account (an item it keeps its own of), so
/// they are not taken as evidence of a sign-in (`farm_planted`).
pub const ACCOUNT_COPIED: &str = ".termic-copied.json";
/// An account's own copy of an entry, set aside while it is shared again.
pub const OWN_SUFFIX: &str = ".termic-own";

pub fn copied_list(store: &Path) -> Vec<String> {
    fs::read(store.join(ACCOUNT_COPIED)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn set_copied_list(store: &Path, list: &[String]) {
    if list.is_empty() {
        let _ = fs::remove_file(store.join(ACCOUNT_COPIED));
    } else if let Ok(b) = serde_json::to_vec(list) {
        let _ = write_atomic(&store.join(ACCOUNT_COPIED), &b);
    }
}

/// A link termic planted (a symlink; on Windows also a hard-linked file).
pub fn is_planted_link(p: &Path) -> bool {
    let link = p.symlink_metadata().map(|m| m.file_type().is_symlink()).unwrap_or(false);
    #[cfg(windows)]
    {
        return link || (p.is_file() && file_is_hardlinked(p));
    }
    #[cfg(not(windows))]
    link
}

/// Give an account its own copy of each entry: the shared link goes, and the
/// account's earlier own copy comes back, or else the primary's is copied
/// (a clone that diverges from here). Idempotent: an entry the account
/// already owns is left alone.
pub fn unshare_entries(primary: &Path, store: &Path, names: &[&str]) {
    let mut copied = copied_list(store);
    let before = copied.len();
    for name in names {
        let dst = store.join(name);
        if dst.symlink_metadata().is_ok() && !is_planted_link(&dst) {
            continue;
        }
        if is_planted_link(&dst) && fs::remove_file(&dst).is_err() && fs::remove_dir(&dst).is_err() {
            continue;
        }
        if let Some(d) = dst.parent() {
            let _ = fs::create_dir_all(d);
        }
        let own = store.join(format!("{name}{OWN_SUFFIX}"));
        let src = primary.join(name);
        let r = if own.symlink_metadata().is_ok() {
            fs::rename(&own, &dst)
        } else if src.is_dir() {
            copy_dir_all(&src, &dst).map(|_| copied.push(name.to_string()))
        } else if src.is_file() {
            fs::copy(&src, &dst).map(|_| copied.push(name.to_string()))
        } else {
            Ok(())
        };
        if let Err(e) = r {
            dlog(&format!("[accounts] could not give {} its own {name}: {e}", store.display()));
        }
    }
    if copied.len() != before {
        set_copied_list(store, &copied);
    }
}

/// Share entries again: the account's own copy is set aside (never deleted)
/// and the link to the primary takes its place. Only on the user's say-so
/// (`account_set_share`), never on a spawn.
pub fn reshare_entries(primary: &Path, store: &Path, names: &[&str]) {
    let mut copied = copied_list(store);
    for name in names {
        let dst = store.join(name);
        if dst.symlink_metadata().is_err() || is_planted_link(&dst) || !primary.join(name).exists() {
            continue;
        }
        let mut own = store.join(format!("{name}{OWN_SUFFIX}"));
        if own.symlink_metadata().is_ok() {
            own = store.join(format!("{name}{OWN_SUFFIX}-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)));
        }
        if let Err(e) = fs::rename(&dst, &own) {
            dlog(&format!("[accounts] could not set aside {}: {e}", dst.display()));
        }
        copied.retain(|c| c != name);
    }
    set_copied_list(store, &copied);
    let _ = build_account_farm(primary, store, names);
}

/// MCP made the account's own (once): the servers termic copied in while it
/// was shared go (termic's own `termic` server stays), and so do the MCP
/// sign-ins it copied, the ones still identical to the primary's. What the
/// account added or signed in to itself is left alone.
pub fn unshare_claude_mcp(primary: &Path, primary_env: Option<&Path>, store: &Path) {
    let dst = store.join(".claude.json");
    let read = |p: &Path| fs::read_to_string(p).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
    if let (Some(mut to), Some(synced)) = (read(&dst), read(&store.join(CLAUDE_MCP_SYNCED))) {
        if remove_synced_mcp(&mut to, &synced) {
            let Ok(doc) = serde_json::to_vec_pretty(&to) else { return };
            if let Err(e) = write_atomic(&dst, &doc) {
                dlog(&format!("[accounts] could not separate MCP servers in {}: {e}", store.display()));
                return;
            }
        }
    }
    let _ = fs::remove_file(store.join(CLAUDE_MCP_SYNCED));
    if let (Some(from), Some(mut to)) = (claude_cred::read(primary, primary_env), claude_cred::read(store, Some(store))) {
        if remove_copied_mcp_oauth(&from, &mut to) > 0 {
            if let Err(e) = claude_cred::write(store, Some(store), &to) {
                dlog(&format!("[accounts] could not separate MCP sign-ins in {}: {e}", store.display()));
                return;
            }
        }
    }
    let _ = fs::write(store.join(CLAUDE_MCP_OWN), b"");
}

/// Takes out the servers `synced` lists ("" = user scope, else a project
/// path), all but termic's own. Returns whether anything changed.
pub fn remove_synced_mcp(to: &mut serde_json::Value, synced: &serde_json::Value) -> bool {
    let Some(scopes) = synced.as_object() else { return false };
    let mut changed = false;
    for (scope, names) in scopes {
        let servers = if scope.is_empty() {
            to.get_mut("mcpServers")
        } else {
            to.get_mut("projects").and_then(|p| p.get_mut(scope)).and_then(|p| p.get_mut("mcpServers"))
        };
        let Some(servers) = servers.and_then(|s| s.as_object_mut()) else { continue };
        for n in names.as_array().into_iter().flatten().filter_map(|n| n.as_str()) {
            if n != "termic" && servers.remove(n).is_some() {
                changed = true;
            }
        }
    }
    changed
}

/// Takes out the account's `mcpOAuth` entries that are the primary's,
/// unchanged: the ones `merge_mcp_oauth` copied. Returns how many.
pub fn remove_copied_mcp_oauth(from: &serde_json::Value, to: &mut serde_json::Value) -> usize {
    let Some(src) = from.get("mcpOAuth").and_then(|v| v.as_object()) else { return 0 };
    let Some(dst) = to.get_mut("mcpOAuth").and_then(|v| v.as_object_mut()) else { return 0 };
    let copies: Vec<String> = dst.iter().filter(|(k, v)| src.get(*k) == Some(*v)).map(|(k, _)| k.clone()).collect();
    for k in &copies {
        dst.remove(k);
    }
    copies.len()
}

/// Which MCP server names the last sync copied into an account, per scope
/// ("" = user scope, else a project path), so a server REMOVED from the
/// primary is removed from the account too, while one the user added on the
/// account itself is left alone.
pub const CLAUDE_MCP_SYNCED: &str = ".termic-mcp-synced.json";

/// claude's MCP config, the part the symlink farm cannot reach.
///
/// User-scope servers (`mcpServers`) and project-local ones
/// (`projects[path].mcpServers`, plus the `.mcp.json` approvals) live in
/// `.claude.json`, which an account must NOT share: it also holds the account
/// identity. So the MCP keys are COPIED from the primary's file into the
/// account's own, primary winning, on every spawn. Codex needs none of this:
/// its servers are in `config.toml`, which the farm shares.
///
/// Only into a `.claude.json` claude has already created: writing one into a
/// fresh store would make it read as signed in (`farm_planted`). The first
/// session on a new account (the sign-in tab) therefore runs without them.
pub fn sync_claude_mcp(primary: &Path, store: &Path) {
    // claude's default dir keeps the file at HOME root (`~/.claude.json`); a
    // relocated one (CLAUDE_CONFIG_DIR) keeps it inside.
    let src = [primary.join(".claude.json"), primary.parent().map(|p| p.join(".claude.json")).unwrap_or_default()]
        .into_iter()
        .find(|p| p.is_file());
    let dst = store.join(".claude.json");
    let (Some(src), true) = (src, dst.is_file()) else { return };
    let read = |p: &Path| fs::read_to_string(p).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
    let (Some(from), Some(mut to)) = (read(&src), read(&dst)) else { return };
    let mut synced = read(&store.join(CLAUDE_MCP_SYNCED)).unwrap_or_else(|| serde_json::json!({}));
    if !merge_claude_mcp(&from, &mut to, &mut synced) {
        return;
    }
    let (Ok(doc), Ok(marks)) = (serde_json::to_vec_pretty(&to), serde_json::to_vec(&synced)) else { return };
    if let Err(e) = write_atomic(&dst, &doc).and_then(|_| write_atomic(&store.join(CLAUDE_MCP_SYNCED), &marks)) {
        dlog(&format!("[accounts] could not sync MCP servers into {}: {e}", store.display()));
    }
}

/// claude's MCP OAuth sign-ins, copied from the primary login into an account.
///
/// The ONE place termic handles a credential, and deliberately narrow (see
/// docs/agent-accounts.md "MCP sign-ins"). claude keeps them in the same blob
/// as the login (`mcpOAuth` beside `claudeAiOauth`), so syncing the server
/// list alone left every OAuth server on a second account asking to sign in
/// again. Only `mcpOAuth` entries move, never `claudeAiOauth`; only entries the
/// account LACKS, so a sign-in that already works is never replaced; and only
/// into an account that is signed in, so no credential is ever created.
///
/// A copied entry shares its refresh token with the primary's. A server that
/// rotates refresh tokens can make one copy stale, which puts that account
/// back to "sign in once": the state it was in without this.
pub fn sync_claude_mcp_oauth(primary: &Path, primary_env: Option<&Path>, store: &Path) {
    let Some(from) = claude_cred::read(primary, primary_env) else { return };
    let Some(mut to) = claude_cred::read(store, Some(store)) else { return };
    if merge_mcp_oauth(&from, &mut to) == 0 {
        return;
    }
    if let Err(e) = claude_cred::write(store, Some(store), &to) {
        dlog(&format!("[accounts] could not copy MCP sign-ins into {}: {e}", store.display()));
    }
}

/// Adds the primary's `mcpOAuth` entries the account lacks. Returns how many.
pub fn merge_mcp_oauth(from: &serde_json::Value, to: &mut serde_json::Value) -> usize {
    let Some(src) = from.get("mcpOAuth").and_then(|v| v.as_object()) else { return 0 };
    let Some(to) = to.as_object_mut() else { return 0 };
    let dst = to.entry("mcpOAuth").or_insert_with(|| serde_json::json!({}));
    let Some(dst) = dst.as_object_mut() else { return 0 };
    let mut added = 0;
    for (k, v) in src {
        if !dst.contains_key(k) {
            dst.insert(k.clone(), v.clone());
            added += 1;
        }
    }
    added
}

/// Where claude keeps its credential blob: the Keychain on macOS, under a
/// service named from the CLAUDE_CONFIG_DIR it ran with, and
/// `<config dir>/.credentials.json` everywhere else.
pub mod claude_cred {
    use std::path::Path;

    #[cfg(not(target_os = "macos"))]
    pub fn read(dir: &Path, _env: Option<&Path>) -> Option<serde_json::Value> {
        serde_json::from_slice(&std::fs::read(dir.join(".credentials.json")).ok()?).ok()
    }

    #[cfg(not(target_os = "macos"))]
    pub fn write(dir: &Path, _env: Option<&Path>, v: &serde_json::Value) -> Result<(), String> {
        let bytes = serde_json::to_vec(v).map_err(|e| e.to_string())?;
        crate::atomic::write_atomic_private(&dir.join(".credentials.json"), &bytes).map_err(|e| e.to_string())
    }

    /// claude's own naming: no suffix for its default dir, else the first 8
    /// hex of sha256 over the CLAUDE_CONFIG_DIR string it was given.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn service(env: Option<&Path>) -> String {
                match env {
            None => "Claude Code-credentials".into(),
            Some(d) => {
                let h = ring::digest::digest(&ring::digest::SHA256, d.to_string_lossy().as_bytes());
                let hex: String = h.as_ref().iter().map(|b| format!("{b:02x}")).collect();
                format!("Claude Code-credentials-{}", &hex[..8])
            }
        }
    }

    // Through /usr/bin/security, as claude itself does: the item's ACL trusts
    // that binary, so there is no Keychain prompt. termic's own binary would
    // get one on every account.
    #[cfg(target_os = "macos")]
    pub fn read(_dir: &Path, env: Option<&Path>) -> Option<serde_json::Value> {
        let out = std::process::Command::new("/usr/bin/security")
            .args(["find-generic-password", "-s", &service(env), "-w"])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let raw = String::from_utf8(out.stdout).ok()?;
        let raw = raw.trim();
        serde_json::from_str(raw).ok().or_else(|| {
            // Non-printable data comes back hex-encoded.
            let bytes: Option<Vec<u8>> = (0..raw.len()).step_by(2)
                .map(|i| raw.get(i..i + 2).and_then(|h| u8::from_str_radix(h, 16).ok()))
                .collect();
            serde_json::from_slice(&bytes?).ok()
        })
    }

    #[cfg(target_os = "macos")]
    pub fn write(_dir: &Path, env: Option<&Path>, v: &serde_json::Value) -> Result<(), String> {
        let svc = service(env);
        // The item's account attribute, so -U updates it rather than adding a
        // second item beside it.
        let attrs = std::process::Command::new("/usr/bin/security")
            .args(["find-generic-password", "-s", &svc])
            .output()
            .map_err(|e| e.to_string())?;
        let attrs = String::from_utf8_lossy(&attrs.stdout);
        let acct = attrs.lines()
            .find_map(|l| l.trim().strip_prefix("\"acct\"<blob>=\"")?.strip_suffix('"').map(String::from))
            .ok_or("no Keychain item to update")?;
        let hex: String = serde_json::to_vec(v).map_err(|e| e.to_string())?
            .iter().map(|b| format!("{b:02x}")).collect();
        // On argv, as claude does once a blob outgrows `security -i`'s line
        // limit (a real one with three MCP sign-ins is ~5 KB of hex). It adds
        // no exposure: macOS shows a process's args only to the same user
        // and root, and the same user can already read this item, unprompted,
        // with this same binary.
        let st = std::process::Command::new("/usr/bin/security")
            .args(["add-generic-password", "-U", "-a", &acct, "-s", &svc, "-X", &hex])
            .stdout(std::process::Stdio::null())
            .status()
            .map_err(|e| e.to_string())?;
        if st.success() { Ok(()) } else { Err(format!("security exited {st}")) }
    }
}

/// The pure half of `sync_claude_mcp`. Returns whether `to` changed.
pub fn merge_claude_mcp(from: &serde_json::Value, to: &mut serde_json::Value, synced: &mut serde_json::Value) -> bool {
    use serde_json::{Map, Value};
    // One `mcpServers` map: primary's entries win, ones we copied last time
    // and the primary has since dropped go, the account's own stay.
    fn merge_servers(from: Option<&Value>, to: &mut Map<String, Value>, prev: &[String]) -> Vec<String> {
        let from = from.and_then(Value::as_object);
        let target = to.entry("mcpServers").or_insert_with(|| Value::Object(Map::new()));
        let Some(target) = target.as_object_mut() else { return Vec::new() };
        for name in prev {
            if from.map_or(true, |f| !f.contains_key(name)) {
                target.remove(name);
            }
        }
        let Some(from) = from else { return Vec::new() };
        for (k, v) in from {
            target.insert(k.clone(), v.clone());
        }
        from.keys().cloned().collect()
    }
    let before = to.clone();
    let prev = |scope: &str, synced: &Value| -> Vec<String> {
        synced.get(scope).and_then(Value::as_array).map(|a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect()).unwrap_or_default()
    };
    let Some(to_obj) = to.as_object_mut() else { return false };
    let mut marks = Map::new();
    let names = merge_servers(from.get("mcpServers"), to_obj, &prev("", synced));
    marks.insert(String::new(), names.into());
    let empty = Map::new();
    let from_projects = from.get("projects").and_then(Value::as_object).unwrap_or(&empty);
    // Every project either side has servers for, so a project-local server
    // removed from the primary is removed here too.
    let mut paths: Vec<String> = from_projects.keys().cloned().collect();
    if let Some(m) = synced.as_object() {
        paths.extend(m.keys().filter(|k| !k.is_empty() && !from_projects.contains_key(*k)).cloned());
    }
    for path in paths {
        let fp = from_projects.get(&path);
        let has_any = fp.and_then(|p| p.get("mcpServers")).and_then(Value::as_object).is_some_and(|m| !m.is_empty());
        let had = !prev(&path, synced).is_empty();
        let approvals = ["enabledMcpjsonServers", "disabledMcpjsonServers", "disabledMcpServers", "enableAllProjectMcpServers"];
        let has_approvals = fp.is_some_and(|p| approvals.iter().any(|k| p.get(k).is_some()));
        // Do not create a project entry for every repo the primary ever opened.
        if !has_any && !had && !has_approvals {
            continue;
        }
        let projects = to_obj.entry("projects").or_insert_with(|| Value::Object(Map::new()));
        let Some(projects) = projects.as_object_mut() else { continue };
        let tp = projects.entry(path.clone()).or_insert_with(|| Value::Object(Map::new()));
        let Some(tp) = tp.as_object_mut() else { continue };
        let names = merge_servers(fp.and_then(|p| p.get("mcpServers")), tp, &prev(&path, synced));
        for k in approvals {
            if let Some(v) = fp.and_then(|p| p.get(k)) {
                tp.insert(k.to_string(), v.clone());
            }
        }
        if !names.is_empty() {
            marks.insert(path, names.into());
        }
    }
    *synced = Value::Object(marks);
    *to != before
}


/// Did TERMIC put this here? Then it is not evidence of a login.
///
/// "The store has something in it" meant "the agent signed in here" for
/// exactly as long as a new store was empty. Building the farm as part of
/// CREATING the account (which is the right behaviour: a bare directory is a
/// BLANK agent) ended that, and nothing failed loudly: every account reported
/// signed in from the moment it was named, so the rule that stops a switch
/// onto an account with no credential was dead, and an automatic switch would
/// restart a task onto a login screen.
///
/// The split is exact rather than heuristic. Everything the farm plants is a
/// link, plus one marker file; what an agent writes when it logs in is a
/// real file it owns. A shared entry the agent writes THROUGH stays a link
/// here, which is correct: settings.json changing is not a login.
///
/// Windows: without Developer Mode, `fs_link` plants shared FILES as hard
/// links (`symlink_file` fails there), which `is_symlink` cannot see - so a
/// furnished-but-never-signed-in store read as signed in. A hard link
/// carries more than one link in the file's link count; a file the agent
/// wrote fresh has exactly one.
pub fn farm_planted(entry: &std::fs::DirEntry) -> bool {
    let name = entry.file_name();
    if [ACCOUNT_FARM_MARKER, CLAUDE_MCP_SYNCED, CLAUDE_MCP_OWN, ACCOUNT_COPIED].iter().any(|m| name == std::ffi::OsStr::new(m))
        || name.to_string_lossy().contains(OWN_SUFFIX)
        || entry.path().parent().is_some_and(|d| copied_list(d).iter().any(|c| std::ffi::OsStr::new(c) == name))
    {
        return true;
    }
    #[cfg(windows)]
    {
        if entry.file_type().map(|t| t.is_symlink()).unwrap_or(false) {
            return true;
        }
        return file_is_hardlinked(&entry.path());
    }
    #[cfg(not(windows))]
    entry.file_type().map(|t| t.is_symlink()).unwrap_or(false)
}

/// Does `path` carry more than one hard link? The Windows half of
/// `farm_planted`.
#[cfg(windows)]
pub fn file_is_hardlinked(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt as _;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_NORMAL,
        FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: a read-attributes open of a path from a live directory
    // listing; INVALID_HANDLE_VALUE maps to the error path and the handle
    // is closed on every exit.
    let opened = unsafe {
        let h = CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            (FILE_SHARE_READ | FILE_SHARE_WRITE) as u32,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut() as _,
        );
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        let ok = GetFileInformationByHandle(h, &mut info);
        CloseHandle(h);
        ok != 0 && info.nNumberOfLinks > 1
    };
    opened
}
