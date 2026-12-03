//! Devin CLI's screens as a phone reads them (screen::question), rendered
//! at 24x80 from the PTY rings of a live devin 3000.16.11 task in a lab
//! project (2026-12). Paths are placeholders. Its prompts: an unnumbered
//! list under a ❭ cursor, a scope picker after a wide gap ("Allow   ← ◼◼◼◼
//! → Once"), the call it is about right above ("⏺ Running command"), and
//! the footer "↑↓ select · ↵ confirm · esc cancel". Arrows move the cursor
//! (measured: Down,Down+Enter denied the command and picked "blue").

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

const DEVIN_COMMAND: &[&str] = &[
    " Running the command now.",
    "",
    " ✓ echo lab-ok",
    "",
    " Output:",
    "",
    "",
    "   lab-ok",
    "",
    "",
    "❭ Run the shell command `touch lab-ok.txt && echo lab-ok` and tell me its",
    "  output.",
    "",
    " Running the command now.",
    "",
    " ⏺ Running command",
    " └ $ touch lab-ok.txt && echo lab-ok",
    "",
    "❭ Allow       ← ◼◼◼◼ → Once     Exec(touch)",
    "  Bypass mode",
    "  Deny",
    "",
    "↑↓ select · ←→ 1-4 scope · e edit · ↵ confirm · esc cancel",
    "",
];

const DEVIN_ASK: &[&str] = &[
    "  output. If it is denied, just say so and stop.",
    "",
    " Running the command now.",
    "",
    " ✗ touch lab-deny.txt && echo lab-deny · Tool execution was rejected by the user",
    "",
    "❭ Use your ask_user_question tool (a multiple-choice question, not plain text)",
    "  to ask me \"Which colour: red, green or blue?\" with the options red, green and",
    "  blue. Then reply with one sentence that uses my answer.",
    "",
    "── Colour ──────────────────────────────────────────────────────────────────────",
    "  Which colour: red, green or blue?",
    "",
    "  ❭ 1 red",
    "      Choose red.",
    "    2 green",
    "      Choose green.",
    "    3 blue",
    "      Choose blue.",
    "      Other",
    "      type your own",
    "────────────────────────────────────────────────────────────────────────────────",
    "↑↓ select · ↵ confirm · ? help me out · esc cancel",
    "",
];

const DEVIN_EDIT: &[&str] = &[
    " ⏺ Asked user Which colour: red, green or blue?",
    " └ blue",
    "",
    " You chose blue.",
    "",
    "❭ Add a line `# lab` to the top of calc.py",
    "",
    " I’ll locate and update  calc.py .",
    "",
    " ✓ Found files matching **/calc.py",
    " ✓ Read ./calc.py · 2 lines",
    "",
    " ⏺ Editing ./calc.py",
    " │ 1 +  # lab",
    " │ 2    def add(a, b):",
    " └ 3        return a + b",
    "",
    "❭ Allow  Write(~/tasks/agent-lab/lab-devin-perm)",
    "  Accept edits mode",
    "  Bypass mode",
    "  Deny",
    "",
    "↑↓ select · ↵ confirm · esc cancel",
    "",
];

const DEVIN_DENIED: &[&str] = &[
    "",
    " ✓ touch lab-ok.txt && echo lab-ok",
    "",
    " Output:",
    "",
    "",
    "   lab-ok",
    "",
    "",
    " The file  lab-ok.txt  was created.",
    "",
    "❭ Run the shell command `touch lab-deny.txt && echo lab-deny` and tell me its",
    "  output. If it is denied, just say so and stop.",
    "",
    " Running the command now.",
    "",
    " ✗ touch lab-deny.txt && echo lab-deny · Tool execution was rejected by the user",
    "",
    " ⏺ ~/tasks/agent-lab/lab-devin-perm",
    "────────────────────────────────────── Run Shell Command and Report Its Output ─",
    "❭ Ask Devin to build features, fix bugs, or work on your code",
    "────────────────────────────────────────────────────────────────────────────────",
    "SWE-2 High                                       Context: 14k / 262k tokens (5%)",
    "",
];

const DEVIN_WORKING: &[&str] = &[
    "",
    "❭ Add a line `# lab` to the top of calc.py",
    "",
    " I’ll locate and update  calc.py .",
    "",
    " ✓ Found files matching **/calc.py",
    " ✓ Read ./calc.py · 2 lines",
    " ✓ Edited ./calc.py +1",
    "",
    " Added  # lab  to the top of  calc.py .",
    "",
    "❭ Write a numbered list of 12 fruits, one per line, each with a short",
    "  description. No tools.",
    "",
    "   1. Apple — crisp, sweet fruit often eaten fresh.",
    "   2. Banana — soft tropical fruit rich in potassium.",
    "   3. Orange — juicy citrus known for vitamin C.",
    "   4. Strawberry — bright red berry with a sweet-ta",
    "",
    "⠀⡆ Typing · 3s (esc twice to interrupt)",
    "────────────────────────────────────── Run Shell Command and Report Its Output ─",
    "❭ Guide Devin while it works",
    "────────────────────────────────────────────────────────────────────────────────",
    "SWE-2 High                                                ctrl+o to expand edits",
];

const DEVIN_DONE_LIST: &[&str] = &[
    "❭ Write a numbered list of 12 fruits, one per line, each with a short",
    "  description. No tools.",
    "",
    "    1. Apple — crisp, sweet fruit often eaten fresh.",
    "    2. Banana — soft tropical fruit rich in potassium.",
    "    3. Orange — juicy citrus known for vitamin C.",
    "    4. Strawberry — bright red berry with a sweet-tart taste.",
    "    5. Mango — fragrant tropical fruit with smooth flesh.",
    "    6. Pineapple — tangy tropical fruit with juicy yellow flesh.",
    "    7. Grape — small fruit that grows in clusters.",
    "    8. Watermelon — refreshing melon with juicy pink flesh.",
    "    9. Blueberry — tiny berry with a mildly sweet flavor.",
    "   10. Peach — soft, fuzzy fruit with aromatic flesh.",
    "   11. Pear — juicy fruit with a mildly sweet, grainy texture.",
    "   12. Kiwi — small green fruit with bright, tangy flesh.",
    "",
    " ✱ Did you know",
    "   Press opt+↑/opt+↓ to rate a response (thumbs up/down)",
    "",
    " ⏺ ~/tasks/agent-lab/lab-devin-perm",
    "────────────────────────────────────── Run Shell Command and Report Its Output ─",
    "❭ Ask Devin to build features, fix bugs, or work on your code",
    "────────────────────────────────────────────────────────────────────────────────",
    "SWE-2 High                                                ctrl+o to expand edits",
];

const DEVIN_IDLE: &[&str] = &[
    "",
    "⠀⣴⣾⣶⡄⠀⠀⠀⠀",
    "⠀⠛⠿⠟⠻⣶⣾⣶⡄  Devin CLI",
    "⠀⣤⣶⣦⣴⠿⢿⠿⠃  v3000.16.11",
    "⠀⠻⢿⠿⠃⠀⠀⠀⠀",
    "",
    " Cognition Platform (Enterprise)",
    "",
    "❭ In one sentence, what is the capital of France? Do not use any tools.",
    "",
    " Paris.",
    "",
    " ⏺ ~/tasks/agent-lab/lab-devin-plain",
    "───────────────────────────────────── Ask for the capital of France in one se… ─",
    "❭ Ask Devin to build features, fix bugs, or work on your code",
    "────────────────────────────────────────────────────────────────────────────────",
    "SWE-2 High                                       Context: 13k / 262k tokens (5%)",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
];

#[test]
fn a_command_approval_is_a_command_card() {
    let q = q(DEVIN_COMMAND).expect("a question");
    assert_eq!(q.kind, "command");
    assert_eq!(q.title, "Running command");
    assert_eq!(q.body, "$ touch lab-ok.txt && echo lab-ok");
    assert_eq!(labels(&q), ["Allow", "Bypass mode", "Deny"], "the scope picker is no part of a label");
    assert!(q.options[0].selected);
    assert_eq!(keys(&q, 0), b"\r");
    assert_eq!(keys(&q, 2), b"\x1b[B\x1b[B\r");
}

#[test]
fn an_edit_approval_is_an_edit_card_and_its_diff_no_options() {
    let q = q(DEVIN_EDIT).expect("a question");
    assert_eq!(q.kind, "edit");
    assert_eq!(q.title, "Editing ./calc.py");
    assert!(q.body.contains("# lab"), "{}", q.body);
    assert_eq!(labels(&q), ["Allow", "Accept edits mode", "Bypass mode", "Deny"]);
    assert_eq!(keys(&q, 3), b"\x1b[B\x1b[B\x1b[B\r");
}

#[test]
fn ask_user_question_is_a_numbered_menu() {
    let q = q(DEVIN_ASK).expect("a question");
    assert_eq!(q.title, "Which colour: red, green or blue?");
    assert_eq!(labels(&q), ["red", "green", "blue"]);
    assert!(q.options[0].selected);
    assert_eq!(keys(&q, 2), b"\x1b[B\x1b[B\r");
}

/// Devin's input box is drawn with the same ❭ as its menus, and a reply can
/// be a numbered list right under the prompt's echo.
#[test]
fn screens_that_ask_nothing_are_no_question() {
    for (name, s) in [("denied", DEVIN_DENIED), ("working", DEVIN_WORKING), ("done", DEVIN_DONE_LIST), ("idle", DEVIN_IDLE)] {
        assert!(q(s).is_none(), "{name}: {:?}", q(s));
    }
}
