//! Codex screens as a phone reads them: real prompts from Codex 0.173.0
//! driven through Termic (project agent-lab), the ring replayed by
//! `screen::render` at the PTY's 24x80, paths swapped for /Users/u/lab/...
//! Prompt screens must give the card the phone shows; idle, working and
//! finished screens must give none.

use termic_remote::screen::{activity, question};
use termic_remote::wire::QuestionOption;

fn s(lines: &[&str]) -> Vec<String> {
    lines.iter().map(|l| l.to_string()).collect()
}

fn keys(o: &QuestionOption) -> Vec<u8> {
    termic_remote::unb64(&o.keys).expect("base64 keys")
}

fn labels(q: &termic_remote::wire::Question) -> Vec<&str> {
    q.options.iter().map(|o| o.label.as_str()).collect()
}

/// 0.173's folder access dialog (a worktree inside a git repo). No line
/// ends in '?': the question runs on mid-line.
#[test]
fn folder_access_trust() {
    let screen = s(&[
        "  Folder access",
        "  /Users/u/lab/lab-codex-plain2",
        "",
        "  Note: You’re in a subdirectory of a Git project. Trusting will apply to the",
        "  repository root:",
        "  /Users/u/agent-lab",
        "",
        "  Trust this folder? Codex can read, edit, and run files here, subject to your",
        "  permission settings. Folder settings can run code automatically, even",
        "  without a model request. Continue only if you trust these files. Your trust",
        "  decision will be saved.",
        "",
        "› 1. Trust and continue",
        "  2. Back to Agent Command Center",
        "",
        "  enter continue · esc back",
    ]);
    let q = question(&screen).expect("a question");
    assert_eq!(q.kind, "menu");
    assert_eq!(q.title, "Trust this folder?");
    assert!(q.body.contains("Trusting will apply to the"), "{}", q.body);
    assert_eq!(labels(&q), ["Trust and continue", "Back to Agent Command Center"]);
    assert!(q.options[0].selected);
    assert_eq!(keys(&q.options[0]), b"\r");
    assert_eq!(keys(&q.options[1]), b"\x1b[B\r");
}

const COMMAND: &[&str] = &[
    "  requesting escalated permissions (sandbox_permissions require_escalated) so I",
    "  can approve it.",
    "",
    "",
    "• Running touch lab-ok.txt && echo lab-ok",
    "",
    "",
    "  Would you like to run the following command?",
    "",
    "  Environment: local",
    "",
    "  Reason: May I run the requested command with escalated permissions so it can",
    "  create lab-ok.txt?",
    "",
    "  $ touch lab-ok.txt && echo lab-ok",
    "",
    "",
    "› 1. Yes, proceed (y)",
    "  2. Yes, and don't ask again for commands that start with `touch lab-ok.txt`",
    "     (p)",
    "  3. No, and tell Codex what to do differently (esc)",
    "",
    "  Press enter to confirm or esc to cancel",
];

/// The options of the escalated-command approval read right, keys included.
#[test]
fn command_approval_options() {
    let q = question(&s(COMMAND)).expect("a question");
    assert_eq!(labels(&q), [
        "Yes, proceed",
        "Yes, and don't ask again for commands that start with `touch lab-ok.txt`",
        "No, and tell Codex what to do differently",
    ]);
    assert!(q.options[0].selected);
    assert_eq!(keys(&q.options[0]), b"\r");
    assert_eq!(keys(&q.options[2]), b"\x1b[B\x1b[B\r");
}

/// FAILS on screen.rs as of this writing (kind "menu", empty title and
/// body): 0.173 leaves TWO blank rows between the command and the options,
/// and the dialog scan stops at two blanks before reading anything. Also
/// the Reason wraps at 80 columns, so "create lab-ok.txt?" ends in '?' and
/// must not become the title.
#[test]
fn command_approval_card() {
    let q = question(&s(COMMAND)).expect("a question");
    assert_eq!(q.kind, "command");
    assert_eq!(q.title, "Would you like to run the following command?");
    assert!(q.body.contains("$ touch lab-ok.txt && echo lab-ok"), "{}", q.body);
    assert!(q.body.contains("Reason: May I run the requested command"), "{}", q.body);
}

const EDIT: &[&str] = &[
    "• Explored",
    "  └ Read calc.py",
    "    + Show details",
    "",
    "• Edited calc.py (+1 -0)",
    "    1 +# lab",
    "    + Show details",
    "",
    "",
    "  Would you like to make the following edits?",
    "",
    "  Description: Apply proposed file edits",
    "  Destination:",
    "  /Users/u/lab/lab-codex-edit/calc.p",
    "  y",
    "",
    "",
    "› 1. Yes, proceed (y)",
    "  2. Yes, and don't ask again for these files (a)",
    "  3. No, and tell Codex what to do differently (esc)",
    "",
    "  Press enter to confirm or esc to cancel",
];

#[test]
fn edit_approval_options() {
    let q = question(&s(EDIT)).expect("a question");
    assert_eq!(labels(&q), ["Yes, proceed", "Yes, and don't ask again for these files", "No, and tell Codex what to do differently"]);
    assert_eq!(keys(&q.options[2]), b"\x1b[B\x1b[B\r");
}

/// FAILS on screen.rs as of this writing (kind "menu", empty title): the
/// same two blank rows, and "the following edits" is not read as an edit.
#[test]
fn edit_approval_card() {
    let q = question(&s(EDIT)).expect("a question");
    assert_eq!(q.kind, "edit");
    assert_eq!(q.title, "Would you like to make the following edits?");
    assert!(q.body.contains("calc.p"), "{}", q.body);
}

const ASK: &[&str] = &[
    "  current mode.",
    "",
    "  Worked for 5s • 12:50",
    "",
    "• Model changed to gpt-5.6-luna medium for Plan mode.",
    "",
    "",
    "› Use your request_user_input tool to ask me \"Which colour: red, green or",
    "  blue?\" with the options red, green and blue. Then reply with one sentence",
    "  that uses my answer.",
    "",
    "",
    "",
    "  Question 1/1 (1 unanswered)",
    "  Which colour: red, green or blue?",
    "",
    "  › 1. Red                Choose red.",
    "    2. Green              Choose green.",
    "    3. Blue               Choose blue.",
    "    4. None of the above  Optionally, add details in notes (tab)",
    "",
    "  tab to add notes | enter to submit answer | esc to interrupt",
];

/// request_user_input in Plan mode: the card and its keys (the phone
/// answered Green with them).
#[test]
fn request_user_input_card() {
    let q = question(&s(ASK)).expect("a question");
    assert_eq!(q.kind, "menu");
    assert_eq!(q.title, "Which colour: red, green or blue?");
    assert_eq!(q.options.len(), 4);
    assert!(q.options[0].selected);
    assert_eq!(keys(&q.options[1]), b"\x1b[B\r");
}

/// FAILS on screen.rs as of this writing: each label carries its
/// description column ("Red                Choose red.").
#[test]
fn request_user_input_labels_without_descriptions() {
    let q = question(&s(ASK)).expect("a question");
    assert_eq!(labels(&q), ["Red", "Green", "Blue", "None of the above"]);
}

#[test]
fn finished_turn_is_not_a_question() {
    let screen = s(&[
        "  >_ OpenAI Codex (v0.173.0)",
        "     ~/lab/lab-codex-plain2",
        "",
        "",
        "› In one sentence, what is the capital of France? Do not use any tools.",
        "",
        "",
        "• The capital of France is Paris.",
        "",
        "  Worked for 1s • 12:45",
        "",
        "",
        "› Ask Codex to do anything",
        "",
        "  GPT-5.6-Luna low · ~/lab/lab-codex-plain2",
        "  · State France's capital",
        "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view",
    ]);
    assert!(question(&screen).is_none());
}

/// After "No" on an approval the turn is interrupted, back at the input.
#[test]
fn denied_approval_is_not_a_question() {
    let screen = s(&[
        "› Now run touch lab-deny.txt && echo lab-deny, requesting escalated permissions",
        "  so I can approve or deny it.",
        "",
        "",
        "• I’m requesting escalated permission to run the command now.",
        "",
        "✗ You canceled the request to run touch lab-deny.txt && echo lab-deny",
        "",
        "• Exited (status 1) touch lab-deny.txt && echo lab-deny",
        "  └ (no output)",
        "",
        "■ Conversation interrupted - use /feedback if something went wrong",
        "",
        "",
        "› Ask Codex to do anything",
        "",
        "  GPT-5.6-Luna low · ~/lab/lab-codex-perm3",
        "  · Run exactly this shell command: touch lab-ok.txt && echo la…",
        "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view",
    ]);
    assert!(question(&screen).is_none());
}

#[test]
fn working_is_not_a_question() {
    let screen = s(&[
        "  >_ OpenAI Codex (v0.173.0)",
        "     ~/lab/lab-codex-edit",
        "",
        "",
        "› Add a line # lab to the top of calc.py. If the sandbox blocks the write,",
        "  request escalated permissions so I can approve it.",
        "",
        "",
        "• Working (0s • esc to interrupt)",
        "",
        "",
        "› Ask Codex to do anything",
        "",
        "  GPT-5.6-Luna low · ~/lab/lab-codex-edit",
        "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view",
    ]);
    assert!(question(&screen).is_none());
    assert_eq!(activity(&screen).as_deref(), Some("Working"));
}

/// Where a first prompt typed into the folder access dialog lands Codex
/// ('n' there is "Back"): a task list with a '›' cursor and a key footer.
/// Not a question the phone could answer.
#[test]
fn agent_command_center_is_not_a_question() {
    let screen = s(&[
        "  Agent command center  Group: Project  g",
        "   All 3   Needs you 0   Working 0   Ready 0   Inactive 3",
        "  ────────────────────────────────────────────────────────────────────────────",
        "      Tasks                                            Status         Updated",
        "  ~/lab  3",
        "    ○ Reply with a greeting                           Inactive        2d ago",
        "    ● Summarise the readme                            Inactive        1h ago",
        "  › ○ Generate 150 numbered lines                     Inactive        1h ago",
        "",
        "  ? help  ↑/↓ move  enter open  n new",
    ]);
    assert!(question(&screen).is_none());
}
