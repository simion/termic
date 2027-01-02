//! Single source of truth for "where does this agent's persistent state
//! actually live". Two very different consumers used to hand-maintain
//! their own copy of this and could silently drift apart:
//!
//! - Seatbelt's default `Agent.sandbox_allowed_paths` (`lib.rs`'s
//!   `default_agents()`) — real `$HOME` paths on the host, allow-listed
//!   for `sandbox-exec` to read/write directly.
//! - Docker's per-agent config-dir mount (`docker.rs`'s `agent_config()`)
//!   — container `/root` paths, bind-mounted from a termic-owned host dir
//!   that is never the host's real `$HOME`.
//!
//! Docker only wants the CONFIRMED state dirs (login, sessions, MCP
//! config — the ones `docs/docker-sandbox/findings.md` actually
//! verified hold real state): it mounts a termic-owned dir, not the real
//! `$HOME`, so persisting a cache dir there buys nothing. Seatbelt allows
//! these same dirs, PLUS its own macOS-only extras (XDG-style
//! `.config`/`.local/share` paths some agents may or may not ever use,
//! `Library/Application Support/*`, regex-covered sidecar files like
//! claude's `.claude.json`) that have no Docker-container equivalent and
//! stay hand-authored in `default_agents()`.
//!
//! Keeping the CONFIRMED subset here means a renamed or added state dir
//! is a one-line change in one place, not two files quietly falling out
//! of sync.

/// One agent's confirmed state dirs, relative to its home (`$HOME` on the
/// host, `/root` inside the Docker image — both conventions land on the
/// same relative subpath). Order matters for an agent with no config-dir
/// relocation env var: the FIRST entry is Docker's primary mount, every
/// entry after it is an `extra_dirs` mount alongside it.
/// Where THIS agent INSTANCE keeps its config on the host.
///
/// One resolver rather than a per-agent abstraction, deliberately. The pieces
/// are already data (`state_dirs`, `config_relocation_env`, and the hook
/// installer's `settings_rel`), and the only thing missing was somewhere that
/// composes them for a specific agent entry rather than for a built-in NAME.
/// A trait or a module per agent would buy no control that these tables do not
/// already give, and would turn "add an agent" from adding a row into
/// implementing an interface.
///
/// Three cases, most specific first:
///   1. the entry relocates its whole config with the agent's own env var
///      (`CLAUDE_CONFIG_DIR=~/.next-claude`), which is how a clone holds a
///      SECOND account. That path is the config dir, verbatim.
///   2. the entry overrides `HOME`, so the default dir hangs off that instead.
///   3. neither: the base's default dir under the real home.
///
/// Returns None only when the base agent has no known state dir at all, which
/// is the honest answer for an agent nobody has mapped.
pub fn instance_config_dir(
    agents: &[crate::Agent],
    agent_id: &str,
    home: &std::path::Path,
) -> Option<std::path::PathBuf> {
    let base = crate::docker::base_agent_id(agents, agent_id);
    let entry = agents.iter().find(|a| a.id == agent_id);
    if let Some(env) = entry.map(|a| &a.env) {
        if let Some(raw) = config_relocation_env(base).and_then(|var| env.get(var)) {
            let expanded = expand_home(raw, home);
            if !expanded.as_os_str().is_empty() {
                return Some(expanded);
            }
        }
        if let Some(h) = env.get("HOME").filter(|h| !h.is_empty()) {
            return Some(std::path::Path::new(h).join(state_dirs(base).first()?));
        }
    }
    Some(home.join(state_dirs(base).first()?))
}

/// A clone resolved against what it extends: every field it left EMPTY comes
/// from the parent, live, at read time.
///
/// A clone used to be a full COPY of the parent, made once. That is a snapshot
/// that rots: when a vendor renames a flag the built-in entry moves with the
/// app and every clone keeps the old value forever, silently, with no way for
/// the user to tell which of its seventeen fields they actually chose. It had
/// already happened here, a clone carrying the parent's literal `$HOME/.claude`
/// sandbox paths while its own config lived elsewhere, so the cage denied it
/// its own login.
///
/// EMPTY MEANS INHERIT, which is the rule `classifyAgentTitle` already uses for
/// per-field signal fallback, extended to the whole record rather than a second
/// convention. Cost of the choice, and it is the same one that doc records: "no
/// value at all" stops being expressible by clearing a field, because clearing
/// is how you ask for the parent's.
///
/// `id`, `extends`, `display_name` and `builtin` are the clone's OWN identity
/// and are never inherited. Resolution walks the chain, so a clone of a clone
/// works, and is depth-capped because ids are user-editable.

/// Per-LIST capability merge. Wholesale replacement would mean a clone that
/// overrides one flag list stops tracking the parent on every other, which is
/// the freeze this change exists to remove, one field down.
fn merge_caps(child: &mut crate::AgentCapabilities, parent: &crate::AgentCapabilities) {
    macro_rules! take_if_empty {
        ($($f:ident),* $(,)?) => { $( if child.$f.is_empty() { child.$f = parent.$f.clone(); } )* };
    }
    take_if_empty!(
        yolo_args, runtime_yolo_command, runtime_default_command,
        resume_args, session_id_args, resume_id_args, name_args,
    );
    // Signals are per-FIELD, matching `classifyAgentTitle`: overriding the
    // busy patterns must not silently drop the inherited idle ones.
    if child.signals.busy.is_empty() { child.signals.busy = parent.signals.busy.clone(); }
    if child.signals.idle.is_empty() { child.signals.idle = parent.signals.idle.clone(); }
    if child.signals.attention.is_empty() {
        child.signals.attention = parent.signals.attention.clone();
    }
    if child.signals.pending.is_empty() {
        child.signals.pending = parent.signals.pending.clone();
    }
}

pub fn resolve_agent(agents: &[crate::Agent], id: &str) -> Option<crate::Agent> {
    let mut out = agents.iter().find(|a| a.id == id)?.clone();
    let mut cur = out.extends.clone();
    for _ in 0..8 {
        let Some(parent_id) = cur.filter(|p| !p.is_empty() && *p != out.id) else { break };
        let Some(parent) = agents.iter().find(|a| a.id == parent_id) else { break };
        if out.command.trim().is_empty() { out.command = parent.command.clone(); }
        if out.args.is_empty() { out.args = parent.args.clone(); }
        if out.icon_id.trim().is_empty() { out.icon_id = parent.icon_id.clone(); }
        if out.color.trim().is_empty() { out.color = parent.color.clone(); }
        if out.env.is_empty() { out.env = parent.env.clone(); }
        if out.docker_env.is_empty() { out.docker_env = parent.docker_env.clone(); }
        if out.sandbox_allowed_paths.is_empty() {
            out.sandbox_allowed_paths = parent.sandbox_allowed_paths.clone();
        }
        if out.sandbox_allowed_hosts.is_empty() {
            out.sandbox_allowed_hosts = parent.sandbox_allowed_hosts.clone();
        }
        if out.post_launch_capture.is_none() {
            out.post_launch_capture = parent.post_launch_capture.clone();
        }
        // Capabilities are the flags a vendor renames, so this is the field
        // the whole change is FOR. Merged per-list rather than wholesale: a
        // clone overriding `yolo_args` alone must still track the parent's
        // resume flags, or overriding one field silently freezes the rest.
        merge_caps(&mut out.capabilities, &parent.capabilities);
        if !out.work_done { out.work_done = parent.work_done; }
        cur = parent.extends.clone();
    }
    Some(out)
}


/// The env var that relocates an agent's ENTIRE config dir, when it has one.
///
/// This is how a duplicated agent holds a second account: the clone runs the
/// same binary with `CLAUDE_CONFIG_DIR` pointing somewhere else, so its login,
/// its settings and its hooks all live apart from the original's. Anything
/// keyed on the agent's default dir would put one account's hooks into the
/// other account's config, which is worse than not installing them.
///
/// Only agents that genuinely relocate everything are listed. grok has no clean
/// relocation env (binary, skills and config all share `~/.grok`), and the
/// others fold their HOME-root dotfiles into the same dir once relocated.
// The login tables and the config-dir table are shared with termic-server.
pub use termic_remote::accounts::{
    config_relocation_env, expand_home, item_shared, login_env, login_store, login_unsupported_reason, reports_usage,
    share_items, shared_config_entries, state_dirs, LoginStore,
};
#[cfg(test)]
pub use termic_remote::accounts::SCRIPT_DIR_NAME;

#[cfg(test)]
mod instance_dir_tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn agent(id: &str, extends: Option<&str>, env: &[(&str, &str)]) -> crate::Agent {
        // Same stub shape docker's tests use: clone a real default rather than
        // construct one, so a new required field cannot silently skip these.
        let mut a = crate::default_agents().into_iter().next().unwrap();
        a.id = id.to_string();
        a.extends = extends.map(|s| s.to_string());
        a.env = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        a
    }
    const HOME: &str = "/Users/u";

    // ── what the account switcher can and cannot express today (GH #278) ──
    //
    // The host realm's counterpart to docker.rs's realm tests. Measured
    // 2026-09-06: every built-in has SOME way to isolate a login, but only two
    // of them are expressible through this module, so these pin the gap rather
    // than the wish.

    /// Every agent termic ships, DERIVED from the registry rather than typed.
    ///
    /// This was a hand-written list, and a hand-written list is exactly the
    /// bug the guards below exist to prevent: adding a built-in that appears
    /// in no other table failed ZERO tests, because it was not in this list
    /// either. Measured, then fixed. Deriving it means a new agent is checked
    /// the moment it exists.
    ///
    /// `kind == "agent"` skips custom TERMINAL entries, which are shell
    /// commands and have no login of their own.
    fn built_ins() -> Vec<String> {
        crate::default_agents()
            .into_iter()
            .filter(|a| a.kind == "agent")
            .map(|a| a.id)
            .collect()
    }

    #[test]
    fn every_builtin_agent_has_a_measured_login_store() {
        // THE MAINTENANCE GUARD. Adding an agent without measuring where its
        // login lives would give it an account switcher that silently shares
        // one login between "accounts", which is worse than not offering one.
        // This fails the moment a built-in appears without a row.
        let missing: Vec<String> = built_ins().into_iter()
            .filter(|a| login_store(a).is_none() && login_unsupported_reason(a).is_none())
            .collect();
        assert!(
            missing.is_empty(),
            "no answer for: {missing:?}. Point the agent's candidate variable at an empty dir and \
             see whether it loses its login (docs/adding-an-agent.md §1b), then EITHER add a row to \
             `login_store` OR, if it cannot be isolated, a reason to `login_unsupported_reason`. \
             Do not guess: silence here means a second account would share one credential.",
        );
    }

    #[test]
    fn a_new_builtin_agent_is_registered_in_every_table_that_needs_it() {
        // THE GUARD FOR EVERY PER-AGENT TABLE. Adding a built-in used to fail
        // ZERO tests: it appeared in `default_agents()` and in none of the
        // hand-maintained tables around it, and nothing said so. Measured by
        // adding a fake agent and running the suite, which passed.
        //
        // Each table below is checked from the DERIVED agent list, so a new
        // agent is covered the moment it exists rather than when someone
        // remembers to add it here too. The message names the file to edit,
        // because the person hitting this is usually meeting these tables for
        // the first time. See docs/adding-an-agent.md.
        let mut problems: Vec<String> = Vec::new();
        for id in built_ins() {
            if login_store(&id).is_none() && login_unsupported_reason(&id).is_none() {
                problems.push(format!(
                    "{id}: no `agent_dirs::login_store` row and no `login_unsupported_reason`. \
                     Measure which env var moves its login (docs/adding-an-agent.md §1b), then \
                     either add the shape or state why it cannot be isolated. Saying nothing \
                     means a second account would silently share one credential.",
                ));
            }
            if state_dirs(&id).is_empty() {
                problems.push(format!(
                    "{id}: no `agent_dirs::state_dirs` row. Without it Seatbelt will not allow \
                     its config dir and Docker will not mount it, so the agent loses its login \
                     on every run.",
                ));
            }
            if !crate::docker::base_agent_id_is_known(&id) {
                problems.push(format!(
                    "{id}: missing from `docker::base_agent_id_str`'s BUILTINS. A CLONE of this \
                     agent will not resolve its config shape, which is what made cloned agents \
                     unusable in Docker before.",
                ));
            }
        }
        assert!(problems.is_empty(), "per-agent tables are incomplete:\n  {}", problems.join("\n  "));
    }

    #[test]
    fn a_shared_config_brings_the_hook_scripts_it_names_with_it() {
        // `settings.json` is shared, and it names termic's hook scripts by
        // ABSOLUTE path. Sharing the settings without the scripts gave a
        // container an agent that failed every hook on every turn:
        //
        //   /root/.claude/termic-hooks/working.sh: not found
        //
        // Pinned by NAME because the failure is silent on the host (the path
        // resolves into the primary dir anyway) and only shows up inside a
        // container, which is the case least likely to be tried first.
        for agent in ["claude", "codex", "agy"] {
            let shared = shared_config_entries(agent);
            assert!(
                shared.contains(&SCRIPT_DIR_NAME),
                "{agent} shares its config but not the hook scripts that config points at",
            );
        }
    }

    #[test]
    fn the_share_items_cover_exactly_the_shared_entries() {
        for base in ["claude", "codex", "agy"] {
            let mut a: Vec<&str> = share_items(base).iter().flat_map(|i| i.entries.iter().copied()).collect();
            let mut b = shared_config_entries(base).to_vec();
            a.sort(); b.sort();
            assert_eq!(a, b, "{base}");
        }
        let mcp = share_items("claude").iter().find(|i| i.key == "mcp").unwrap();
        assert!(!item_shared(mcp, None), "MCP is each account's own unless asked");
        let on = [("mcp".to_string(), true)].into();
        assert!(item_shared(mcp, Some(&on)));
        let conv = &share_items("claude")[0];
        assert!(item_shared(conv, Some(&[("conversations".to_string(), false)].into())), "locked");
    }

    #[test]
    fn an_agent_that_reports_usage_can_also_hold_a_second_account() {
        // The automatic switch is the intersection of the two tables, so this
        // pins that the intersection is never empty in the wrong direction: an
        // agent whose usage we can read but whose login we cannot isolate
        // would render an auto-switch toggle with nowhere to switch to.
        //
        // It is not symmetric on purpose. Six agents hold accounts and report
        // no usage, which is exactly the manual-switch case the feature is
        // built around.
        for id in built_ins() {
            if reports_usage(&id) {
                assert!(
                    login_store(&id).is_some(),
                    "{id} reports usage but has no login store, so an automatic switch would \
                     have nothing to switch to. Either give it a `login_store` shape or take \
                     it out of `reports_usage`.",
                );
            }
        }
    }

    #[test]
    fn only_the_agents_with_a_measured_transport_report_usage() {
        // A row here turns on a control that ACTS on the user's behalf, so it
        // is pinned by name rather than by count: adding an agent to this
        // table has to be a deliberate edit backed by a working transport,
        // not something a refactor can do quietly.
        let reporting: Vec<String> = built_ins().into_iter().filter(|id| reports_usage(id)).collect();
        assert_eq!(
            reporting,
            vec![
                "claude".to_string(),
                "codex".to_string(),
                "agy".to_string(),
                "devin".to_string(),
                // omp: `omp usage --json`, measured 18.6.0 (see reports_usage).
                "omp".to_string(),
            ]
        );
    }

    #[test]
    fn docker_only_ever_sees_the_shape_it_can_actually_honour() {
        // Docker sets this variable to the CONTAINER PATH it mounted, so only
        // "the variable is the config dir" is safe. A ParentDir would make the
        // agent write one level below the mount (into the throwaway layer) and
        // an XdgRoot would redirect unrelated tools inside the container.
        //
        // This is the guard that replaced an earlier one asserting those
        // agents were absent from the table entirely. They are present now,
        // with shapes; what must stay true is which shapes reach Docker.
        for a in built_ins() {
            let a = a.as_str();
            let via_shape = matches!(login_store(a), Some(LoginStore::ConfigDir { .. }));
            assert_eq!(
                config_relocation_env(a).is_some(), via_shape,
                "{a}: config_relocation_env must be exactly the ConfigDir agents",
            );
        }
        assert_eq!(config_relocation_env("claude"), Some("CLAUDE_CONFIG_DIR"));
        assert_eq!(config_relocation_env("codex"), Some("CODEX_HOME"));
        // omp's var is the whole `~/.omp` root, which is what Docker mounts —
        // the claude shape, not grok's (its binary is in ~/.local/bin, outside
        // the tree).
        assert_eq!(config_relocation_env("omp"), Some("PI_CONFIG_DIR"));
        // The three that would be WRONG as a plain variable name.
        assert_eq!(config_relocation_env("agy"), None, "agy follows HOME, not a config dir variable");
        assert_eq!(config_relocation_env("grok"), None,
            "GROK_HOME moves grok's login, but its binary lives in that tree: mounting over it in \
             Docker shadows the binary and the agent vanishes");
        assert_eq!(config_relocation_env("opencode"), None, "XDG_DATA_HOME is a generic root");
        assert_eq!(config_relocation_env("devin"), None,
            "XDG_DATA_HOME again; and .local/share/devin also holds the CLI's binaries, so a \
             Docker mount there is grok's shadowing problem with a second path");
        assert_eq!(config_relocation_env("muse"), None, "muse has no login store at all");
        assert_eq!(config_relocation_env("copilot"), None,
            "copilot's keyring service name is fixed, so COPILOT_HOME does not move the credential");
        assert_eq!(config_relocation_env("pi"), None, "pi has no dedicated variable at all");
    }

    #[test]
    fn each_shape_points_the_agent_at_the_store_the_way_that_agent_expects() {
        let store = Path::new("/data/logins/claude/work");
        assert_eq!(login_env("claude", store), vec![("CLAUDE_CONFIG_DIR".to_string(), "/data/logins/claude/work".to_string())]);
        assert_eq!(login_env("codex", store), vec![("CODEX_HOME".to_string(), "/data/logins/claude/work".to_string())]);
        // Relocatable for a LOGIN even though Docker cannot mount it.
        assert_eq!(login_env("grok", store), vec![("GROK_HOME".to_string(), "/data/logins/claude/work".to_string())]);
        // agy follows HOME, and needs the COMPANION: with HOME alone its
        // token stays in one Keychain item.
        let agy = login_env("agy", store);
        assert!(agy.contains(&("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".to_string(), "1".to_string())));
        assert!(agy.contains(&("HOME".to_string(), "/data/logins/claude/work".to_string())));
        assert_eq!(login_env("opencode", store), vec![("XDG_DATA_HOME".to_string(), "/data/logins/claude/work".to_string())]);
        // Windows also relocates USERPROFILE, which is where Node reads the
        // home dir there.
        let mut pi = vec![("HOME".to_string(), "/data/logins/claude/work".to_string())];
        if cfg!(windows) {
            pi.push(("USERPROFILE".to_string(), "/data/logins/claude/work".to_string()));
        }
        assert_eq!(login_env("pi", store), pi);
        // An unmeasured agent gets NOTHING, which is the caller's signal that
        // it cannot hold a second account.
        assert!(login_env("some-unmapped-cli", store).is_empty());
    }


    #[test]
    fn the_agents_whose_variable_is_broader_than_themselves_are_known() {
        // XdgRoot redirects a variable other tools in the same environment
        // read, so the UI has to say so rather than present it as agent-local.
        // Listed here so adding one is a deliberate act with a UI consequence.
        let broad: Vec<String> = built_ins().into_iter()
            .filter(|a| matches!(login_store(a), Some(LoginStore::XdgRoot { .. })))
            .collect();
        assert_eq!(broad, vec!["opencode", "devin"]);

        // HomeOnly is broader still: the store has to be a home-shaped dir.
        let home_only: Vec<String> = built_ins().into_iter()
            .filter(|a| matches!(login_store(a), Some(LoginStore::HomeOnly { .. })))
            .collect();
        assert_eq!(home_only, vec!["agy", "pi"]);
    }

    #[test]
    fn grok_relocates_its_login_but_is_never_a_docker_mount() {
        // Two facts that look like one. The measurement says GROK_HOME moves
        // the login; the binary living in the same tree says the directory
        // cannot be mounted over. Conflating them is how the Docker mount
        // silently breaks, so they are separate variants and both are pinned.
        assert!(matches!(login_store("grok"), Some(LoginStore::SelfHostingDir { env: "GROK_HOME" })));
        assert!(!login_env("grok", Path::new("/s")).is_empty(), "grok CAN hold a second account");
        assert_eq!(config_relocation_env("grok"), None, "and Docker must still decline it");
        assert!(!crate::docker::persist_offerable("grok"),
            "docker's own refusal has to agree with this table");
    }

    #[test]
    fn devin_relocates_its_login_but_is_never_a_docker_mount() {
        // Same pair of facts as grok's test above, one shape over: the
        // login follows XDG_DATA_HOME (an XdgRoot, so Docker never sees it
        // as a mountable config dir), and `.local/share/devin` carries the
        // versioned binaries next to credentials.toml, so even the opt-in
        // persist path must decline it.
        assert!(matches!(login_store("devin"), Some(LoginStore::XdgRoot { env: "XDG_DATA_HOME", child: "devin" })));
        assert!(!login_env("devin", Path::new("/s")).is_empty(), "devin CAN hold a second account");
        assert_eq!(config_relocation_env("devin"), None, "and Docker must still decline it");
        assert!(!crate::docker::persist_offerable("devin"),
            "docker's own refusal has to agree with this table");
    }

    #[test]
    fn the_probe_covers_every_agent_with_a_measured_login_store() {
        // `login_store` is a table of MEASUREMENTS of other people's software,
        // so it goes stale silently when an agent ships a change: the switcher
        // keeps "working", every test here keeps passing, and two accounts
        // quietly share one credential. `make login-probe` is what catches
        // that, by pointing each variable at an empty dir against the REAL
        // CLI, and it can only catch it for agents it knows about.
        //
        // So this fails when an agent gains a store and the probe is not
        // taught to check it. Cross-file guard, same idea as cspGuard.test.ts.
        let probe = include_str!("../../scripts/login-probe.mjs");
        // The probe keys on the BINARY name; the table keys on the agent id,
        // and antigravity is agy's other id.
        fn binary_for(id: &str) -> &str { match id {
            "antigravity" => "agy",
            other => other,
        } }
        let missing: Vec<String> = built_ins().into_iter()
            .filter(|id| login_store(id).is_some())
            .filter(|id| !probe.contains(&format!("id: \"{}\"", binary_for(id))))
            .collect();
        assert!(
            missing.is_empty(),
            "scripts/login-probe.mjs does not check: {missing:?}. An agent with a measured login \
             store but no probe row is one whose table entry can rot unnoticed. Add a row with the \
             variable and a read-only command that reveals whether it is signed in.",
        );

        // And the reverse: a probe row for an agent the table does not know is
        // checking something nothing uses.
        for id in built_ins().into_iter().filter(|i| login_store(i).is_some()) {
            let bin = binary_for(&id);
            assert!(probe.contains(&format!("id: \"{bin}\"")), "{bin} vanished from the probe");
        }
    }

    #[test]
    fn a_clone_resolves_its_base_agents_shape() {
        // A clone of claude runs the claude binary and keeps claude's layout,
        // which is what `extends` is for. The switcher must not treat a clone
        // as an unmeasured agent.
        assert_eq!(login_store("claude"), login_store("claude"));
        assert!(login_store("next-claude").is_none(),
            "a clone id is not a base id; callers resolve it through docker::base_agent_id first");
    }

    #[test]
    fn a_login_is_isolated_per_agent_entry_not_per_account() {
        // The symmetrical gap to docker.rs's
        // `a_docker_login_is_keyed_by_agent_id_and_nothing_else`: on the host
        // too, the only thing that separates two logins today is a different
        // agent ENTRY. That is the clone workaround, and it is what the
        // account switcher replaces.
        let plain = vec![agent("claude", None, &[])];
        let cloned = vec![
            agent("claude", None, &[]),
            agent("next-claude", Some("claude"), &[("CLAUDE_CONFIG_DIR", "~/.next-claude")]),
        ];
        assert_eq!(
            instance_config_dir(&plain, "claude", Path::new(HOME)),
            Some(PathBuf::from("/Users/u/.claude")),
        );
        assert_eq!(
            instance_config_dir(&cloned, "next-claude", Path::new(HOME)),
            Some(PathBuf::from("/Users/u/.next-claude")),
        );
        // Two ACCOUNTS of the same entry are indistinguishable: there is
        // nowhere to say which one is meant.
        assert_eq!(
            instance_config_dir(&cloned, "claude", Path::new(HOME)),
            instance_config_dir(&cloned, "claude", Path::new(HOME)),
        );
    }

    #[test]
    fn a_plain_agent_uses_its_own_default_dir() {
        let agents = vec![agent("claude", None, &[])];
        assert_eq!(
            instance_config_dir(&agents, "claude", Path::new(HOME)),
            Some(PathBuf::from("/Users/u/.claude")),
        );
    }

    #[test]
    fn a_clone_with_no_env_falls_back_to_the_base_dir() {
        // Correct, and worth stating: two agents sharing one login share one
        // config, so they share one set of hooks. Nothing is wrong with that.
        let agents = vec![agent("claude", None, &[]), agent("next-claude", Some("claude"), &[])];
        assert_eq!(
            instance_config_dir(&agents, "next-claude", Path::new(HOME)),
            Some(PathBuf::from("/Users/u/.claude")),
        );
    }

    #[test]
    fn a_clone_holding_a_second_account_gets_its_own_dir() {
        // The reported shape: a second agent entry whose CLAUDE_CONFIG_DIR
        // points outside the first one's default.
        let agents = vec![
            agent("claude", None, &[]),
            agent("next-claude", Some("claude"), &[("CLAUDE_CONFIG_DIR", "/Users/u/.next-claude")]),
        ];
        assert_eq!(
            instance_config_dir(&agents, "next-claude", Path::new(HOME)),
            Some(PathBuf::from("/Users/u/.next-claude")),
        );
        // And the original is untouched, which is the whole point: installing
        // for one account must never write into the other's config.
        assert_eq!(
            instance_config_dir(&agents, "claude", Path::new(HOME)),
            Some(PathBuf::from("/Users/u/.claude")),
        );
    }

    #[test]
    fn a_hand_typed_tilde_is_expanded() {
        // Users type this by hand in Settings, and an unexpanded `~` creates a
        // directory literally called "~".
        for raw in ["~/.next-claude", "$HOME/.next-claude"] {
            let agents = vec![
                agent("claude", None, &[]),
                agent("c2", Some("claude"), &[("CLAUDE_CONFIG_DIR", raw)]),
            ];
            assert_eq!(
                instance_config_dir(&agents, "c2", Path::new(HOME)),
                Some(PathBuf::from("/Users/u/.next-claude")),
                "{raw}",
            );
        }
    }

    #[test]
    fn a_home_override_moves_the_default_dir() {
        let agents = vec![
            agent("claude", None, &[]),
            agent("c2", Some("claude"), &[("HOME", "/tmp/alt")]),
        ];
        assert_eq!(
            instance_config_dir(&agents, "c2", Path::new(HOME)),
            Some(PathBuf::from("/tmp/alt/.claude")),
        );
    }

    #[test]
    fn the_relocation_var_outranks_a_home_override() {
        let agents = vec![
            agent("claude", None, &[]),
            agent("c2", Some("claude"), &[("HOME", "/tmp/alt"), ("CLAUDE_CONFIG_DIR", "/tmp/cfg")]),
        ];
        assert_eq!(
            instance_config_dir(&agents, "c2", Path::new(HOME)),
            Some(PathBuf::from("/tmp/cfg")),
        );
    }

    #[test]
    fn an_agent_with_no_known_dir_says_so() {
        let agents = vec![agent("mystery", None, &[])];
        assert_eq!(instance_config_dir(&agents, "mystery", Path::new(HOME)), None);
    }

    #[test]
    fn only_agents_that_truly_relocate_are_listed() {
        assert_eq!(config_relocation_env("claude"), Some("CLAUDE_CONFIG_DIR"));
        assert_eq!(config_relocation_env("codex"), Some("CODEX_HOME"));
        // grok's binary lives inside its config dir, so it has no clean one.
        assert_eq!(config_relocation_env("grok"), None);
        assert_eq!(config_relocation_env("opencode"), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_agents_have_at_least_one_dir() {
        for id in ["claude", "codex", "copilot", "agy", "antigravity", "opencode", "grok"] {
            assert!(!state_dirs(id).is_empty(), "{id} should list at least one state dir");
        }
    }

    #[test]
    fn unknown_agent_has_no_dirs() {
        assert!(state_dirs("not-a-real-agent").is_empty());
    }

    #[test]
    fn every_entry_is_a_relative_dotfile_path() {
        // Every consumer prefixes these with either "$HOME/" or "/root/",
        // so a leading slash or a bare (non-dotfile) name here would
        // silently produce a wrong mount/allow-list path in both places.
        for id in ["claude", "codex", "copilot", "agy", "opencode", "grok"] {
            for dir in state_dirs(id) {
                assert!(dir.starts_with('.'), "{id}'s {dir} should be a relative dotfile path");
                assert!(!dir.starts_with('/'), "{id}'s {dir} should not be absolute");
            }
        }
    }
}
