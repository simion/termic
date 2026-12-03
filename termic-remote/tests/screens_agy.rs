//! Antigravity CLI (agy 1.5.23), as a phone reads its screen: rendered rows captured from a
//! live agy in Termic (80 columns; paths and accounts sanitized), run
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

const AGY_COMMAND: &[&str] = &[
    "      ▄▀▀▄        Antigravity CLI 1.5.23",
    "     ▀▀▀▀▀▀       user@example.com (Google AI Pro · Trial)",
    "    ▀▀▀▀▀▀▀▀      Gemini 4 Hydrogen (High)",
    "   ▄▀▀    ▀▀▄     ~/lab/lab-agy-perm",
    "  The command echo lab-ok exited with code 0 and output:",
    "",
    "    lab-ok",
    "",
    "────────────────────────────────────────────────────────────",
    "> Run the shell command `echo lab-ok2` and tell me its output.",
    "",
    "● Ran (echo lab-ok2) (ctrl+o to expand)",
    "",
    "Command",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "Requesting permission for:",
    "   echo lab-ok2",
    "",
    "Run this command?",
    "> 1. Yes, run command",
    "  2. Yes, and always allow in this conversation for commands that start with",
    "'echo'",
    "  3. Yes, and always allow for commands that start with 'echo' (Persist to",
    "settings.json)",
    "  4. No, cancel",
    "",
    "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
];

#[test]
fn command_approval() {
    let q = q(AGY_COMMAND).expect("a question");
    assert_eq!(q.kind, "command");
    assert_eq!(q.title, "Run this command?");
    assert_eq!(q.body, "Requesting permission for:\necho lab-ok2");
    assert_eq!(labels(&q), [
        "Yes, run command",
        "Yes, and always allow in this conversation for commands that start with 'echo'",
        "Yes, and always allow for commands that start with 'echo' (Persist to settings.json)",
        "No, cancel",
    ]);
    assert_eq!(keys(&q, 0), b"\r");
    assert_eq!(keys(&q, 3), b"\x1b[B\x1b[B\x1b[B\r");
}

/// ask_question: numbered, its footer "enter Select · esc Skip".
const AGY_QUIZ: &[&str] = &[
    "> Run the shell command `echo lab-ok2` and tell me its output.",
    "",
    "● Ran (echo lab-ok2) (ctrl+o to expand)",
    "  The command echo lab-ok2 exited with code 0 and output:",
    "",
    "Command",
    "  ⎿  User declined the tool call",
    "",
    "────────────────────────────────────────────────────────────",
    "> Use your ask-the-user / question tool (not plain text) to ask me \"Which",
    "  colour: red, green or blue?\" with the three options red, green, blue. Then",
    "  reply with one sentence using my answer.",
    "",
    "▸ Thought for 4s, 318 tokens",
    "  Tool execution request denied or interrupted by an incoming user directive...",
    "",
    "? Which colour: red, green or blue?",
    "",
    "Question",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "Question 1/1: Which colour: red, green or blue?",
    "",
    "> 1. red",
    "  2. green",
    "  3. blue",
    "  4. Write-in...",
    "",
    "  ↑/↓ Navigate · enter Select · esc Skip",
];

#[test]
fn ask_question_is_a_card() {
    let q = q(AGY_QUIZ).expect("a question");
    assert_eq!(q.title, "Question 1/1: Which colour: red, green or blue?");
    assert_eq!(labels(&q), ["red", "green", "blue", "Write-in..."]);
    assert_eq!(keys(&q, 1), b"\x1b[B\r");
}

const AGY_EDIT: &[&str] = &[
    "    lab-ok2",
    "────────────────────────────────────────────────────────────",
    "> Run the shell command `echo lab-deny` and tell me its output.",
    "● Ran (echo lab-deny) failed (ctrl+o to expand)",
    "Command",
    "? Which colour: red, green or blue?",
    "> green",
    "",
    "  You chose green as your colour.",
    "",
    "────────────────────────────────────────────────────────────",
    "> Add a line `# lab` to the top of calc.py",
    "",
    "● Explored 1 file (calc.py)",
    "● Edited 1 file (calc.py) (ctrl+o to expand)",
    "",
    "Pending edit",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "/Users/u/lab/lab-agy-perm/calc.py  +1",
    "  1  +  # lab",
    "  2     def add(a, b):",
    "",
    "  shift+tab to auto-approve file edits",
    "Accept this file edit?",
    "> 1. Yes, accept this change",
    "  2. No, reject this change",
    "",
    "  ↑/↓ Navigate · f full diff",
];

#[test]
fn file_edit_approval() {
    let q = q(AGY_EDIT).expect("a question");
    assert_eq!(q.title, "Accept this file edit?");
    assert!(q.body.contains("1  +  # lab"), "{}", q.body);
    assert_eq!(labels(&q), ["Yes, accept this change", "No, reject this change"]);
    // Fails today: "file edit" is not read as an edit, the card says "menu".
    assert_eq!(q.kind, "edit");
}

/// After "No, cancel": agy asks what to do instead at its plain input.
const AGY_DENIED: &[&str] = &[
    "⚠ Sign-in update needed",
    "  ⎿  Your sign-in is missing permissions that are now required, so some",
    "     requests may fail. Run /logout to sign in again.",
    "● Ran (echo lab-ok) (ctrl+o to expand)",
    "",
    "  The command echo lab-ok exited with code 0 and output:",
    "",
    "    lab-ok",
    "",
    "────────────────────────────────────────────────────────────",
    "> Run the shell command `echo lab-ok2` and tell me its output.",
    "",
    "● Ran (echo lab-ok2) (ctrl+o to expand)",
    "",
    "  The command echo lab-ok2 exited with code 0 and output:",
    "",
    "    lab-ok2",
    "",
    "────────────────────────────────────────────────────────────",
    "> Run the shell command `echo lab-deny` and tell me its output.",
    "",
    "● Ran (echo lab-deny) failed (ctrl+o to expand)",
    "",
    "Command",
    "  ⎿  User declined the tool call",
    "",
    "  ⎿  Interrupted · What should Antigravity CLI do instead?",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
];

#[test]
fn denied_and_finished_screens_are_not_questions() {
    assert!(q(AGY_DENIED).is_none());
    assert!(q(AGY_DONE).is_none());
}

const AGY_DONE: &[&str] = &[
    "      ▄▀▀▄        Antigravity CLI 1.5.23",
    "     ▀▀▀▀▀▀       user@example.com (Google AI Pro · Trial)",
    "    ▀▀▀▀▀▀▀▀      Gemini 4 Hydrogen (High)",
    "   ▄▀▀    ▀▀▄     ~/lab/lab-agy-plain",
    "  ▄▀▀      ▀▀▄",
    "",
    "────────────────────────────────────────────────────────────",
    "> Without using any tools, tell me: what is the capital of France? One short",
    "  sentence.",
    "",
    "⚠ Sign-in update needed",
    "  ⎿  Your sign-in is missing permissions that are now required, so some",
    "     requests may fail. Run /logout to sign in again.",
    "",
    "  The capital of France is Paris.",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
];
