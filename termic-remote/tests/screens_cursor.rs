//! Cursor (cursor-agent 2026.12.02), as a phone reads its screen: rendered rows captured from a
//! live cursor-agent in Termic (80 columns; paths and accounts sanitized), run
//! through `screen::question`. Prompt screens must give the card the phone
//! shows; idle and finished screens must give none.

use termic_remote::screen::question;
use termic_remote::wire::Question;

fn q(rows: &[&str]) -> Option<Question> {
    question(&rows.iter().map(|s| s.to_string()).collect::<Vec<_>>())
}

fn labels(q: &Question) -> Vec<&str> {
    q.options.iter().map(|o| o.label.as_str()).collect()
}

fn keys(q: &Question, k: usize) -> Vec<u8> {
    termic_remote::unb64(&q.options[k].keys).unwrap()
}

/// cursor-agent's first-run trust dialog (2026.12.02): unnumbered, ▶ on
/// the first option, "Enter to select" footer, two blank rows inside the box
/// between the question and the options.
const CURSOR_TRUST: &[&str] = &[
    "  ╭──────────────────────────────────────────────────────────────────────────╮",
    "  │                                                                          │",
    "  │  ⚠ Workspace Trust Required                                              │",
    "  │                                                                          │",
    "  │  Cursor Agent can execute code and access files in this directory.       │",
    "  │                                                                          │",
    "  │  Do you trust the contents of this directory?                            │",
    "  │                                                                          │",
    "  │    /Users/u/lab/lab-cursor-pl                                            │",
    "  │    ain                                                                   │",
    "  │                                                                          │",
    "  │                                                                          │",
    "  │  ▶ [a] Trust this workspace                                              │",
    "  │    [q] Quit                                                              │",
    "  │                                                                          │",
    "  │  Use arrow keys to navigate, Enter to select, or press the key shown     │",
    "  │                                                                          │",
    "  ╰──────────────────────────────────────────────────────────────────────────╯",
];

#[test]
fn trust_dialog_is_a_card_titled_by_its_question() {
    let q = q(CURSOR_TRUST).expect("the trust dialog is a question");
    assert_eq!(labels(&q), ["[a] Trust this workspace", "[q] Quit"]);
    assert!(q.options[0].selected);
    assert_eq!(keys(&q, 0), b"\r");
    // Fails today: two blank rows inside the box end the dialog scan, so
    // the card has no title at all.
    assert_eq!(q.title, "Do you trust the contents of this directory?");
    assert_eq!(q.kind, "menu");
}

/// The command approval: "→" marks the option, no numbers, no footer;
/// every option ends in the key that picks it.
const CURSOR_APPROVAL: &[&str] = &[
    "  Skipped nothing else; only that one-line edit.",
    "",
    "",
    "  Run the shell command `printf lab-arrow` and tell me its output.",
    "",
    "",
    "  $ printf lab-arrow Rejected",
    "",
    "  The command was rejected, so there was no output.",
    "",
    "  Did not retry or bypass the block; only the denial is known.",
    "",
    "",
    "  Run the shell command `printf lab-yes` and tell me its output.",
    "",
    "",
    "  $ printf lab-yes Waiting for approval...",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    " $  printf lab-yes in .",
    "",
    " Run this command?",
    " Not in allowlist: printf",
    "  → Run (once) (y)",
    "    Add Shell(printf) to allowlist? (tab)",
    "    Run Everything (shift+tab)",
    "    Skip & tell the agent what to do instead (esc or n)",
    "",
    "                                                ctrl+r to review changed files",
];

#[test]
fn command_approval_is_a_command_card() {
    // Fails today: '→' is not a marker and there is no confirm footer, so
    // the phone shows "waiting" with no buttons.
    let q = q(CURSOR_APPROVAL).expect("the approval is a question");
    assert_eq!(q.kind, "command");
    assert_eq!(q.title, "Run this command?");
    assert!(q.body.contains("printf lab-yes"), "{}", q.body);
    assert_eq!(labels(&q), ["Run (once)", "Add Shell(printf) to allowlist?", "Run Everything", "Skip & tell the agent what to do instead"]);
    assert!(q.options[0].selected);
    // cursor-agent reads one key per input chunk: "\x1b[B\x1b[B\x1b[B\r" in
    // one write moved its cursor once and confirmed nothing (measured). Each
    // option types its own key instead.
    assert_eq!(keys(&q, 0), b"y");
    assert_eq!(keys(&q, 1), b"\t");
    assert_eq!(keys(&q, 2), b"\x1b[Z");
    assert_eq!(keys(&q, 3), b"n");
}

/// Finished turn at the "→ Add a follow-up" input: not a question.
const CURSOR_IDLE: &[&str] = &[
    "  Run the shell command `echo lab-ok` and tell me its output.",
    "",
    "",
    "  $ echo lab-ok 55s",
    "    lab-ok",
    "",
    "  Output: lab-ok",
    "",
    "  Skipped nothing material; command exited 0.",
    "",
    "",
    "  Run the shell command `printf lab-deny` and tell me its output.",
    "",
    "",
    "  $ printf lab-deny Rejected",
    "",
    "  The command was rejected by the environment, so there was no output.",
    "",
    "  Did not retry or work around the block; risk is I only saw the denial, not",
    "  a real printf result.",
    "",
    "",
    " ▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄",
    "  → Add a follow-up",
    " ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "  Auto · 6.3%",
    "  ~/lab/lab-cursor-plain ·",
    "  feature/lab-cursor-plain",
];

#[test]
fn idle_follow_up_prompt_is_not_a_question() {
    assert!(q(CURSOR_IDLE).is_none());
}

/// What "cursor" launches since cursor-agent updated itself into Grok Build
/// 2.0.9: a sign-in picker. Its footer ("Continue Enter") is not one the
/// parser knows, so it is no card; the phone says "look at the terminal".
const CURSOR_SIGNIN: &[&str] = &[
    "   ~/lab/lab-cursor-perm",
    "",
    "",
    "",
    "                                   Grok Build",
    "                                     v2.0.9",
    "",
    "                             Choose a sign-in method",
    "",
    "                Sign in with Cursor",
    "                For Cursor and unified accounts, and work SSO",
    "",
    "              ▶ Sign in with Grok last used",
    "                For Grok and unified accounts",
    "",
    "                Use a Cursor or xAI API key",
    "                Billed to the account that owns the key",
    "",
    "",
    "",
    "    Select ↑/↓ | Continue Enter | Continue signed out Esc | Quit Ctrl+q",
];

#[test]
fn grok_build_sign_in_picker_is_not_a_card() {
    assert!(q(CURSOR_SIGNIN).is_none());
}
