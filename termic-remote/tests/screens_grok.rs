//! Grok Build's screens as a phone reads them (screen::question), rendered
//! at 24x80 from the PTY rings of live grok 1.0.100 / 2.0.9 tasks in a lab
//! project (2026-12). Paths are placeholders. The prompt shapes: rows like
//! "2 (●) Yes, proceed" inside a dialog drawn with a ┃ bar, one unnumbered
//! "(○)" row after the numbered ones, and footers "2/4:select │ Tab:next
//! option" / "Enter:submit". The highlighted row of the ask-user menu is
//! drawn in colour only, so the first is taken; arrows move it (measured:
//! Down+Enter answered "green").

use termic_remote::screen::question;
use termic_remote::wire::Question;

fn q(screen: &[&str]) -> Option<Question> {
    question(&screen.iter().map(|l| l.to_string()).collect::<Vec<_>>())
}

fn labels(q: &Question) -> Vec<&str> {
    q.options.iter().map(|o| o.label.as_str()).collect()
}

fn keys(q: &Question, i: usize) -> Vec<u8> {
    termic_remote::unb64(&q.options[i].keys).unwrap()
}

const GROK_TRUST: &[&str] = &[
    "  ⎇ feature/lab-grok-plain worktree ~/t/agent-lab/lab-grok-plain",
    "",
    "",
    "",
    "                  Do you trust the contents of this directory?",
    "                          /Users/u/agent-lab",
    "",
    "            Grok Build may run or modify contents in this directory,",
    "                             posing security risks.",
    "",
    "                         Yes, proceed                 y",
    "                         No, quit                     n",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "                                                  Grok Build  1.0.100 [stable]",
    "",
    "",
];

const GROK_SIGNIN: &[&str] = &[
    "",
    "   ~/tasks/agent-lab/lab-grok-perm",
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
    "    Select ↑/↓ | Continue Enter | Quit Ctrl+q",
    "",
    "",
];

const GROK_COMMAND: &[&str] = &[
    "",
    "  …k-plain worktree ~/t/… [Click here to Upgrade] 21k / 256k │ [Dashboard]",
    "",
    "",
    "     ❯ Run the shell command `rm -f lab-ok.txt && curl -sI          12:47 PM",
    "       https://example.com | head -1` and tell me its output.",
    "",
    "",
    "",
    "    ◆ Remove lab-ok.txt and print example.com… 12s        14s ⇣21.1k [↓][stop]",
    "",
    "  [Click here to Upgrade]",
    "",
    "  ┃",
    "  ┃  ›  Remove lab-ok.txt and print example.com status",
    "  ┃  │ rm -f lab-ok.txt && curl -sI https://example.com | head -1",
    "  ┃  ←/→ widen/narrow scope",
    "  ┃  2 (●) Yes, proceed",
    "  ┃  3 (○) No, reject (type to add feedback)",
    "  ┃  4 (○) Never allow: rm -f",
    "  ┃    (○) Yes, and don't ask again for anything (always-approve mode)",
    "",
    "  2/4:select  │  Tab:next option  │  ←/→:scope  │  Ctrl+c:cancel",
    "",
];

const GROK_ASK: &[&str] = &[
    "",
    "  …k-plain worktree ~/t/… [Click here to Upgrade] 21k / 256k │ [Dashboard]",
    "",
    "     ❯ Use your ask-the-user tool (a multiple-choice question, not  12:50 PM",
    "",
    "    ◆ Waiting for answers: Which colour: red, green or b…   1.4s ⇣21.5k [stop]",
    "",
    "  Help improve Grok                                         [Opt out] [Opt in]",
    "  Off by default. Opt-in to allow SpaceXSI to retain coding",
    "  data, e.g., prompts, traces, & metrics, for training and",
    "  debugging purposes. Change anytime via settings.",
    "  Read Terms and Privacy Policy.",
    "",
    "  ┃  Which colour: red, green or blue?",
    "  ┃  1 (○) red    Red",
    "  ┃  2 (○) green  Green",
    "  ┃  3 (○) blue   Blue",
    "  ┃  z (○) Type your answer here",
    "  ┃",
    "  ┃  ↑/↓ navigate · y copy                                    Enter:submit",
    "  ┃",
    "",
    "  Tab:next answer  │  Esc:scrollback  │  Shift+x:dismiss",
    "",
];

const GROK_EDIT: &[&str] = &[
    "",
    "  …k-plain worktree ~/t/… [Click here to Upgrade] 21k / 256k │ [Dashboard]",
    "",
    "",
    "     ❯ Add a line `# lab` to the top of calc.py                     12:51 PM",
    "",
    "",
    "",
    "",
    "    ◆ Running Edit `/Users/u/tasks/agent-lab/l… 13s   17s ⇣21.8k [stop]",
    "",
    "  [Click here to Upgrade]",
    "",
    "  ┃",
    "  ┃  ›  Allow Edit to /Users/u/tasks…/calc.py?",
    "  ┃",
    "  ┃  2 (○) Yes, allow edits in lab-grok-plain/ and memory for this session",
    "  ┃  3 (●) Yes",
    "  ┃  4 (○) No, reject (type to add feedback)",
    "  ┃    (○) Yes, and don't ask again for anything (always-approve mode)",
    "  ┃",
    "",
    "  2/4:select  │  Tab:next option  │  Ctrl+c:cancel  │  Esc:scrollback",
    "",
];

const GROK_DENIED: &[&str] = &[
    "",
    "  …k-plain worktree ~/t/… [Click here to Upgrade] 21k / 256k │ [Dashboard]",
    "",
    "",
    "     ❯ Run the shell command `rm -f nothing.tmp && curl -sI         12:48 PM",
    "       https://example.org | head -1` and tell me its output. If",
    "       it is rejected, just say so and stop.",
    "",
    "",
    "     Turn cancelled because a permission was denied in 21s.",
    "",
    "",
    "  Help improve Grok                                         [Opt out] [Opt in]",
    "  Off by default. Opt-in to allow SpaceXSI to retain coding",
    "  data, e.g., prompts, traces, & metrics, for training and",
    "  debugging purposes. Change anytime via settings.",
    "  Read Terms and Privacy Policy.",
    "",
    "  ╭──────────────────────────────────────────────────────────────────────────╮",
    "  │ ❯                                                                        │",
    "  ╰──────────────────────────────────────────────────────── Grok 4.7 (high) ─╯",
    "",
    "  Shift+Tab:mode  │  Ctrl+.:shortcuts",
    "",
];

const GROK_WORKING: &[&str] = &[
    "",
    "  …k-plain worktree ~/t/… [Click here to Upgrade] 21k / 256k │ [Dashboard]",
    "",
    "",
    "     ❯ Write a numbered list of 12 fruits, one per line, each with  12:55 PM",
    "       a short description. No tools.",
    "",
    "                                        ▲",
    "",
    "",
    "    ⠸ Responding… 1.4s                                      3.1s ⇣21.9k [stop]",
    "",
    "  Help improve Grok                                         [Opt out] [Opt in]",
    "  Off by default. Opt-in to allow SpaceXSI to retain coding",
    "  data, e.g., prompts, traces, & metrics, for training and",
    "  debugging purposes. Change anytime via settings.",
    "  Read Terms and Privacy Policy.",
    "",
    "  ╭──────────────────────────────────────────────────────────────────────────╮",
    "  │ ❯                                                                        │",
    "  ╰──────────────────────────────────────────────────────── Grok 4.7 (high) ─╯",
    "",
    "  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+.:shortcuts",
    "",
];

const GROK_DONE_LIST: &[&str] = &[
    "",
    "  …k-plain worktree ~/t/… [Click here to Upgrade] 22k / 256k │ [Dashboard]",
    "",
    "",
    "     ❯ Write a numbered list of 12 fruits, one per line, each with  12:55 PM",
    "       a short description. No tools.",
    "",
    "                                        ▲",
    "",
    "     Worked for 3.9s",
    "",
    "",
    "  Help improve Grok                                         [Opt out] [Opt in]",
    "  Off by default. Opt-in to allow SpaceXSI to retain coding",
    "  data, e.g., prompts, traces, & metrics, for training and",
    "  debugging purposes. Change anytime via settings.",
    "  Read Terms and Privacy Policy.",
    "",
    "  ╭──────────────────────────────────────────────────────────────────────────╮",
    "  │ ❯                                                                        │",
    "  ╰──────────────────────────────────────────────────────── Grok 4.7 (high) ─╯",
    "",
    "  Shift+Tab:mode  │  Ctrl+.:shortcuts",
    "",
];

#[test]
fn a_command_approval_is_a_card_with_grok_options() {
    let q = q(GROK_COMMAND).expect("a question");
    assert_eq!(q.title, "Remove lab-ok.txt and print example.com status");
    assert!(q.body.contains("rm -f lab-ok.txt && curl -sI https://example.com | head -1"), "{}", q.body);
    assert_eq!(labels(&q), [
        "Yes, proceed",
        "No, reject (type to add feedback)",
        "Never allow: rm -f",
        "Yes, and don't ask again for anything (always-approve mode)",
    ]);
    assert!(q.options[0].selected, "(●) is the highlighted row");
    assert_eq!(keys(&q, 0), b"\r");
    assert_eq!(keys(&q, 1), b"\x1b[B\r", "Down+Enter rejected it, live");
}

#[test]
fn an_edit_approval_is_an_edit_card() {
    let q = q(GROK_EDIT).expect("a question");
    assert_eq!(q.kind, "edit");
    assert_eq!(q.title, "Allow Edit to /Users/u/tasks…/calc.py?");
    assert_eq!(labels(&q), [
        "Yes, allow edits in lab-grok-plain/ and memory for this session",
        "Yes",
        "No, reject (type to add feedback)",
        "Yes, and don't ask again for anything (always-approve mode)",
    ]);
    assert!(q.options[1].selected);
    assert_eq!(keys(&q, 0), b"\x1b[A\r");
    assert_eq!(keys(&q, 1), b"\r");
}

#[test]
fn the_ask_user_question_menu_drops_its_description_column() {
    let q = q(GROK_ASK).expect("a question");
    assert_eq!(q.title, "Which colour: red, green or blue?");
    assert_eq!(labels(&q), ["red", "green", "blue"]);
    assert_eq!(keys(&q, 1), b"\x1b[B\r");
}

#[test]
fn screens_that_ask_nothing_are_no_question() {
    for (name, s) in [("denied", GROK_DENIED), ("working", GROK_WORKING), ("done", GROK_DONE_LIST)] {
        assert!(q(s).is_none(), "{name}: {:?}", q(s));
    }
}

/// Known gaps, pinned so a change is noticed. The folder-trust menu has no
/// cursor glyph and no footer (its highlight is colour; y/n are its keys),
/// so it reads as no question and the task as idle. The 2.0.9 sign-in
/// picker needs a browser, which a phone cannot finish.
#[test]
fn trust_and_sign_in_are_not_cards() {
    assert!(q(GROK_TRUST).is_none());
    assert!(q(GROK_SIGNIN).is_none());
}
