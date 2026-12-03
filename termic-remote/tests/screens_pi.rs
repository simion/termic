//! pi's screens as a phone reads them (screen::question), rendered at
//! 24x80 from the PTY rings of a live pi 0.85.1 task in a lab project
//! (2026-12). Paths are placeholders. pi asks no permission for its tools
//! (measured: echo and an edit ran straight through), so its one menu is
//! the folder-trust picker it shows in a worktree holding Termic's
//! .agents/skills: a → cursor and "↑↓ navigate  enter select".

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

const PI_TRUST: &[&str] = &[
    "Warning: No project session found with id '76ffc5a8-08b2-4a82-87a4-583e8339dde6'",
    "; creating a new session with that id.",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    " Trust project folder?",
    " /Users/u/tasks/agent-lab/lab-pi-plain",
    "",
    " This allows pi to load .pi settings and resources, install missing project",
    " packages, and execute project extensions.",
    "",
    " → Trust",
    "   Trust parent folder (/Users/u/tasks/agent-lab)",
    "   Trust (this session only)",
    "   Do not trust",
    "   Do not trust (this session only)",
    "",
    " ↑↓ navigate  enter select  escape/ctrl+c cancel",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "",
    "",
    "",
    "",
];

const PI_DONE_EDIT: &[&str] = &[
    "",
    "",
    " Add a line # lab to the top of calc.py",
    "",
    "",
    "",
    " read calc.py",
    "",
    "",
    "",
    " edit calc.py",
    "",
    " +1 # lab",
    "  1 def add(a, b):",
    "  2     return a + b",
    "",
    "",
    " Added # lab to the top of calc.py.",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    "~/tasks/agent-lab/lab-pi-perm (feature/lab-pi-perm) ...",
    "↑5.7k ↓107 R3.1k CH0.0% $0.001 (sub) 0.7%/272k (auto)        gpt-6-luna • medium",
];

const PI_WORKING: &[&str] = &[
    "  1 def add(a, b):",
    "  2     return a + b",
    "",
    "",
    " Added # lab to the top of calc.py.",
    "",
    "",
    " Write a numbered list of 12 fruits, one per line, each with a short",
    " description. No tools.",
    "",
    "",
    " 1. Apple — Crisp and sweet.",
    " 2. Banana — Soft and creamy.",
    " 3. Orange — Juicy and citrusy.",
    " 4. Mango — Sweet and tropical.",
    " 5. Pear — Mild and juicy.",
    " 6. Peach — Fuzzy with tender flesh.",
    " 7. Pineapple — Tangy and tropical",
    "",
    "── ⠇ Working ───────────────────────────────────────────────────────────────────",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    "~/tasks/agent-lab/lab-pi-perm (feature/lab-pi-perm) ...",
    "↑5.7k ↓107 R3.1k CH0.0% $0.001 (sub) 0.7%/272k (auto)        gpt-6-luna • medium",
];

const PI_DONE_LIST: &[&str] = &[
    "",
    "",
    " Write a numbered list of 12 fruits, one per line, each with a short",
    " description. No tools.",
    "",
    "",
    " 1. Apple — Crisp and sweet.",
    " 2. Banana — Soft and creamy.",
    " 3. Orange — Juicy and citrusy.",
    " 4. Mango — Sweet and tropical.",
    " 5. Pear — Mild and juicy.",
    " 6. Peach — Fuzzy with tender flesh.",
    " 7. Pineapple — Tangy and tropical.",
    " 8. Grape — Small and juicy.",
    " 9. Strawberry — Sweet and fragrant.",
    " 10. Watermelon — Refreshing and full of juice.",
    " 11. Kiwi — Tart with bright green flesh.",
    " 12. Plum — Sweet with a hint of tartness.",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    "~/tasks/agent-lab/lab-pi-perm (feature/lab-pi-perm) ...",
    "↑7.5k ↓256 R3.1k CH0.0% $0.001 (sub) 0.7%/272k (auto)        gpt-6-luna • medium",
];

const PI_COMMAND_RAN: &[&str] = &[
    " Update Available",
    " New version 1.7.0 is available. Run pi update",
    " Changelog: https://pi.dev/changelog",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "",
    " Run the shell command echo lab-ok and tell me its output.",
    "",
    "",
    "",
    " $ echo lab-ok",
    "",
    " lab-ok",
    "",
    " Took 0.0s",
    "",
    "",
    " lab-ok",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    "~/tasks/agent-lab/lab-pi-perm (feature/lab-pi-perm) ...",
    "↑1.8k ↓26 R1.5k CH89.9% $0.000 (sub) 0.6%/272k (auto)        gpt-6-luna • medium",
];

#[test]
fn the_folder_trust_picker_is_a_card() {
    let q = q(PI_TRUST).expect("a question");
    assert_eq!(q.kind, "menu");
    assert_eq!(q.title, "Trust project folder?");
    assert!(q.body.contains("/Users/u/tasks/agent-lab/lab-pi-plain"), "{}", q.body);
    assert_eq!(labels(&q), [
        "Trust",
        "Trust parent folder (/Users/u/tasks/agent-lab)",
        "Trust (this session only)",
        "Do not trust",
        "Do not trust (this session only)",
    ]);
    assert!(q.options[0].selected);
    assert_eq!(keys(&q, 0), b"\r", "Enter trusted it, live");
    assert_eq!(keys(&q, 3), b"\x1b[B\x1b[B\x1b[B\r");
}

/// A finished edit shows its diff with line numbers; a reply can be a
/// numbered list. Neither has a cursor or a confirm footer.
#[test]
fn screens_that_ask_nothing_are_no_question() {
    for (name, s) in [("edit done", PI_DONE_EDIT), ("working", PI_WORKING), ("list done", PI_DONE_LIST), ("command ran", PI_COMMAND_RAN)] {
        assert!(q(s).is_none(), "{name}: {:?}", q(s));
    }
}
