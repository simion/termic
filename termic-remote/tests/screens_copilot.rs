//! GitHub Copilot CLI (1.0.119), as a phone reads its screen: rendered rows captured from a
//! live copilot in Termic (80 columns; paths and accounts sanitized), run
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

const COPILOT_COMMAND: &[&str] = &[
    "  Current   Sessions   Issues   Pull requests   Gists",
    "",
    " lab-ok                                                                        ┃",
    " ▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄ ┃",
    "  ❯ Now run the shell command `python3 -c \"print(1+1)\"` and tell me    12:45   ┃",
    "    its output.                                                                ┃",
    " ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀ ┃",
    " ! Run the requested Python command · awaiting approval                        ┃",
    "                                                                               ┃",
    "╭──────────────────────────────────────────────────────────────────────────────╮",
    "│ Run the requested Python command                                             │",
    "│ ──────────────────────────────────────────────────────────────────────────── │",
    "│ ╭──────────────────────────────────────────────────────────────────────────╮ │",
    "│ │ python3 -c \"print(1+1)\"                                                  │ │",
    "│ ╰──────────────────────────────────────────────────────────────────────────╯ │",
    "│                                                                              │",
    "│ Do you want to run this command?                                             │",
    "│                                                                              │",
    "│ ❯ 1. Yes                                                                     │",
    "│   2. Yes, and don't ask again for `python3` in this repo (~/lab)  │",
    "│   3. No, and tell Copilot what to do differently (Esc to stop)               │",
    "│                                                                              │",
    "│ ↑/↓ to navigate · enter to select · esc to cancel                            │",
    "╰──────────────────────────────────────────────────────────────────────────────╯",
];

#[test]
fn command_approval_card_carries_the_command() {
    let q = q(COPILOT_COMMAND).expect("a question");
    assert_eq!(q.kind, "command");
    assert_eq!(q.title, "Do you want to run this command?");
    assert_eq!(q.options.len(), 3);
    assert_eq!(q.options[0].label, "Yes");
    assert!(q.options[2].label.starts_with("No, and tell Copilot what to do differently"), "{}", q.options[2].label);
    assert_eq!(keys(&q, 2), b"\x1b[B\x1b[B\r");
    // Fails today: the inner box's bottom edge reads as the dialog's end, so
    // the body is empty and two different commands get the SAME question id
    // (measured: print(1+1) and print(3*3) both 790c7357960955f9), which
    // defeats the stale-answer guard.
    assert!(q.body.contains("python3 -c \"print(1+1)\""), "{:?}", q.body);
}

#[test]
fn two_commands_are_two_questions() {
    let a = q(COPILOT_COMMAND).unwrap();
    let other: Vec<String> = COPILOT_COMMAND.iter().map(|l| l.replace("print(1+1)", "print(3*3)")).collect();
    let b = question(&other).unwrap();
    assert_ne!(a.id, b.id);
}

const COPILOT_EDIT: &[&str] = &[
    "  Current   Sessions   Issues   Pull requests   Gists",
    "",
    "                                                                               ┃",
    "╭──────────────────────────────────────────────────────────────────────────────╮",
    "│ Update file                                                                  │",
    "│ ──────────────────────────────────────────────────────────────────────────── │",
    "│ calc.py +1 -0                                                                │",
    "│ /Users/u/lab/lab-copilot-perm      │",
    "│                                                                              │",
    "│ 1 +   # lab                                                                  │",
    "│ 2     def add(a, b):                                                         │",
    "│ 3         return a + b                                                       │",
    "│ 4                                                                            │",
    "│                                                                              │",
    "│ Do you want to update /Users/u/lab │",
    "│ /lab-copilot-perm/calc.py?                                                   │",
    "│                                                                              │",
    "│ ❯ 1. Yes                                                                     │",
    "│   2. Yes, and don't ask again for file operations when in this repo          │",
    "│   (~/lab)                                                         │",
    "│   3. No, and tell Copilot what to do differently (Esc to stop)               │",
    "│                                                                              │",
    "│ ↑/↓ to navigate · enter to select · esc to cancel                            │",
    "╰──────────────────────────────────────────────────────────────────────────────╯",
];

#[test]
fn edit_approval_titles_the_whole_wrapped_question() {
    let q = q(COPILOT_EDIT).expect("a question");
    assert_eq!(labels(&q)[0], "Yes");
    assert_eq!(q.options.len(), 3);
    assert!(q.body.contains("# lab") && q.body.contains("def add(a, b):"), "{}", q.body);
    // Fails today: the title is only the wrapped tail "/lab-copilot-perm/calc.py?".
    assert_eq!(q.title, "Do you want to update /Users/u/lab/lab-copilot-perm/calc.py?");
    assert_eq!(q.kind, "edit");
}

const COPILOT_TRUST: &[&str] = &[
    "  Current   Sessions   Issues   Pull requests   Gists",
    "",
    "                                                                               ┃",
    "╭──────────────────────────────────────────────────────────────────────────────╮",
    "│ Confirm folder trust                                                         │",
    "│ ──────────────────────────────────────────────────────────────────────────── │",
    "│ ╭──────────────────────────────────────────────────────────────────────────╮ │",
    "│ │ /Users/u/lab/lab-copilot-perm  │ │",
    "│ ╰──────────────────────────────────────────────────────────────────────────╯ │",
    "│                                                                              │",
    "│ Copilot can read files in this folder and, with your permission, edit them   │",
    "│ or run code and shell commands. It will remember your permissions for the    │",
    "│ rest of this session.                                                        │",
    "│                                                                              │",
    "│ Git commands run in this folder may use configuration from the enclosing     │",
    "│ repository and execute programs configured by that repository.               │",
    "│                                                                              │",
    "│ Do you trust the files in this folder?                                       │",
    "│                                                                              │",
    "│ ❯ 1. Yes                                                                     │",
    "│   2. Yes, and remember this folder for future sessions                       │",
    "│                                                                              │",
    "│ ↑/↓ to navigate · pgup/pgdn to scroll · enter to select · esc to cancel      │",
    "╰──────────────────────────────────────────────────────────────────────────────╯",
];

#[test]
fn folder_trust_is_a_menu() {
    let q = q(COPILOT_TRUST).expect("a question");
    assert_eq!(q.title, "Do you trust the files in this folder?");
    assert_eq!(labels(&q), ["Yes", "Yes, and remember this folder for future sessions"]);
    // Fails today: "run code and shell commands" in the explanation made it
    // a "command" card.
    assert_eq!(q.kind, "menu");
}

/// ask_user: unnumbered, ❯ on the first choice, its own footer.
const COPILOT_ASK: &[&str] = &[
    "  Current   Sessions   Issues   Pull requests   Gists",
    "",
    " ● Run the requested Python multiplication command · failed                    ┃",
    "                                                                               ┃",
    " ● Operation cancelled by user                                                 ┃",
    " ▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄ ┃",
    "  ❯ Use your ask-the-user / question tool (not plain text) to ask me   12:49   ┃",
    "    \"Which colour: red, green or blue?\" with the three options red,            ┃",
    "    green, blue. Then reply with one sentence using my answer.                 ┃",
    " ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀ ┃",
    " ○ Asking user Which colour: red, green or blue?                           31s ┃",
    "                                                                               ┃",
    "────────────────────────────────────────────────────────────────────────────────",
    " Copilot needs information.",
    " Which colour: red, green or blue?",
    "",
    " Colour:",
    " ❯ red",
    "   green",
    "   blue",
    "   Other (type your answer)",
    "",
    " ↑/↓ select · enter accept · ctrl+d decline · esc cancel",
    "────────────────────────────────────────────────────────────────────────────────",
];

#[test]
fn ask_user_is_a_card() {
    // Fails today: "enter accept · esc cancel" is not a known footer.
    let q = q(COPILOT_ASK).expect("ask_user is a question");
    assert_eq!(q.title, "Which colour: red, green or blue?");
    assert_eq!(labels(&q), ["red", "green", "blue", "Other (type your answer)"]);
    assert_eq!(keys(&q, 1), b"\x1b[B\r");
}

/// A finished turn after a denied command: no card.
const COPILOT_DONE: &[&str] = &[
    "  Current   Sessions   Issues   Pull requests   Gists",
    "",
    "                                                                               ┃",
    " lab-ok                                                                        ┃",
    " ▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄ ┃",
    "  ❯ Now run the shell command `python3 -c \"print(1+1)\"` and tell me    12:45   ┃",
    "    its output.                                                                ┃",
    " ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀ ┃",
    " ● Run the requested Python command                                            ┃",
    "                                                                               ┃",
    " 2                                                                             ┃",
    " ▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄ ┃",
    "  ❯ Run the shell command `python3 -c \"print(3*3)\"` and tell me its    12:47   ┃",
    "    output.                                                                    ┃",
    " ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀ ┃",
    " ● Run the requested Python multiplication command · failed                    ┃",
    "                                                                               ┃",
    " ● Operation cancelled by user                                                 ┃",
    "                                                                               ┃",
    " ~/.../lab-copilot-perm [⎇ feature/lab-copilot-perm]     Session: 0.29 AIC used",
    "╻▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄",
    "┃",
    "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    " Interactive · Manual Approval · / commands   Copilot Fusion → mai-code-2-flash",
];

#[test]
fn finished_turn_is_not_a_question() {
    assert!(q(COPILOT_DONE).is_none());
}
