//! Claude Code screens as a phone reads them: real prompts from Claude Code
//! v2.1.335 driven through Termic (project agent-lab), the ring replayed by
//! `screen::render` at the PTY's 24x80, paths swapped for /Users/u/lab/...
//! Each prompt screen must give the card the phone shows (kind, title, body,
//! options and the keys they type); idle, working and finished screens must
//! give none, since a false card puts buttons on a phone that type into the
//! agent.

use termic_remote::screen::{activity, attach_quiz, question, quiz_tabs};
use termic_remote::wire::{QuestionOption, QuizChoice, QuizItem};

fn s(lines: &[&str]) -> Vec<String> {
    lines.iter().map(|l| l.to_string()).collect()
}

fn keys(o: &QuestionOption) -> Vec<u8> {
    termic_remote::unb64(&o.keys).expect("base64 keys")
}

fn labels(q: &termic_remote::wire::Question) -> Vec<&str> {
    q.options.iter().map(|o| o.label.as_str()).collect()
}

const TRUST: &[&str] = &[
    "────────────────────────────────────────────────────────────────────────────────",
    " Accessing workspace:",
    "",
    " /Users/u/lab/lab-claude-plain",
    "",
    " Quick safety check: Is this a project you created or one you trust? (Like your",
    " own code, a well-known open source project, or work from your team). If not,",
    " take a moment to review what's in this folder first.",
    "",
    " Claude Code'll be able to read, edit, and execute files here.",
    "",
    " Security guide",
    "",
    " This folder is part of the repository at:",
    " /Users/u/agent-lab",
    " Saying yes trusts that whole repository, including anything added there later,",
    " and its settings can run commands.",
    "",
    " ❯ No, exit",
    "   Yes, I trust this folder and its repository",
    "",
    " Enter to confirm · Esc to cancel",
];

/// v2.1.335's folder trust inside a git repo: unnumbered, "No, exit" first
/// and highlighted. Answered from the phone with "Yes" in the lab.
#[test]
fn folder_trust_in_a_repository() {
    let q = question(&s(TRUST)).expect("a question");
    assert_eq!(q.title, "Is this a project you created or one you trust?");
    assert_eq!(labels(&q), ["No, exit", "Yes, I trust this folder and its repository"]);
    assert!(q.options[0].selected);
    assert_eq!(keys(&q.options[0]), b"\r");
    assert_eq!(keys(&q.options[1]), b"\x1b[B\r");
}

/// FAILS on screen.rs as of this writing (kind "command"): the dialog's
/// prose "its settings can run commands" satisfies the loose
/// `command && run` test. A trust menu is not a command to run.
#[test]
fn folder_trust_is_a_menu_not_a_command() {
    assert_eq!(question(&s(TRUST)).expect("a question").kind, "menu");
}

/// Bash permission prompt in manual mode (`touch lab-ok.txt && echo lab-ok`).
#[test]
fn bash_permission_prompt() {
    let screen = s(&[
        "❯ Run exactly this shell command: touch lab-ok.txt && echo lab-ok and tell me",
        "  its output.",
        "",
        "⏺ Creating lab-ok.txt and printing lab-ok",
        "  ⎿  $ touch lab-ok.txt && echo lab-ok",
        "",
        "────────────────────────────────────────────────────────────────────────────────",
        " Bash command",
        " Tip: auto mode handles these prompts for you — choose \"switch to auto mode\"",
        " below",
        " Create lab-ok.txt and print lab-ok",
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        " touch lab-ok.txt && echo lab-ok",
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. Yes, and always allow access to",
        "      /Users/u/lab/lab-claude-perm",
        "      from this project",
        "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
        "   4. No",
        "",
        " Esc to cancel · Tab to amend",
        "────────────────────────────────────────────────────────────── lab-claude-perm ─",
    ]);
    let q = question(&screen).expect("a question");
    assert_eq!(q.kind, "command");
    assert_eq!(q.title, "Do you want to proceed?");
    assert_eq!(q.body, "touch lab-ok.txt && echo lab-ok");
    assert_eq!(q.options.len(), 4);
    assert_eq!(q.options[0].label, "Yes");
    // Its wrapped tail (the path, "from this project") is dropped like an
    // AskUserQuestion description: the two are drawn alike. Known; the
    // button still answers the right option.
    assert!(q.options[1].label.starts_with("Yes, and always allow access to"), "{}", q.options[1].label);
    assert_eq!(q.options[3].label, "No");
    assert!(q.options[0].selected);
    assert_eq!(keys(&q.options[0]), b"\r");
    assert_eq!(keys(&q.options[3]), b"\x1b[B\x1b[B\x1b[B\r");
}

/// Edit permission prompt: the diff between the dashed rules is the body.
#[test]
fn edit_permission_prompt() {
    let screen = s(&[
        "❯ Add a line # lab to the top of calc.py",
        "",
        "  Read 1 file",
        "",
        "⏺ Update(calc.py)",
        "",
        "────────────────────────────────────────────────────────────────────────────────",
        " Edit file",
        " calc.py",
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        " 1 +# lab",
        " 2  def add(a, b):",
        " 3      return a + b",
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        " Do you want to make this edit to calc.py?",
        " ❯ 1. Yes",
        "   2. Yes, and switch to accept edits (auto-approve file edits and common file",
        "      commands) for this session (shift+tab)",
        "   3. No",
        "",
        " Esc to cancel · Tab to amend",
        "────────────────────────────────────────────────────────────── lab-claude-edit ─",
    ]);
    let q = question(&screen).expect("a question");
    assert_eq!(q.kind, "edit");
    assert_eq!(q.title, "Do you want to make this edit to calc.py?");
    assert_eq!(q.body, "1 +# lab\n2  def add(a, b):\n3      return a + b");
    assert_eq!(q.options.len(), 3);
    assert_eq!(q.options[2].label, "No");
    assert_eq!(keys(&q.options[2]), b"\x1b[B\x1b[B\r");
}

/// AskUserQuestion with one single-select question: a plain menu card (no
/// tab bar, so no quiz), its own "Type something." and "Chat about this".
#[test]
fn ask_user_question_single() {
    let screen = s(&[
        "▝▜██████▀  Opus 5.5 · Claude Ultra",
        " ▝▝   ▝▝   ~/lab/lab-claude-quiz",
        "",
        "",
        "❯ Use your AskUserQuestion tool to ask me \"Which colour: red, green or blue?\"",
        "  with the three options red, green and blue (single select). Then reply with",
        "  one sentence that uses my answer.",
        "────────────────────────────────────────────────────────────────────────────────",
        " ☐ Colour",
        "",
        "Which colour: red, green or blue?",
        "",
        "❯ 1. red",
        "     Red",
        "  2. green",
        "     Green",
        "  3. blue",
        "     Blue",
        "  4. Type something.",
        "────────────────────────────────────────────────────────────────────────────────",
        "  5. Chat about this",
        "",
        "Enter to select · ↑/↓ to navigate · Esc to cancel",
        "────────────────────────────────────────────────────────────── lab-claude-quiz ─",
    ]);
    let q = question(&screen).expect("a question");
    assert_eq!(q.kind, "menu");
    assert_eq!(q.title, "Which colour: red, green or blue?");
    assert_eq!(labels(&q), ["red", "green", "blue", "Type something.", "Chat about this"]);
    assert_eq!(keys(&q.options[1]), b"\x1b[B\r");
    assert!(quiz_tabs(&screen).is_none());
}

fn colour_and_toppings() -> Vec<QuizItem> {
    let choice = |l: &str, d: &str| QuizChoice { label: l.into(), description: d.into(), checked: false };
    vec![
        QuizItem {
            header: "Colour".into(),
            question: "Which colour: red, green or blue?".into(),
            multi: false,
            options: vec![choice("red", "Red"), choice("green", "Green"), choice("blue", "Blue")],
        },
        QuizItem {
            header: "Toppings".into(),
            question: "Which toppings do you want?".into(),
            multi: true,
            options: vec![choice("cheese", "Cheese"), choice("olives", "Olives"), choice("basil", "Basil")],
        },
    ]
}

/// Two questions, the second multi-select: on the first, the quiz carries
/// both (what the phone answered in one go: blue, then cheese + basil).
#[test]
fn ask_user_question_quiz_first_item() {
    let screen = s(&[
        "❯ Use AskUserQuestion ONCE with two questions: (1) header \"Colour\", question",
        "  \"Which colour: red, green or blue?\", options red/green/blue, single select;",
        "  (2) header \"Toppings\", question \"Which toppings do you want?\", options",
        "  cheese/olives/basil, multiSelect true. Then reply with one sentence using",
        "  both answers.",
        "────────────────────────────────────────────────────────────────────────────────",
        "←  ☐ Colour  ☐ Toppings  ✔ Submit  →",
        "",
        "Which colour: red, green or blue?",
        "",
        "❯ 1. red",
        "     Red",
        "  2. green",
        "     Green",
        "  3. blue",
        "     Blue",
        "  4. Type something.",
        "────────────────────────────────────────────────────────────────────────────────",
        "  5. Chat about this",
        "",
        "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
        "────────────────────────────────────────────────────────────── lab-claude-quiz ─",
    ]);
    assert_eq!(quiz_tabs(&screen), Some(vec![(false, "Colour".to_string()), (false, "Toppings".to_string())]));
    let mut q = question(&screen).expect("a question");
    assert_eq!(q.title, "Which colour: red, green or blue?");
    attach_quiz(&mut q, &screen, colour_and_toppings());
    let quiz = q.quiz.expect("the quiz attaches");
    assert_eq!(quiz.cursor, 0);
    assert_eq!(quiz.items.len(), 2);
    assert!(quiz.items[1].multi);
}

/// The bar as Claude Code 2.1.358 draws it: no arrows or boxes, a tick after
/// an answered header.
#[test]
fn ask_user_question_quiz_with_the_plain_tab_bar() {
    let screen = |bar: &str| {
        s(&[
            "❯ Ask me two questions",
            "",
            "──────────────────────────────────────────────────────",
            bar,
            "",
            "  Which colour: red, green or blue?",
            "  ❯ 1. red",
            "       Red",
            "    2. green",
            "       Green",
            "    3. blue",
            "       Blue",
            "    4. Type something else",
            "",
            "  ←/→ to switch · enter to select · esc to cancel",
            "",
            "──────────────────────────────────────────── direct ─",
        ])
    };
    let bar = screen("  Ask  Colour   Toppings   Submit");
    assert_eq!(quiz_tabs(&bar), Some(vec![(false, "Colour".to_string()), (false, "Toppings".to_string())]));
    assert_eq!(quiz_tabs(&screen("  Ask  Colour ✔   Two words   Submit")), Some(vec![(true, "Colour".to_string()), (false, "Two words".to_string())]));
    let mut q = question(&bar).expect("a question");
    assert_eq!(q.title, "Which colour: red, green or blue?");
    attach_quiz(&mut q, &bar, colour_and_toppings());
    assert_eq!(q.quiz.expect("the quiz attaches").items.len(), 2);
    // The same words in an agent's prose, with no rule over them.
    assert_eq!(quiz_tabs(&s(&["Then:", "  Ask  Colour   Submit"])), None);
}

/// The same quiz after the first answer: the multi-select item, its rows
/// "[ ] cheese", and only the items still to answer.
#[test]
fn ask_user_question_quiz_multi_select_item() {
    let screen = s(&[
        "✻ Brewed for 3s · done 12:49 PM",
        "",
        "❯ Ask me the same two questions again with AskUserQuestion, once, same headers",
        "  and options (Toppings multiSelect true).",
        "────────────────────────────────────────────────────────────────────────────────",
        "←  ☒ Colour  ☐ Toppings  ✔ Submit  →",
        "",
        "Which toppings do you want?",
        "",
        "❯ 1. [ ] cheese",
        "         Cheese",
        "  2. [ ] olives",
        "         Olives",
        "  3. [ ] basil",
        "         Basil",
        "  4. [ ] Type something",
        "     Submit",
        "────────────────────────────────────────────────────────────────────────────────",
        "  5. Chat about this",
        "",
        "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
        "────────────────────────────────────────────────────────────── lab-claude-quiz ─",
    ]);
    let mut q = question(&screen).expect("a question");
    assert_eq!(q.title, "Which toppings do you want?");
    assert_eq!(&labels(&q)[..3], ["[ ] cheese", "[ ] olives", "[ ] basil"]);
    attach_quiz(&mut q, &screen, colour_and_toppings());
    let quiz = q.quiz.expect("the quiz attaches");
    assert_eq!(quiz.items.len(), 1);
    assert_eq!(quiz.items[0].header, "Toppings");
    assert!(quiz.items[0].options.iter().all(|o| !o.checked));
}

/// A finished turn at the idle input: no card.
#[test]
fn finished_turn_is_not_a_question() {
    let screen = s(&[
        " ▐▛███▛█   Claude Code v2.1.335",
        "▝▜██████▀  Opus 5.5 · Claude Ultra",
        " ▝▝   ▝▝   ~/lab/lab-claude-plain",
        "",
        "",
        "❯ In one sentence, what is the capital of France? Do not use any tools.",
        "",
        "⏺ The capital of France is Paris.",
        "",
        "✻ Cogitated for 1s · done 12:42 PM",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "───────────────────────────────────────────────────────────── lab-claude-plain ─",
        "❯",
        "────────────────────────────────────────────────────────────────────────────────",
        "",
        "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 3 agents",
    ]);
    assert!(question(&screen).is_none());
}

/// After "No" on a permission prompt: Claude asks what to do instead, in
/// prose, at its input. No card.
#[test]
fn denied_permission_is_not_a_question() {
    let screen = s(&[
        "❯ Run exactly this shell command: touch lab-deny.txt && echo lab-deny and tell",
        "  me its output.",
        "",
        "  Did not run 1 call",
        "  ⎿  $ touch lab-deny.txt && echo lab-deny",
        "  ⎿  Interrupted · What should Claude do instead?",
        "",
        "────────────────────────────────────────────────────────────── lab-claude-perm ─",
        "❯",
        "────────────────────────────────────────────────────────────────────────────────",
        "",
        "  ⏸ manual mode on · ← 3 agents",
    ]);
    assert!(question(&screen).is_none());
}

const WORKING: &[&str] = &[
    " ▐▛███▛█   Claude Code v2.1.335",
    "▝▜██████▀  Opus 5.5 · Claude Ultra",
    " ▝▝   ▝▝   ~/lab/lab-claude-edit",
    "",
    "",
    "❯ Add a line # lab to the top of calc.py",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "✻ Frolicking… (termic: reporting that this turn started… 0/2 · 0s)",
    "                                                            ◐ medium · /effort",
    "────────────────────────────────────────────────────────────── lab-claude-edit ─",
    "❯",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "  ⏸ manual mode on · esc to interrupt · ← 3 agents",
];

#[test]
fn working_is_not_a_question() {
    assert!(question(&s(WORKING)).is_none());
}

/// FAILS on screen.rs as of this writing: v2.1.335 moved "esc to interrupt"
/// into the mode footer, so the phone's activity read
/// "manual mode on · esc to interrupt · ← 3 agents" instead of the spinner.
#[test]
fn working_activity_is_the_spinner_not_the_footer() {
    assert_eq!(activity(&s(WORKING)).as_deref(), Some("Frolicking"));
}
