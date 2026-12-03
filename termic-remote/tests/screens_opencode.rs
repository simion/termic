//! OpenCode 1.18.32 screens, rendered off a live Termic PTY (80x24) the way
//! the host does for a phone (`screen::render` of the ring's tail), paths
//! sanitized. What `screen::question` must make of each: a card for a
//! prompt that blocks the agent, `None` for everything else.
use termic_remote::screen::question;
use termic_remote::wire::Question;

fn q(lines: &[&str]) -> Option<Question> {
    question(&lines.iter().map(|s| s.to_string()).collect::<Vec<_>>())
}

fn keys(q: &Question) -> Vec<Vec<u8>> {
    q.options.iter().map(|o| termic_remote::unb64(&o.keys).unwrap()).collect()
}

fn labels(q: &Question) -> Vec<&str> {
    q.options.iter().map(|o| o.label.as_str()).collect()
}

const OC_UPDATE_DIALOG: &[&str] = &[
    "",
    "",
    "                                                      ▄",
    "                     █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█",
    "",
    "            Update Available                                     esc",
    "",
    "            A new release v1.19.6 is available. Would you like to",
    "   ┃        update now?",
    "   ┃  Ask",
    "   ┃",
    "   ┃  Buil                                            Skip  Confirm",
    "   ╹▀▀▀▀▀▀                                                            ▀▀▀▀▀▀▀▀",
    "                                                   tab agents  ctrl+p commands",
    "",
    "",
    "",
    "            ● Tip Run /connect to add an AI provider and start coding",
    "",
    "  ~/lab/lab-opencode-plain:       1.18.32",
    "  feature/lab-opencode-plain",
];

const OC_IDLE: &[&str] = &[
    "",
    "",
    "",
    "                                                      ▄",
    "                     █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█",
    "                     █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀",
    "                     ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀",
    "",
    "",
    "   ┃",
    "   ┃  Ask anything… \"What is the tech stack of this project?\"",
    "   ┃",
    "   ┃  Build · Big Pickle OpenCode",
    "   ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "                                                   tab agents  ctrl+p commands",
    "",
    "",
    "",
    "            ● Tip Run /connect to add an AI provider and start coding",
    "",
    "  ~/lab/lab-opencode-plain:       1.18.32",
    "  feature/lab-opencode-plain",
];

const OC_PLAIN_DONE: &[&str] = &[
    "",
    "  ┃",
    "  ┃  What is the capital of France? Answer in one short sentence without",
    "  ┃  using any tools.",
    "  ┃",
    "",
    "     The capital of France is Paris.",
    "",
    "     ▣  Build · Big Pickle · 4.0s",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "  ┃",
    "  ┃",
    "  ┃",
    "  ┃  Build · Big Pickle OpenCode",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "   /Users/me/lab/12.5K (6%ctrl+p",
    "   lab-opencode-plain                                              commands",
];

const OC_PERMISSION: &[&str] = &[
    "",
    "  ┃",
    "  ┃  Run the shell command `echo lab-ok` and tell me its output.",
    "  ┃",
    "",
    "     $ echo lab-ok",
    "",
    "     ▣  Build · Big Pickle",
    "",
    "",
    "",
    "",
    "",
    "",
    "  ┃",
    "  ┃  △ Permission required",
    "  ┃    # Shell command",
    "  ┃",
    "  ┃  $ echo lab-ok",
    "  ┃",
    "  ┃",
    "  ┃   Allow once   Allow always   Reject  ctrl+f fullscreen  ⇆ select  enter con",
    "  ┃",
];

const OC_DENIED_DONE: &[&str] = &[
    "  ┃",
    "",
    "     lab-ok",
    "",
    "     ▣  Build · Big Pickle · 55.4s",
    "",
    "  ┃",
    "  ┃  Run the shell command `echo lab-deny` and tell me its output.",
    "  ┃",
    "",
    "     + Thought: 421ms",
    "",
    "     $ echo lab-deny",
    "",
    "     ▣  Build · Big Pickle",
    "",
    "  ┃",
    "  ┃",
    "  ┃",
    "  ┃  Build · Big Pickle OpenCode",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "   /Users/me/lab/2.7K (6 ctrl+p",
    "   lab-opencode-ask                                               commands",
];

const OC_QUESTION: &[&str] = &[
    "  ┃",
    "  ┃  Use your question tool to ask me \"Which colour: red, green or blue?\"",
    "  ┃  with the three options red, green, blue. Then reply with one sentence",
    "  ┃  that uses my answer.",
    "  ┃",
    "",
    "     → Asked 1 question",
    "",
    "     ▣  Build · Big Pickle",
    "",
    "  ┃",
    "  ┃  Which colour: red, green or blue?",
    "  ┃",
    "  ┃  1. red",
    "  ┃     Pick red",
    "  ┃  2. green",
    "  ┃     Pick green",
    "  ┃  3. blue",
    "  ┃     Pick blue",
    "  ┃  4. Type your own answer",
    "  ┃",
    "  ┃  ↑↓ select  enter submit  esc dismiss",
    "  ┃",
];

const OC_EDIT_PERMISSION: &[&str] = &[
    "",
    "     + Thought: 112ms",
    "",
    "     → Read calc.py",
    "     ← Edit calc.py",
    "",
    "     ▣  Build · Big Pickle",
    "",
    "  ┃",
    "  ┃  △ Permission required",
    "  ┃    → Edit calc.py",
    "  ┃",
    "  ┃  1 + # lab",
    "  ┃  2 +",
    "  ┃  3   def add(a, b):",
    "  ┃  4       return a + b",
    "  ┃",
    "  ┃",
    "  ┃",
    "  ┃",
    "  ┃",
    "  ┃   Allow once   Allow always   Reject  ctrl+f fullscreen  ⇆ select  enter con",
    "  ┃",
];

const OC_EDIT_DONE: &[&str] = &[
    "",
    "     → Read calc.py",
    "",
    "  ┃",
    "  ┃  ← Edit calc.py",
    "  ┃",
    "  ┃    1 + # lab",
    "  ┃    2 +",
    "  ┃    3   def add(a, b):",
    "  ┃    4       return a + b",
    "  ┃",
    "",
    "     Added # lab to the top of calc.py.",
    "",
    "     ▣  Build · Big Pickle · 20.7s",
    "",
    "  ┃",
    "  ┃",
    "  ┃",
    "  ┃  Build · Big Pickle OpenCode",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "   /Users/me/lab/3.2K (7 ctrl+p",
    "   lab-opencode-ask                                               commands",
];

#[test]
fn idle_and_finished_screens_are_not_questions() {
    for (name, s) in [("idle", OC_IDLE), ("plain done", OC_PLAIN_DONE), ("denied done", OC_DENIED_DONE), ("edit done", OC_EDIT_DONE)] {
        assert!(q(s).is_none(), "{name}: {:?}", q(s));
    }
}

/// opencode's own "Update Available ... Skip / Confirm" dialog on launch. It
/// does block the TUI (it swallowed a task's first prompt), but its buttons
/// are a horizontal row whose selection is only a background colour, and
/// "Confirm" would install an update: no card, the phone says "look at the
/// terminal".
#[test]
fn the_update_dialog_is_not_a_card() {
    assert!(q(OC_UPDATE_DIALOG).is_none(), "{:?}", q(OC_UPDATE_DIALOG));
}

/// The question tool: a numbered list with a "enter submit" footer. The
/// cursor is drawn as a background colour only, and starts on 1.
#[test]
#[ignore = "BUG: screen.rs does not know opencode's footer `↑↓ select  enter submit  esc dismiss`; see the report's proposed diff"]
fn the_question_tool_is_a_card() {
    let c = q(OC_QUESTION).expect("a card");
    assert_eq!(c.kind, "menu");
    assert_eq!(c.title, "Which colour: red, green or blue?");
    assert_eq!(labels(&c), ["red", "green", "blue", "Type your own answer"]);
    assert_eq!(keys(&c)[0], b"\r");
    assert_eq!(keys(&c)[1], b"\x1b[B\r", "green, as answered live");
    assert!(c.options[0].selected);
}

/// The permission prompt: `△ Permission required` and a horizontal row
/// `Allow once   Allow always   Reject`, moved with ←/→ (measured: two
/// →s then Enter rejected), the selection only a background colour.
#[test]
#[ignore = "BUG: screen.rs reads only vertical menus; opencode's permission row gives the phone no card"]
fn the_permission_prompt_is_a_card() {
    let c = q(OC_PERMISSION).expect("a card");
    assert_eq!(c.kind, "command");
    assert!(c.body.contains("echo lab-ok"), "{c:?}");
    assert_eq!(labels(&c), ["Allow once", "Allow always", "Reject"]);
    assert_eq!(keys(&c), [b"\r".to_vec(), b"\x1b[C\r".to_vec(), b"\x1b[C\x1b[C\r".to_vec()]);
}

#[test]
#[ignore = "BUG: as the_permission_prompt_is_a_card, for an edit"]
fn the_edit_prompt_is_a_card() {
    let c = q(OC_EDIT_PERMISSION).expect("a card");
    assert_eq!(c.kind, "edit");
    assert!(c.body.contains("+ # lab"), "{c:?}");
    assert_eq!(labels(&c), ["Allow once", "Allow always", "Reject"]);
}
