//! oh-my-pi (omp) 18.2.11 screens, rendered off a live Termic PTY (80x24)
//! as the host does for a phone, sanitized. No model credentials were
//! configured, so only the first-run and error screens could be reached:
//! neither is a question.
use termic_remote::screen::question;
use termic_remote::wire::Question;

fn q(lines: &[&str]) -> Option<Question> {
    question(&lines.iter().map(|s| s.to_string()).collect::<Vec<_>>())
}

const OMP_NO_MODELS: &[&str] = &[
    "│         Unknown          │                                                 │",
    "│                          │ ─────────────────────────────────────────────── │",
    "│                          │ Recent sessions                                 │",
    "│                          │ No recent sessions                              │",
    "│                          │                                                 │",
    "│                          │                                                 │",
    "│                          │                                                 │",
    "│                          │                                                 │",
    "╰──────────────────────────┴─────────────────────────────────────────────────╯",
    " Tip: Turn on `/advisor` to attach a second model that reviews every turn and",
    "      quietly injects advice",
    "",
    "",
    " Warning: No models available. Use /login or set an API key environment",
    " variable. Then use /model to select a model.",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    " Update Available",
    " New version 19.4.1 is available. Run: omp update",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "╭── π > ⬢ no-model > 🌳 …ab-omp-plain > ⑂ feature/lab-omp-plain > ◫ 18K/? ⟲…───╮",
    "╰─                                                                            ─╯",
];

const OMP_NO_MODEL_SELECTED: &[&str] = &[
    "",
    " Warning: No models available. Use /login or set an API key environment",
    " variable. Then use /model to select a model.",
    "",
    "────────────────────────────────────────────────────────────────────────────────",
    " Update Available",
    " New version 19.4.1 is available. Run: omp update",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "",
    " What is the capital of France? Answer in one short sentence without using any",
    " tools.",
    "",
    "",
    " Error: No model selected.",
    "",
    " Use /login, set an API key environment variable, or create",
    " /Users/me/.omp/agent/agent.db",
    "",
    " Then use /model to select a model.",
    "",
    "╭── π > ⬢ no-model > 🌳 …ab-omp-plain > ⑂ feature/lab-omp-plain > ◫ 18K/? ⟲…───╮",
    "╰─                                                                            ─╯",
];

#[test]
fn the_no_model_warning_is_not_a_question() {
    assert!(q(OMP_NO_MODELS).is_none(), "{:?}", q(OMP_NO_MODELS));
}

#[test]
fn the_no_model_selected_error_is_not_a_question() {
    assert!(q(OMP_NO_MODEL_SELECTED).is_none(), "{:?}", q(OMP_NO_MODEL_SELECTED));
}
