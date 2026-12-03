//! Muse Code 1.4.25 screens, rendered off a live Termic PTY (80x24) as the
//! host does for a phone, sanitized. The model answered 402 (billing) on the
//! default provider, so tool prompts were not reachable; the idle and
//! finished screens come from `--provider echo`.
use termic_remote::screen::question;
use termic_remote::wire::Question;

fn q(lines: &[&str]) -> Option<Question> {
    question(&lines.iter().map(|s| s.to_string()).collect::<Vec<_>>())
}

fn keys(q: &Question) -> Vec<Vec<u8>> {
    q.options.iter().map(|o| termic_remote::unb64(&o.keys).unwrap()).collect()
}

const MUSE_TRUST: &[&str] = &[
    "Do you trust this workspace?",
    "Workspace: /Users/me/lab/lab-muse-plain",
    "",
    "Trusting allows project-local skills, rules, hooks, and plugin config to load",
    "before the model runs.",
    "Only trust this workspace when you trust its contents.",
    "⟩ 1  Trust and continue",
    "  2  Quit",
    "",
    "Use Up/Down or 1/2, then Enter. Esc quits.",
];

const MUSE_MODEL_FAILED: &[&str] = &[
    "",
    "  Muse Code 1.4.25",
    "",
    "❯ What is the capital of France? Answer in one short sentence without using any",
    "  tools.",
    "",
    "◆ model failed: API error 402 [request_id=REDACTED]:",
    "  Billing verification failed. Billing Issue. To use this API key, your team",
    "  needs to resolve a billing issue first. To resolve this issue, go here:",
    "  https://dev.meta.ai/billing/?team_id=REDACTED (billing_error)",
    "",
    "/upgrade (https://accountscenter.meta.com/muse_code/?ep=no_payg)",
    "── Voice input (⌥ + v to start) ────────────────────────────────────────────────",
    "❯",
    "────────────────────────────────────────────────────────────────────────────────",
    "  muse-spark-1.3-contributor · low · ~/…/agent-lab/lab-muse-plain · Auto-review",
];

const MUSE_IDLE: &[&str] = &[
    "",
    "  Muse Code 1.4.25",
    "",
    "── Voice input (⌥ + v to start) ────────────────────────────────────────────────",
    "❯",
    "────────────────────────────────────────────────────────────────────────────────",
    "  echo · ~/lab/lab-muse-echo · Auto-review",
];

const MUSE_DONE: &[&str] = &[
    "",
    "  Muse Code 1.4.25",
    "",
    "❯ What is the capital of France? Answer in one short sentence.",
    "",
    "◆ echo: What is the capital of France? Answer in one short sentence.",
    "",
    "── Voice input (⌥ + v to start) ────────────────────────────────────────────────",
    "❯ Type @ to search and insert workspace file paths",
    "────────────────────────────────────────────────────────────────────────────────",
    "  echo · ~/lab/lab-muse-echo · Auto-review",
];

#[test]
fn idle_finished_and_error_screens_are_not_questions() {
    // The 402 is a failed turn, not something to answer: it must not read as a question.
    for (name, s) in [("idle", MUSE_IDLE), ("done", MUSE_DONE), ("model failed", MUSE_MODEL_FAILED)] {
        assert!(q(s).is_none(), "{name}: {:?}", q(s));
    }
}

/// The workspace trust prompt every new worktree opens on. Its marker is
/// `⟩` (U+27E9) and its rows are `1  Trust and continue`: two spaces, no
/// `.`. Termic reads the task as idle meanwhile, so without a card the
/// phone has nothing to show.
#[test]
#[ignore = "BUG: screen.rs knows neither the ⟩ marker nor `1  Label` rows; see the report's proposed diff"]
fn the_trust_prompt_is_a_card() {
    let c = q(MUSE_TRUST).expect("a card");
    assert_eq!(c.title, "Do you trust this workspace?");
    assert_eq!(c.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Trust and continue", "Quit"]);
    assert!(c.options[0].selected);
    // Enter on the first trusted the workspace, measured.
    assert_eq!(keys(&c), [b"\r".to_vec(), b"\x1b[B\r".to_vec()]);
}
