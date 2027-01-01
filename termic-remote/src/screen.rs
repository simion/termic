//! Reading an agent's screen: what a phone shows as "Claude wants to run
//! a command" with the agent's own options as buttons.
//!
//! The host keeps raw PTY output (a ring), not a screen. [`render`] replays
//! the ring's tail through a terminal emulator (`vt100`) at the PTY's size
//! and returns the visible lines; [`question`] and [`activity`] read them.
//!
//! The parsing is deliberately conservative. A false "question" puts
//! buttons on a phone that type into an agent, so anything that does not
//! look like a menu with a confirm affordance is not one, and the phone
//! falls back to "look at the terminal". Answers are bound to the
//! question's id and the host refuses keys for a question that is no
//! longer on screen (remote_server.rs).

use crate::wire::{Question, QuestionOption, Quiz, QuizItem};

/// The visible screen, one string per row, right-trimmed. Starting
/// mid-stream is fine: TUIs redraw their whole frame, and a garbled first
/// line scrolls away or is overwritten.
pub fn render(bytes: &[u8], rows: u16, cols: u16) -> Vec<String> {
    let mut s = Screen::new(rows, cols);
    s.feed(bytes);
    s.lines()
}

/// A screen kept live from every byte of a PTY's output. Claude Code draws
/// only the cells that changed, so once its last full frame has left the
/// retained output, a replayed tail shows little more than its level meter.
pub struct Screen(vt100::Parser, Repeats);

impl Screen {
    pub fn new(rows: u16, cols: u16) -> Screen {
        Screen(vt100::Parser::new(rows.max(2), cols.max(10), 0), Repeats::default())
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        let bytes = self.1.expand(bytes);
        self.0.process(&bytes);
    }

    pub fn resize(&mut self, rows: u16, cols: u16) {
        let size = (rows.max(2), cols.max(10));
        if self.0.screen().size() != size {
            self.0.set_size(size.0, size.1);
        }
    }

    /// One string per row, right-trimmed.
    pub fn lines(&self) -> Vec<String> {
        let cols = self.0.screen().size().1;
        self.0.screen().rows(0, cols).map(|r| r.trim_end().to_string()).collect()
    }
}

/// Writes out REP (`CSI n b`, the last character n more times), which vt100
/// ignores. Claude Code draws its rules with it since 2.1.35x: the one above
/// its input box came out as a single dash and the session's name, so the
/// box was not found and dictation answered "not at its prompt". Kept
/// between calls: a sequence can be split over two reads.
#[derive(Default)]
struct Repeats {
    state: Esc,
    /// The escape sequence being read, passed on once it is known not to be REP.
    held: Vec<u8>,
    /// The last character printed, as UTF-8.
    last: Vec<u8>,
}

#[derive(Default, Clone, Copy, PartialEq)]
enum Esc {
    #[default]
    Text,
    Start,
    Csi,
    /// An OSC, DCS or the like: its text is not printed.
    Str,
}

impl Repeats {
    /// No screen is wider: a bogus count must not fill the memory.
    const MOST: usize = 1000;

    fn expand(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(bytes.len() + 64);
        for &b in bytes {
            if b == 0x1b {
                out.append(&mut self.held);
                self.held.push(b);
                self.state = Esc::Start;
                continue;
            }
            match self.state {
                Esc::Text => {
                    if b & 0xc0 == 0x80 {
                        self.last.push(b);
                    } else if b >= 0x20 && b != 0x7f {
                        self.last.clear();
                        self.last.push(b);
                    }
                    out.push(b);
                }
                Esc::Start => {
                    self.held.push(b);
                    self.state = match b {
                        b'[' => Esc::Csi,
                        b']' | b'P' | b'_' | b'^' | b'X' => Esc::Str,
                        0x20..=0x2f => Esc::Start,
                        _ => Esc::Text,
                    };
                    if self.state != Esc::Csi {
                        out.append(&mut self.held);
                    }
                }
                Esc::Csi => {
                    self.held.push(b);
                    if !(0x40..=0x7e).contains(&b) {
                        continue;
                    }
                    self.state = Esc::Text;
                    let n = &self.held[2..self.held.len() - 1];
                    if b == b'b' && n.iter().all(u8::is_ascii_digit) {
                        let n = std::str::from_utf8(n).ok().and_then(|n| n.parse().ok()).unwrap_or(1usize);
                        for _ in 0..n.clamp(1, Self::MOST) {
                            out.extend_from_slice(&self.last);
                        }
                        self.held.clear();
                    } else {
                        out.append(&mut self.held);
                    }
                }
                Esc::Str => {
                    out.push(b);
                    if b == 0x07 {
                        self.state = Esc::Text;
                    }
                }
            }
        }
        out
    }
}

// '⟩': Muse. '→': cursor-agent's approval menu ("→ Run (once) (y)").
// '❭' is Devin's cursor, '→' pi's.
const MARKERS: [char; 7] = ['❯', '›', '>', '▶', '⟩', '→', '❭'];
const BOX: &[char] = &['│', '┃', '║', '╭', '╮', '╰', '╯', '┌', '┐', '└', '┘', '|'];

/// A line with box-drawing borders removed.
fn unbox(line: &str) -> String {
    line.trim().trim_matches(|c| BOX.contains(&c)).trim().to_string()
}

fn is_rule(line: &str) -> bool {
    let t = line.trim();
    !t.is_empty() && t.chars().all(|c| matches!(c, '─' | '━' | '═' | '-' | '╌' | '┄' | '▔' | '▁') || BOX.contains(&c) || c == ' ')
        && t.chars().any(|c| matches!(c, '─' | '━' | '═' | '-' | '╌' | '┄' | '▔' | '▁'))
}

/// A full-width rule that closes a dialog (`─`), as opposed to the dashed
/// one (`╌`) a dialog draws around its own content, such as the command.
fn is_solid_rule(line: &str) -> bool {
    is_rule(line) && !line.contains('╌') && !line.contains('┄')
}

fn is_dashed_rule(line: &str) -> bool {
    is_rule(line) && (line.contains('╌') || line.contains('┄'))
}

/// One option row: whether it carries the selection marker, its number if
/// numbered, its label, and its indentation.
struct OptRow {
    selected: bool,
    /// Grok's "(○)" rows, numbered or not, are one list.
    radio: bool,
    number: Option<u32>,
    label: String,
}

fn parse_opt(line: &str) -> Option<OptRow> {
    let t = unbox(line);
    let (mut selected, mut rest) = match t.chars().next() {
        Some(c) if MARKERS.contains(&c) => (true, t[c.len_utf8()..].trim_start()),
        _ => (false, t.as_str()),
    };
    // "1. Yes" / "2) No", Muse's "⟩ 1  Trust and continue", Grok's
    // "2 (●) Yes", Devin's "❭ 1 red". One space only before a word or a
    // radio: "1 +  # lab" is a line of a diff.
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    let mut number = None;
    if !digits.is_empty() && digits.len() <= 2 {
        let after = &rest[digits.len()..];
        let label = after.strip_prefix(". ").or_else(|| after.strip_prefix(") ")).or_else(|| after.strip_prefix("  ")).or_else(|| {
            after.strip_prefix(' ').filter(|l| l.starts_with(|c: char| c.is_alphanumeric() || c == '('))
        });
        if let Some(label) = label {
            number = digits.parse().ok();
            rest = label.trim_start();
        }
    }
    // Grok's radio buttons: "(●) Yes" is the highlighted one.
    let radio = rest.starts_with("(●) ") || rest.starts_with("(○) ");
    if radio {
        selected |= rest.starts_with("(●)");
        rest = rest["(●) ".len()..].trim_start();
    }
    // What follows a wide gap is another column: a description (Codex's
    // "1. Red                Choose red."), a key ("Yes, proceed   y"), a
    // scope picker (Devin's "Allow   ← ◼◼◼◼ → Once").
    let label = rest.split("  ").next().unwrap_or_default().trim();
    if !label.is_empty() && (number.is_some() || selected || radio) {
        return Some(OptRow { selected, radio, number, label: label.to_string() });
    }
    None
}

/// Footers that say "this is a menu you confirm", which an agent's own
/// input prompt (also drawn with ❯) never shows.
fn is_confirm_footer(line: &str) -> bool {
    let l = line.to_lowercase();
    l.contains("enter to confirm")
        || l.contains("esc to cancel")
        || l.contains("to select")
        || l.contains("enter to select")
        // Antigravity: "↑/↓ Navigate · enter Confirm".
        || l.contains("enter confirm")
        // OpenCode's question tool: "↑↓ select  enter submit  esc dismiss".
        || l.contains("enter submit")
        // Copilot's ask_user: "↑/↓ select · enter accept · ctrl+d decline · esc cancel".
        || l.contains("enter accept")
        // Devin "↵ confirm", pi "enter select", Grok "Enter:submit" and
        // "2/4:select │ Tab:next option".
        || l.contains("↵ confirm")
        || l.contains("enter select")
        || l.contains("enter:submit")
        || l.contains("tab:next option")
}

/// A label without a trailing key hint: Codex's "Yes, proceed (y)" and
/// "No, and tell Codex what to do differently (esc)". A longer aside such
/// as "(Persist to settings.json)" is part of the label and stays.
fn strip_key_hint(label: &str) -> String {
    if let Some(open) = label.rfind(" (") {
        let hint = &label[open + 2..];
        if let Some(inner) = hint.strip_suffix(')') {
            if !inner.is_empty() && inner.len() <= 5 && inner.chars().all(|c| c.is_ascii_alphanumeric()) || named_key_hint(inner).is_some() {
                return label[..open].trim_end().to_string();
            }
        }
    }
    label.to_string()
}

/// A hint naming keys, as cursor-agent writes them after each option:
/// "(tab)", "(shift+tab)", "(esc or n)". The bytes of the key it names that
/// answers, preferring a letter: cursor-agent takes one key per read, so the
/// arrows-then-Enter a phone types for other menus moved its cursor once and
/// never confirmed.
fn named_key_hint(inner: &str) -> Option<&'static [u8]> {
    let words: Vec<&str> = inner.split(" or ").map(str::trim).collect();
    let key = |w: &str| -> Option<&'static [u8]> {
        Some(match w.to_ascii_lowercase().as_str() {
            "tab" => b"\t",
            "shift+tab" => b"\x1b[Z",
            "esc" => b"\x1b",
            "enter" => b"\r",
            "y" => b"y",
            "n" => b"n",
            "p" => b"p",
            "a" => b"a",
            _ => return None,
        })
    };
    let keys: Vec<&'static [u8]> = words.iter().map(|w| key(w)).collect::<Option<_>>()?;
    keys.iter().rev().find(|k| k.len() == 1 && k[0].is_ascii_alphabetic()).or(keys.first()).copied()
}

/// "Reason: May I create the file?" is a field of the dialog, not its
/// question: a short capitalised label before ": ".
fn is_field(line: &str) -> bool {
    line.split_once(": ").is_some_and(|(k, _)| {
        !k.is_empty() && k.len() <= 24 && k.starts_with(|c: char| c.is_ascii_uppercase()) && k.chars().all(|c| c.is_alphanumeric() || c == ' ')
    })
}

/// The question on screen, if the screen holds a menu: two or more numbered
/// options counting up from 1, or a ❯-marked list with a confirm footer.
pub fn question(lines: &[String]) -> Option<Question> {
    // The last menu on screen is the live one.
    let mut end = None;
    for (i, l) in lines.iter().enumerate().rev() {
        if parse_opt(l).is_some() {
            end = Some(i);
            break;
        }
    }
    let end = end?;
    let (start, stop, rows) = match numbered_menu(lines, end) {
        Some(found) => found,
        None => {
            let mut start = end;
            // Numbered rows over an unnumbered list are something else, such
            // as the diff Devin shows above its edit prompt; Grok mixes the
            // two in one radio list.
            let same_list = |o: &OptRow, of: &str| parse_opt(of).is_some_and(|c| o.number.is_none() == c.number.is_none() || o.radio && c.radio);
            while start > 0 {
                let prev = &lines[start - 1];
                if parse_opt(prev).is_some_and(|o| same_list(&o, &lines[start])) {
                    start -= 1;
                    continue;
                }
                // An unnumbered sibling under a ❯ list: same text column, no marker.
                let t = unbox(prev);
                if !t.is_empty() && !is_rule(prev) && start <= end && unmarked_sibling(prev, &lines[start]) {
                    start -= 1;
                    continue;
                }
                break;
            }
            // Unmarked siblings BELOW the last parsed row (a ❯ on the first option).
            let mut stop = end;
            while stop + 1 < lines.len() && unmarked_sibling(&lines[stop + 1], &lines[end]) {
                stop += 1;
            }
            let rows: Vec<(usize, OptRow)> = (start..=stop)
                .filter_map(|i| parse_opt(&lines[i]).map(|o| (i, o)).or_else(|| {
                    let t = unbox(&lines[i]);
                    (!t.is_empty()).then_some((i, OptRow { selected: false, radio: false, number: None, label: t }))
                }))
                .collect();
            (start, stop, rows)
        }
    };
    if rows.len() < 2 {
        return None;
    }
    let numbered = rows.iter().all(|(_, o)| o.number.is_some())
        && rows.iter().enumerate().all(|(k, (_, o))| o.number == Some(k as u32 + 1));
    let footer = lines[stop + 1..].iter().take(4).any(|l| is_confirm_footer(l));
    // cursor-agent's approval has no footer and no numbers: every option ends
    // in the key that picks it, and that key is what a phone types.
    let hint_of = |label: &str| label.rfind(" (").and_then(|i| named_key_hint(label[i + 2..].strip_suffix(')')?));
    let hinted = !numbered && rows.iter().all(|(_, o)| hint_of(&o.label).is_some());
    if !numbered && !footer && !hinted {
        return None;
    }
    // Exactly one highlighted option, or none known (then the first is).
    let marked: Vec<usize> = rows.iter().enumerate().filter(|(_, (_, o))| o.selected).map(|(k, _)| k).collect();
    if marked.len() > 1 {
        return None;
    }
    // A live menu has a cursor on a choice or a confirm footer. A numbered
    // list with neither is text the agent wrote (steps in a reply), and
    // reading it as a question left a finished task on "Needs you".
    if marked.is_empty() && !footer && !hinted {
        return None;
    }
    let current = marked.first().copied().unwrap_or(0);

    // The dialog above the options: up to a rule, a box top, or two blank
    // lines. Its last line ending in '?' is the title; the rest the body.
    let mut top = start;
    let mut blanks = 0;
    // Blank rows right above the options (Codex 0.173 leaves two) are not
    // the gap that ends the dialog: only a gap after some of its text is.
    let mut text = false;
    // A dialog drawn with a bar down its left side (Grok's ┃) ends with it.
    let bar = lines[start].trim_start().chars().next().filter(|c| matches!(c, '┃' | '│' | '║'));
    // Claude sets a warning and two blank rows between the command's dashed
    // frame and its question: with a frame still above, inside the same
    // dialog, a gap does not end it.
    let frame_above = |from: usize| {
        lines[..from].iter().rev().take(24).take_while(|l| !is_solid_rule(l) && !unbox(l).starts_with('⏺')).any(|l| is_dashed_rule(l))
    };
    let mut framed = false;
    while top > 0 {
        let l = &lines[top - 1];
        // "── Colour ───": a rule with a caption (Devin).
        if l.trim_start().starts_with("──") || bar.is_some_and(|b| !l.trim_start().starts_with(b)) {
            break;
        }
        // A box drawn INSIDE the dialog (Copilot frames the command so) is
        // its content, not its edge.
        let inner_edge = l.trim_start().strip_prefix(|c| BOX.contains(&c)).is_some_and(|r| r.trim_start().starts_with(['╭', '╰', '┌', '└']));
        if !inner_edge && (is_solid_rule(l) || l.trim_start().starts_with('╭') || l.trim_start().starts_with('┌')) {
            break;
        }
        // Blank rows inside a box are spacing (cursor-agent's trust dialog
        // leaves two above its options); the box's top ends the dialog.
        let boxed = l.trim_start().starts_with(|c| BOX.contains(&c));
        if unbox(l).is_empty() && !boxed {
            blanks += 1;
            if blanks >= 2 && text && !frame_above(top - 1) {
                break;
            }
        } else {
            blanks = 0;
            text = true;
        }
        top -= 1;
        framed |= is_dashed_rule(l);
        // Devin asks right under the call it is about: "⏺ Running command".
        // A framed command may be long: up to its frame's top.
        if start - top > if framed { 80 } else { 24 } || unbox(l).starts_with('⏺') {
            break;
        }
    }
    // Without a cursor, tool glyph or inner border in front ("›  Allow Edit
    // to calc.py?", "⏺ Running command", Grok's "│ rm -f x").
    let clean = |l: String| l.trim_start_matches(|c: char| MARKERS.contains(&c) || BOX.contains(&c) || c == '⏺' || c.is_whitespace()).to_string();
    let region: Vec<String> = lines[top..start].iter().map(|l| clean(unbox(l))).collect();
    // The title: the last line that is a question (not a "Reason: ...?"
    // field), else a question that ends mid-line, where a dialog runs its
    // explanation on after it (Codex's folder trust), else the first line.
    // A field wrapped onto a second line ("Reason: May I ... so it can" /
    // "create lab-ok.txt?") ends in '?' on a line that is no field itself.
    let in_field = |i: usize| {
        let mut j = i;
        while j > 0 && !region[j - 1].is_empty() {
            j -= 1;
        }
        is_field(&region[j])
    };
    let title_idx = (0..region.len())
        .rev()
        .find(|&i| region[i].ends_with('?') && !in_field(i))
        .or_else(|| region.iter().rposition(|l| l.ends_with('?')));
    // A field-shaped line ("Quick safety check: Is this ...? (Like ...") is
    // the question after its label, when no other line is one.
    let inline_q = || {
        let mid = |l: &String| Some(l[..=l.find("? ")?].trim().to_string());
        region.iter().filter(|l| !is_field(l)).find_map(mid).or_else(|| {
            region.iter().filter(|l| is_field(l)).find_map(|l| mid(l).map(|q| q.split_once(": ").map_or(q.clone(), |(_, rest)| rest.to_string())))
        })
    };
    // A question wrapped over two rows ("Do you want to update /long/pa" +
    // "th/calc.py?"): the row above is part of it when it is not blank, a
    // field, or a sentence of its own.
    let title_from = title_idx.map(|i| {
        let prev = i.checked_sub(1).map(|p| &region[p]);
        match prev {
            Some(p) if !p.is_empty() && !is_field(p) && !p.ends_with(['.', '?', ':', '!']) && !is_rule(p) && !region[i].starts_with(char::is_uppercase) => i - 1,
            _ => i,
        }
    });
    let title = title_idx
        .map(|i| {
            let from = title_from.unwrap_or(i);
            let mut t = region[from].clone();
            if from < i {
                let next = &region[i];
                if !(t.ends_with('/') || next.starts_with('/')) {
                    t.push(' ');
                }
                t.push_str(next);
            }
            t
        })
        .or_else(inline_q)
        .or_else(|| region.iter().find(|l| !l.is_empty() && !is_rule(l)).cloned())
        .unwrap_or_default();
    // The body is what the question is about. A dialog that frames it with
    // dashed rules (Claude's command and edit prompts) means exactly that
    // frame: the command that will run, nothing around it.
    let dashed: Vec<usize> = lines[top..start].iter().enumerate().filter(|(_, l)| is_dashed_rule(l)).map(|(i, _)| i).collect();
    // Inside it only Claude's own gutter ("│ ") goes: a wrapped command's row
    // may start with a pipe or a redirect, which is part of the command.
    let ungutter = |l: &String| {
        let t = l.trim();
        t.strip_prefix('│').map_or(t, |r| r.strip_suffix('│').unwrap_or(r)).trim().to_string()
    };
    let body_lines: Vec<String> = match (dashed.first(), dashed.last()) {
        (Some(&a), Some(&b)) if b > a => lines[top + a + 1..top + b].iter().map(ungutter).filter(|l| !l.is_empty()).collect(),
        _ => region
            .iter()
            .enumerate()
            .filter(|(i, l)| !title_idx.is_some_and(|t| (title_from.unwrap_or(t)..=t).contains(i)) && !l.is_empty() && !is_rule(l) && (title_idx.is_some() || **l != title))
            .map(|(_, l)| l.clone())
            .collect(),
    };
    let body = body_lines.join("\n");
    let all = region.join("\n").to_lowercase();
    let kind = if all.contains("trust the") || all.contains("trust this") {
        "menu"
    } else if all.contains("bash command") || all.contains("run this command") || all.contains("run the following command") || all.starts_with("running command") {
        "command"
    } else if all.contains("edit file") || all.contains("create file") || all.contains("write") && all.contains("file") || all.contains("make this edit") || all.contains("the following edits")
        // Grok: "Allow Edit to calc.py?"; Devin: "⏺ Editing ./calc.py".
        || all.contains("allow edit") || all.starts_with("editing ") || all.contains("file edit") || all.contains("want to update") {
        "edit"
    // Asked to FETCH, not merely showing a link: Codex's update menu
    // carries its release notes' URL and is a menu.
    } else if all.contains("fetch") {
        "fetch"
    } else {
        "menu"
    };
    let options: Vec<QuestionOption> = rows
        .iter()
        .enumerate()
        .map(|(k, (_, o))| {
            let mut keys = Vec::new();
            let step: &[u8] = if k > current { b"\x1b[B" } else { b"\x1b[A" };
            for _ in 0..k.abs_diff(current) {
                keys.extend_from_slice(step);
            }
            keys.push(b'\r');
            if hinted {
                keys = hint_of(&o.label).unwrap().to_vec();
            }
            QuestionOption { label: strip_key_hint(&o.label), keys: crate::b64(&keys), selected: k == current }
        })
        .collect();
    // The id is the question's TEXT, whitespace removed: a redraw at another
    // width rewraps lines and must not read as a different question, while
    // two commands asked in a row still differ.
    let squash = |s: &str| s.split_whitespace().collect::<String>();
    let labels = rows.iter().map(|(_, o)| squash(&o.label)).collect::<Vec<_>>().join("\u{2}");
    let id = fnv(&format!("{}\u{1}{}\u{1}{labels}", squash(&title), squash(&body)));
    Some(Question { id, kind: kind.into(), title, body, options, quiz: None })
}

/// Claude's AskUserQuestion tab bar, `←  ☐ Food  ☒ Drink  ✔ Submit  →`, or
/// since 2.1.358 `Ask  Food ✔   Drink   Submit`: each question's header and
/// whether it is answered, Submit left out.
pub fn quiz_tabs(lines: &[String]) -> Option<Vec<(bool, String)>> {
    if let Some(tabs) = quiz_tabs_plain(lines) {
        return Some(tabs);
    }
    let bar = lines.iter().map(|l| l.trim()).find(|l| l.starts_with('←') && l.ends_with('→') && l.contains("Submit"))?;
    let inner = bar.trim_start_matches('←').trim_end_matches('→');
    let tabs: Vec<(bool, String)> = inner
        .split("  ")
        .map(str::trim)
        .filter_map(|t| {
            let mut c = t.chars();
            let mark = c.next()?;
            let name = c.as_str().trim().to_string();
            match mark {
                '☐' => Some((false, name)),
                '☒' => Some((true, name)),
                _ => None,
            }
        })
        .collect();
    (!tabs.is_empty()).then_some(tabs)
}

/// The bar of 2.1.358 on, under a rule: a padded cell per question, answered
/// ones ending in a tick.
fn quiz_tabs_plain(lines: &[String]) -> Option<Vec<(bool, String)>> {
    let at = lines.iter().rposition(|l| l.trim_start().starts_with("Ask  ") && l.trim_end().ends_with("  Submit"))?;
    if !lines[..at].iter().rev().find(|l| !l.trim().is_empty())?.trim().starts_with('─') {
        return None;
    }
    let cells: Vec<&str> = lines[at].split("  ").map(str::trim).filter(|c| !c.is_empty()).collect();
    let tabs: Vec<(bool, String)> = cells[1..cells.len() - 1]
        .iter()
        .map(|c| match c.strip_suffix('✔') {
            Some(h) => (true, h.trim_end().to_string()),
            None => (false, c.to_string()),
        })
        .collect();
    (!tabs.is_empty()).then_some(tabs)
}

/// `items` (the AskUserQuestion's questions, from the transcript) as the
/// quiz of `q`, when the screen is that question: a tab bar with the same
/// headers, the screen's question is one of them, the cursor on one of
/// its options, and nothing after it answered yet (its ticks are not on
/// screen). Otherwise `q` stays a one-screen menu.
pub fn attach_quiz(q: &mut Question, lines: &[String], items: Vec<QuizItem>) {
    let Some(tabs) = quiz_tabs(lines) else { return };
    if tabs.len() != items.len() || tabs.iter().zip(&items).any(|((_, h), it)| h != &it.header) {
        return;
    }
    let squash = |s: &str| s.split_whitespace().collect::<String>();
    let title = squash(&q.title);
    let Some(current) = items.iter().position(|it| !title.is_empty() && squash(&it.question).ends_with(&title)) else { return };
    if tabs[current + 1..].iter().any(|(answered, _)| *answered) {
        return;
    }
    let Some(cursor) = q.options.iter().position(|o| o.selected) else { return };
    let mut items: Vec<QuizItem> = items.into_iter().skip(current).collect();
    // The first item's ticks, from its rows: "[✔] Pizza".
    if items[0].multi {
        for (k, choice) in items[0].options.iter_mut().enumerate() {
            choice.checked = q.options.get(k).is_some_and(|o| o.label.starts_with("[✔]"));
        }
    }
    q.quiz = Some(Quiz { cursor, items, flow: String::new() });
}

/// Codex's `Question 2/3 (1 unanswered)` above a request_user_input: the
/// question on screen (from 0), how many there are, how many are unanswered.
pub fn codex_quiz_progress(lines: &[String]) -> Option<(usize, usize, usize)> {
    lines.iter().map(|l| unbox(l).trim().to_string()).find_map(|l| {
        let rest = l.strip_prefix("Question ")?;
        let (pos, rest) = rest.split_once('/')?;
        let (total, rest) = rest.split_once(' ').unwrap_or((rest, ""));
        let left = rest.trim().strip_prefix('(')?.split_whitespace().next()?.parse().ok()?;
        let (pos, total): (usize, usize) = (pos.trim().parse().ok()?, total.trim().parse().ok()?);
        (pos >= 1 && pos <= total).then_some((pos - 1, total, left))
    })
}

/// agy's ask_question, `Question 1/2: Which language?` over its options with
/// `enter Select` or `enter Submit All` in the footer: the question on
/// screen (from 0), how many there are, and its text.
pub fn agy_quiz_progress(lines: &[String]) -> Option<(usize, usize, String)> {
    if !lines.iter().any(|l| l.contains("enter Select") || l.contains("enter Submit All")) {
        return None;
    }
    lines.iter().map(|l| unbox(l).trim().to_string()).find_map(|l| {
        let rest = l.strip_prefix("Question ")?;
        let (pos, rest) = rest.split_once('/')?;
        let (total, text) = rest.split_once(':')?;
        let (pos, total): (usize, usize) = (pos.trim().parse().ok()?, total.trim().parse().ok()?);
        (pos >= 1 && pos <= total && !text.trim().is_empty()).then(|| (pos - 1, total, text.trim().to_string()))
    })
}

/// `items` (agy's ask_question, from its conversation) as the quiz of `q`
/// when the screen is that question, single-choice ones only (agy's
/// multi-select keys are unmeasured). Its title becomes the question alone.
pub fn attach_agy_quiz(q: &mut Question, lines: &[String], items: Vec<QuizItem>) {
    let Some((current, total, text)) = agy_quiz_progress(lines) else { return };
    let squash = |s: &str| s.split_whitespace().collect::<String>();
    if total != items.len() || items.iter().any(|i| i.multi) || squash(&items[current].question) != squash(&text) {
        return;
    }
    let Some(cursor) = q.options.iter().position(|o| o.selected) else { return };
    q.title = text;
    let items = items.into_iter().skip(current).collect();
    q.quiz = Some(Quiz { cursor, items, flow: "agy".into() });
}

/// `items` (Codex's request_user_input questions, from its rollout) as the
/// quiz of `q`, when the screen is that question: the same count, the
/// screen's question is the one at its position, nothing after it answered
/// yet, and the cursor on one of its options.
pub fn attach_codex_quiz(q: &mut Question, lines: &[String], items: Vec<QuizItem>) {
    let Some((current, total, left)) = codex_quiz_progress(lines) else { return };
    if total != items.len() || left != total - current {
        return;
    }
    let squash = |s: &str| s.split_whitespace().collect::<String>();
    if q.title.is_empty() || squash(&items[current].question) != squash(&q.title) {
        return;
    }
    let Some(cursor) = q.options.iter().position(|o| o.selected) else { return };
    let items = items.into_iter().skip(current).collect();
    q.quiz = Some(Quiz { cursor, items, flow: "codex".into() });
}

/// Spaces before a line's text, after any box border.
fn indent(line: &str) -> usize {
    let s = line.trim_start().strip_prefix(|c| BOX.contains(&c)).unwrap_or(line);
    s.chars().take_while(|c| *c == ' ').count()
}

/// A menu's first and last line, and its option rows with their lines.
type Menu = (usize, usize, Vec<(usize, OptRow)>);

/// A numbered menu ending at `end`: options counting up from 1, possibly
/// with a description indented under each and a rule between two groups
/// (the shape of Claude's AskUserQuestion). None when the rows above `end`
/// are not that.
fn numbered_menu(lines: &[String], end: usize) -> Option<Menu> {
    let mut rows: Vec<(usize, OptRow)> = Vec::new();
    // Text wrapped out of an option's label, read bottom-up: an unindented
    // line between two numbered options (agy wraps long labels to column 0
    // in a narrow pane). Joined onto the option above it.
    let mut wrapped: Vec<String> = Vec::new();
    let mut i = end + 1;
    while i > 0 {
        i -= 1;
        let l = &lines[i];
        match parse_opt(l) {
            Some(mut o) if o.number.is_some() => {
                if !wrapped.is_empty() {
                    wrapped.reverse();
                    o.label = format!("{} {}", o.label, wrapped.join(" "));
                    wrapped.clear();
                }
                rows.push((i, o))
            }
            Some(_) => break,
            None if is_rule(l) || (indent(l) >= 3 && !unbox(l).is_empty()) => continue,
            None if !rows.is_empty() && i > 0 && !unbox(l).is_empty() && !is_confirm_footer(l)
                && parse_opt(&lines[i - 1]).is_some_and(|o| o.number.is_some()) =>
            {
                wrapped.push(unbox(l));
                continue;
            }
            None => break,
        }
        if rows.last().is_some_and(|(_, o)| o.number == Some(1)) {
            break;
        }
    }
    rows.reverse();
    let ok = rows.len() >= 2 && rows.iter().enumerate().all(|(k, (_, o))| o.number == Some(k as u32 + 1));
    ok.then(|| (rows[0].0, end, rows))
}

/// `b` continues a ❯ list `a` without its own marker: same text column as
/// `a`'s label, not a footer, not a rule.
fn unmarked_sibling(b: &str, a: &str) -> bool {
    let tb = unbox(b);
    if tb.is_empty() || is_rule(b) || is_confirm_footer(b) || parse_opt(b).is_some_and(|o| o.selected) {
        return false;
    }
    let col = |l: &str| -> Option<usize> {
        let t = unbox(l);
        let skip = t.chars().next().filter(|c| MARKERS.contains(c)).map(|c| c.len_utf8()).unwrap_or(0);
        let label = t[skip..].trim_start();
        let lead = l.find(label)?;
        Some(l[..lead].chars().count())
    };
    match (col(a), col(b)) {
        (Some(x), Some(y)) => x == y && parse_opt(a).is_some_and(|o| o.number.is_none()),
        _ => false,
    }
}

/// What a working agent says it is doing: the status line that offers
/// "esc to interrupt", without its spinner glyph and running counters.
pub fn activity(lines: &[String]) -> Option<String> {
    // Claude 2.1.33x put "esc to interrupt" in its mode footer; its spinner
    // line (`✻ Frolicking… (…)`) says what it is doing.
    let spinner = lines.iter().rev().find(|l| {
        let mut c = l.chars();
        c.next().is_some_and(|g| !g.is_alphanumeric() && !g.is_whitespace() && !"●⏺❯>│⎿•›".contains(g))
            && c.next() == Some(' ')
            && l.contains("… (")
    });
    let line = spinner.or_else(|| lines.iter().rev().find(|l| l.to_lowercase().contains("esc to interrupt")))?;
    let t = unbox(line);
    let t = t.split('(').next().unwrap_or(&t);
    let t = t.trim_start_matches(|c: char| !c.is_alphanumeric()).trim();
    let t = t.trim_end_matches(['…', '.', ' ']);
    (!t.is_empty()).then(|| t.chars().take(80).collect())
}

/// How long the agent says its turn has run, in ms: the counter on Claude's
/// spinner line (`✢ Forming… (16m 31s · ↓ 14.8k tokens)`). The line starts at
/// the edge with its glyph; a running command's own counter
/// (`   pgrep -… (7m 58s · 2 lines)`) is indented under its tool.
pub fn elapsed_ms(lines: &[String]) -> Option<i64> {
    lines.iter().rev().find_map(|l| {
        let mut c = l.chars();
        let glyph = c.next()?;
        if glyph.is_alphanumeric() || glyph.is_whitespace() || "●⏺❯>│⎿".contains(glyph) || c.next() != Some(' ') {
            return None;
        }
        let counter = l.split_once("… (")?.1.split(['·', ')']).next()?.trim();
        let mut ms = 0;
        for part in counter.split(' ') {
            let unit = part.chars().last()?;
            let n: i64 = part[..part.len() - unit.len_utf8()].parse().ok()?;
            ms += n.checked_mul(match unit { 'h' => 3_600_000, 'm' => 60_000, 's' => 1_000, _ => return None })?;
        }
        Some(ms)
    })
}

/// An agent's own voice, as its screen shows it (docs/remote.md, Voice):
/// Claude Code's ([`claude_voice`]) or Antigravity's ([`agy_voice`]).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AgentVoice {
    /// The input box's text, wrapped rows joined, without the level meter
    /// it draws while listening. None: no input box on screen.
    pub input: Option<String>,
    /// It is still listening or transcribing (the status above the box).
    pub busy: bool,
    /// A call is up (its footer offers to hang up).
    pub in_call: bool,
}

/// The agents whose own voice Termic drives, and the screen reader for each.
pub fn voice_of(agent: &str) -> Option<fn(&[String]) -> AgentVoice> {
    match agent {
        "claude" => Some(claude_voice),
        "agy" | "antigravity" => Some(agy_voice),
        "codex" => Some(codex_voice),
        _ => None,
    }
}

/// Codex's voice (measured on 0.179): a conversation only, F8 starts and
/// ends it, no dictation. While it is up (or connecting) a status row sits
/// between the rule and the input row: `voice ● listening    f9 mute
/// /voice stop`, with a meter row under it. The input row is the last `› `
/// row (its empty placeholder reads as text, as Claude's does).
pub fn codex_voice(lines: &[String]) -> AgentVoice {
    let mut v = AgentVoice::default();
    let Some(top) = (0..lines.len()).rev().find(|&i| lines[i] == "›" || lines[i].starts_with("› ")) else { return v };
    v.input = Some(lines[top].trim_start_matches('›').trim().to_string());
    // By the row's start: a narrow terminal loses the rest (`claude_call_row`).
    v.in_call = lines[top.saturating_sub(4)..top].iter().any(|l| {
        l.trim_start().strip_prefix("voice ").is_some_and(|r| r.starts_with(|c| matches!(c, '●' | '◌' | '\u{2800}'..='\u{28ff}')))
    });
    v
}

/// Antigravity CLI's voice (measured on 1.6.1). Its input box is the last
/// `> ` row with a rule right above it, up to the rule under it; the
/// status row under the box says what the voice is doing:
///
/// - `/voice dictate`: `● Recording 00:04  enter or f5 to insert · esc to
///   discard`, then `Finishing up... enter or f5 to insert what you have`
///   once Enter was pressed, while the words stream into the box.
/// - `/voice live`: `● Live 00:08 · speaking · f6 mute · f7 hang up` (the
///   hang-up key alternates between `f7` and `esc` in the hint).
pub fn agy_voice(lines: &[String]) -> AgentVoice {
    let mut v = AgentVoice::default();
    let Some(top) = (1..lines.len()).rev().find(|&i| (lines[i] == ">" || lines[i].starts_with("> ")) && is_rule(&lines[i - 1])) else { return v };
    let end = lines[top + 1..].iter().position(|l| is_rule(l)).map(|e| top + 1 + e);
    let mut rows = vec![lines[top][1..].trim().to_string()];
    if let Some(end) = end {
        rows.extend(lines[top + 1..end].iter().map(|l| l.trim().to_string()));
    }
    v.input = Some(rows.iter().filter(|r| !r.is_empty()).cloned().collect::<Vec<_>>().join(" "));
    let below = &lines[end.map_or(top + 1, |e| e + 1).min(lines.len())..];
    let status = below.iter().take(3).map(|l| l.trim()).find(|l| !l.is_empty()).unwrap_or("");
    let status = status.trim_start_matches(['●', '○']).trim_start();
    v.in_call = status.strip_prefix("Live ").is_some_and(|r| r.contains(" ·"));
    v.busy = status.starts_with("Recording ") || status.starts_with("Finishing up");
    v
}

/// Claude Code's call row: `✔ Call · listening · ctrl+x m to mute · ctrl+x h
/// to hang up`, `◯ Call muted`. Read by its start: a narrow terminal drops the
/// hints (the last one under 40 columns), and a call missed here is one the
/// phone neither takes over nor hangs up.
fn claude_call_row(l: &str) -> bool {
    let mut c = l.trim_start().chars();
    let glyph = c.next().is_some_and(|g| !g.is_alphanumeric() && !"⏺❯>•*#-".contains(g));
    let rest = c.as_str().trim_start();
    glyph && (rest.starts_with("Call ·") || rest.starts_with("Call muted"))
}

pub fn claude_voice(lines: &[String]) -> AgentVoice {
    let mut v = AgentVoice { in_call: lines.iter().rev().take(6).any(|l| claude_call_row(l)), ..Default::default() };
    // The box is the last `❯ ` row with a rule right above it (which may
    // carry the session's name: `──── claude-2 ─`), up to the rule under it.
    let ruled = |l: &str| is_rule(l) || l.trim_start().starts_with("────");
    let Some(top) = (1..lines.len()).rev().find(|&i| lines[i].starts_with('❯') && ruled(&lines[i - 1])) else { return v };
    // Wrapped rows count only up to the rule closing the box: with no rule
    // below (a frame mid-redraw), the rows under it are the footer, whose
    // mode text Claude swaps for its level meter (`▆ · ← 3 agents`).
    let mut rows = vec![lines[top].trim_start_matches('❯').trim().to_string()];
    if let Some(end) = lines[top + 1..].iter().position(|l| is_rule(l)) {
        rows.extend(lines[top + 1..top + 1 + end].iter().map(|l| l.trim().to_string()));
    }
    let text = rows.iter().filter(|r| !r.is_empty()).cloned().collect::<Vec<_>>().join(" ");
    let meter = |c: char| ('▁'..='█').contains(&c);
    let text = text.trim_matches(meter).trim();
    v.input = Some(text.to_string());
    v.busy = lines[top.saturating_sub(3)..top].iter().any(|l| {
        let t = l.trim();
        t.ends_with("listening…") || t.ends_with("Transcribing…")
    });
    v
}

/// FNV-1a, hex: a stable id for a question's text within one host.
fn fnv(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(s: &str) -> Vec<String> {
        s.lines().map(str::to_string).collect()
    }

    fn keys(o: &QuestionOption) -> Vec<u8> {
        crate::unb64(&o.keys).unwrap()
    }

    /// The shape of Claude Code's permission prompt (retyped, synthetic).
    #[test]
    fn a_boxed_numbered_permission_prompt() {
        let screen = lines(
            "\
some earlier output
╭──────────────────────────────────────────────╮
│ Bash command                                 │
│                                              │
│   npm run test -- --watch=false              │
│   Run the unit tests                         │
│                                              │
│ Do you want to proceed?                      │
│ ❯ 1. Yes                                     │
│   2. Yes, and don't ask again for npm run    │
│   3. No, and tell Claude what to do (esc)    │
╰──────────────────────────────────────────────╯",
        );
        let q = question(&screen).expect("a question");
        assert_eq!(q.kind, "command");
        assert_eq!(q.title, "Do you want to proceed?");
        assert!(q.body.contains("npm run test -- --watch=false"), "{}", q.body);
        assert!(q.body.contains("Bash command"));
        let labels: Vec<&str> = q.options.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(labels, ["Yes", "Yes, and don't ask again for npm run", "No, and tell Claude what to do"], "the (esc) key hint is not part of the label");
        assert!(q.options[0].selected);
        assert_eq!(keys(&q.options[0]), b"\r");
        assert_eq!(keys(&q.options[2]), b"\x1b[B\x1b[B\r");
    }

    /// The shape of Claude's AskUserQuestion (retyped, synthetic): a
    /// description under each option, and one option after a rule.
    #[test]
    fn options_with_descriptions_and_a_rule_between_them() {
        let screen = lines(
            "\
 \u{2610} Name

Should the function be named sum or plus?

\u{276f} 1. sum
     Name the function sum
  2. plus
     Name the function plus
  3. Type something.
\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}
  4. Chat about this

Enter to select \u{b7} \u{2191}/\u{2193} to navigate \u{b7} Esc to cancel",
        );
        let q = question(&screen).expect("a question");
        let labels: Vec<&str> = q.options.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(labels, ["sum", "plus", "Type something.", "Chat about this"]);
        assert_eq!(q.title, "Should the function be named sum or plus?");
        assert!(q.options[0].selected);
        assert_eq!(keys(&q.options[3]), b"\x1b[B\x1b[B\x1b[B\r");
    }

    /// Claude's AskUserQuestion with two questions, the first multi-select
    /// (the shape a scratch quiz drew, retyped): the tab bar, `[✔]` ticks,
    /// a Next row that is no option.
    fn food_quiz_screen(tabs: &str, cursor_on: usize) -> Vec<String> {
        let row = |k: usize, label: &str| format!("{} {k}. {label}", if k == cursor_on { '\u{276f}' } else { ' ' });
        lines(&format!(
            "\
\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}
{tabs}

Which foods do you like?

{}
         Pizza
{}
         Tacos
{}
     Next
\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}
  4. Chat about this

Enter to select \u{b7} Tab/Arrow keys to navigate \u{b7} Esc to cancel",
            row(1, "[\u{2714}] Pizza"),
            row(2, "[ ] Tacos"),
            row(3, "[ ] Type something"),
        ))
    }

    fn food_items() -> Vec<QuizItem> {
        use crate::wire::QuizChoice;
        let item = |h: &str, q: &str, multi: bool, opts: &[&str]| QuizItem {
            header: h.into(),
            question: q.into(),
            multi,
            options: opts.iter().map(|l| QuizChoice { label: l.to_string(), ..Default::default() }).collect(),
        };
        vec![item("Food", "Which foods do you like?", true, &["Pizza", "Tacos"]), item("Drink", "Which drink?", false, &["Water", "Juice"])]
    }

    #[test]
    fn an_ask_user_question_quiz_attaches_from_the_question_on_screen() {
        let screen = food_quiz_screen("\u{2190}  \u{2612} Food  \u{2610} Drink  \u{2714} Submit  \u{2192}", 2);
        assert_eq!(quiz_tabs(&screen), Some(vec![(true, "Food".into()), (false, "Drink".into())]));
        let mut q = question(&screen).expect("a question");
        attach_quiz(&mut q, &screen, food_items());
        let quiz = q.quiz.expect("a quiz");
        assert_eq!(quiz.cursor, 1);
        assert_eq!(quiz.items.len(), 2);
        let ticks: Vec<bool> = quiz.items[0].options.iter().map(|o| o.checked).collect();
        assert_eq!(ticks, [true, false], "the first item's ticks come off the screen");
    }

    #[test]
    fn a_quiz_does_not_attach_when_the_screen_is_not_that_quiz() {
        // A later question already answered: its ticks are not on screen.
        let answered = food_quiz_screen("\u{2190}  \u{2610} Food  \u{2612} Drink  \u{2714} Submit  \u{2192}", 1);
        let mut q = question(&answered).unwrap();
        attach_quiz(&mut q, &answered, food_items());
        assert!(q.quiz.is_none());
        // Other headers: the transcript's last quiz is not this one.
        let other = food_quiz_screen("\u{2190}  \u{2610} Lunch  \u{2610} Drink  \u{2714} Submit  \u{2192}", 1);
        let mut q = question(&other).unwrap();
        attach_quiz(&mut q, &other, food_items());
        assert!(q.quiz.is_none());
        // No tab bar at all.
        let plain = lines("Pick one?\n\n\u{276f} 1. A\n  2. B\n\nEnter to confirm");
        let mut q = question(&plain).unwrap();
        attach_quiz(&mut q, &plain, food_items());
        assert!(q.quiz.is_none());
    }

    /// The shape of Claude's Bash permission prompt (retyped, synthetic): the
    /// command framed by dashed rules, the dialog topped by a solid one.
    #[test]
    fn a_framed_command_is_the_body_and_the_kind_is_command() {
        let dash = "\u{254c}".repeat(40);
        let solid = "\u{2500}".repeat(40);
        let screen = lines(&format!(
            "earlier output\n{solid}\n Bash command\n\n Show the first line of a file\n{dash}\n head -1 src/math.js\n{dash}\n This command requires approval\n\n Do you want to proceed?\n \u{276f} 1. Yes\n   2. Yes, and don't ask again for: head *\n   3. No\n\n Esc to cancel"
        ));
        let q = question(&screen).expect("a question");
        assert_eq!(q.kind, "command");
        assert_eq!(q.body, "head -1 src/math.js");
        assert_eq!(q.title, "Do you want to proceed?");
        assert_eq!(q.options.len(), 3);
    }

    /// Claude's prompt for a command it cannot vouch for (2.1.358, asked even
    /// with permissions bypassed; retyped, synthetic): a gutter inside the
    /// frame, a warning with a countdown, then two blank rows.
    #[test]
    fn a_warning_and_a_gap_under_the_frame_keep_the_command() {
        let dash = "\u{254c}".repeat(40);
        let solid = "\u{2500}".repeat(40);
        let screen = |left: &str| lines(&format!(
            "\u{23fa} Running ls\u{2026}\n\n{solid}\n Bash command\n Run shell command\n\n{dash}\n \u{2502} ls src\n \u{2502}  | head -3\n \u{2502}  > out.txt\n{dash}\n\n \u{2502} Claude Code can't be sure it read this command the way the shell will.\n \u{26a0} Claude Code will automatically block this request in {left}\n\n\n Do you want to proceed?\n \u{276f} 1. Yes\n   2. No\n\n esc to cancel"
        ));
        let q = question(&screen("1:57")).expect("a question");
        assert_eq!(q.kind, "command");
        assert_eq!(q.title, "Do you want to proceed?");
        assert_eq!(q.body, "ls src\n| head -3\n> out.txt");
        assert_eq!(q.id, question(&screen("0:12")).unwrap().id, "the countdown is not a new question");
    }

    #[test]
    fn a_numbered_list_in_a_finished_reply_is_not_a_question() {
        // Steps the agent wrote, then its prompt: no cursor on a choice, no
        // confirm footer. Read as a menu, it put a done task on "Needs you".
        let reply = "For PATCH with IsOrgAdmin:\n\n1. Token valid? If not, 401.\n2. Load the users row.\n3. Org admin? If not, 403.\n4. The handler runs.\n\nIs this the shape you want?\n\n\u{276f} \n";
        assert!(question(&lines(reply)).is_none());
        // The same list with a cursor on a choice is a live menu.
        assert!(question(&lines("Proceed?\n\u{276f} 1. Yes\n  2. No\n")).is_some());
    }

    #[test]
    fn the_id_survives_a_rewrap_at_another_width() {
        let wide = question(&lines("Run this?\nnpm run test -- --watch=false\n\u{276f} 1. Yes\n  2. No\n")).unwrap();
        let narrow = question(&lines("Run this?\nnpm run test --\n--watch=false\n\u{276f} 1. Yes\n  2. No\n")).unwrap();
        assert_eq!(wide.id, narrow.id);
    }

    #[test]
    fn the_selection_can_be_anywhere() {
        let screen = lines("Pick one?\n  1. Red\n❯ 2. Green\n  3. Blue\n");
        let q = question(&screen).unwrap();
        assert_eq!(q.options.iter().position(|o| o.selected), Some(1));
        assert_eq!(keys(&q.options[0]), b"\x1b[A\r");
        assert_eq!(keys(&q.options[1]), b"\r");
        assert_eq!(keys(&q.options[2]), b"\x1b[B\r");
    }

    /// An unnumbered menu (the shape of Claude's folder-trust prompt) counts
    /// only with its confirm footer.
    #[test]
    fn an_unnumbered_menu_needs_its_confirm_footer() {
        let with = lines(
            "\
Quick safety check: Is this a project you trust?

❯ No, exit
  Yes, I trust this folder

Enter to confirm · Esc to cancel",
        );
        let q = question(&with).expect("menu with footer");
        let labels: Vec<&str> = q.options.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(labels, ["No, exit", "Yes, I trust this folder"]);
        assert_eq!(q.title, "Quick safety check: Is this a project you trust?");
        assert_eq!(keys(&q.options[1]), b"\x1b[B\r");

        let without = lines("Some text\n\n❯ No, exit\n  Yes, I trust this folder\n");
        assert!(question(&without).is_none());
    }

    #[test]
    fn an_input_prompt_is_not_a_question() {
        let screen = lines("● Done. All tests pass.\n\n────────────\n❯ try \"fix the bug\"\n────────────\n  ⏵⏵ auto mode on");
        assert!(question(&screen).is_none());
        // Nor is a numbered list in prose that does not start at 1.
        assert!(question(&lines("Steps:\n  2. build\n  3. test\n")).is_none());
        // Nor a lone numbered line.
        assert!(question(&lines("  1. Only one\n")).is_none());
    }

    #[test]
    fn the_id_is_stable_for_the_same_question_and_changes_with_it() {
        let a = question(&lines("Proceed?\n❯ 1. Yes\n  2. No\n")).unwrap();
        // Earlier output, separated from the dialog as it is on screen,
        // is not part of it.
        let b = question(&lines("noise above\n\n\nProceed?\n❯ 1. Yes\n  2. No\n")).unwrap();
        assert_eq!(a.id, b.id);
        // The same title and options about a different command is a
        // different question (two Bash approvals in a row).
        let e = question(&lines("rm -rf build\nProceed?\n❯ 1. Yes\n  2. No\n")).unwrap();
        assert_ne!(a.id, e.id);
        let c = question(&lines("Delete it?\n❯ 1. Yes\n  2. No\n")).unwrap();
        assert_ne!(a.id, c.id);
        // Moving the highlight is the same question (the answer still fits).
        let d = question(&lines("Proceed?\n  1. Yes\n❯ 2. No\n")).unwrap();
        assert_eq!(a.id, d.id);
    }

    #[test]
    fn activity_reads_the_status_line() {
        let s = lines("output\n✻ Running the tests… (42s · ↑ 1.2k tokens · esc to interrupt)\n\n❯ \n");
        assert_eq!(activity(&s).as_deref(), Some("Running the tests"));
        assert_eq!(activity(&lines("idle screen\n❯ ")), None);
    }

    #[test]
    fn elapsed_reads_the_spinner_and_not_a_command_counter() {
        let s = lines("  ⎿  until grep -… (7m 58s · 2 lines)\n     (ctrl+b to run in background)\n\n✢ Forming… (16m 31s · ↓ 14.8k tokens)\n  ⎿  Tip\n❯ \n");
        assert_eq!(elapsed_ms(&s), Some((16 * 60 + 31) * 1000));
        assert_eq!(elapsed_ms(&lines("✻ Running… (1h 2m 3s · esc to interrupt)")), Some(3_723_000));
        assert_eq!(elapsed_ms(&lines("✻ Running… (42s)")), Some(42_000));
        assert_eq!(elapsed_ms(&lines("     pgrep -… (7m 58s · 2 lines)\n● Read… (2 files)\n✻ Cooked for 3m 2s")), None);
    }

    #[test]
    fn render_replays_escape_sequences_into_lines() {
        let bytes = b"\x1b[2J\x1b[Hhello\r\nwor\x1b[1;1HH\x1b[2;4Hld\x1b[31m!\x1b[0m";
        let screen = render(bytes, 5, 20);
        assert_eq!(screen[0], "Hello");
        assert_eq!(screen[1], "world!");
        assert_eq!(screen.len(), 5);
    }

    // Codex and Antigravity prompt shapes, retyped from the screens their
    // TUIs draw (Codex 0.154, agy 1.5) with placeholder paths. What makes
    // each hard is named on its test.

    /// Codex's command approval: two lines end in '?', and the last is the
    /// "Reason:" field, not the question. Labels carry key hints.
    #[test]
    fn codex_command_approval() {
        let screen = lines(
            "\
• Running touch notes.txt

  Would you like to run the following command?

  Environment: local

  Reason: May I create the requested notes.txt file?

  $ touch notes.txt

› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with `touch notes.txt` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel",
        );
        let q = question(&screen).expect("a question");
        assert_eq!(q.kind, "command");
        assert_eq!(q.title, "Would you like to run the following command?");
        assert!(q.body.contains("Reason: May I create the requested notes.txt file?"), "{}", q.body);
        assert!(q.body.contains("$ touch notes.txt"), "{}", q.body);
        let labels: Vec<_> = q.options.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(labels, [
            "Yes, proceed",
            "Yes, and don't ask again for commands that start with `touch notes.txt`",
            "No, and tell Codex what to do differently",
        ]);
        assert!(q.options[0].selected);
        assert_eq!(keys(&q.options[0]), b"\r");
        assert_eq!(keys(&q.options[2]), b"\x1b[B\x1b[B\r");
    }

    /// Codex's request_user_input (0.177): one question per screen under a
    /// `Question 1/2` line. With the rollout's questions it is a quiz the
    /// phone answers at once; once one after it is answered, it is not.
    #[test]
    fn codex_questions_are_a_quiz() {
        use crate::wire::QuizChoice;
        let screen = |n: usize, left: usize, q: &str, opts: [&str; 2]| lines(&format!("\
  Question {n}/2 ({left} unanswered)
  {q}

  › 1. {}  First.
    2. {}  Second.
    3. None of the above  Optionally, add details in notes (tab)

  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt", opts[0], opts[1]));
        let item = |q: &str, a: &str, b: &str| QuizItem {
            header: String::new(), question: q.into(), multi: false,
            options: vec![QuizChoice { label: a.into(), ..Default::default() }, QuizChoice { label: b.into(), ..Default::default() }],
        };
        let items = vec![item("Which language?", "Python", "Ruby"), item("What output?", "Hello", "Salut")];
        assert_eq!(codex_quiz_progress(&screen(1, 2, "Which language?", ["Python", "Ruby"])), Some((0, 2, 2)));

        let s1 = screen(1, 2, "Which language?", ["Python", "Ruby"]);
        let mut q = question(&s1).expect("a question");
        assert_eq!(q.title, "Which language?");
        attach_codex_quiz(&mut q, &s1, items.clone());
        let quiz = q.quiz.expect("both questions");
        assert_eq!((quiz.cursor, quiz.items.len(), quiz.flow.as_str()), (0, 2, "codex"));

        // On the second, only the second is left to answer.
        let s2 = screen(2, 1, "What output?", ["Hello", "Salut"]);
        let mut q = question(&s2).unwrap();
        attach_codex_quiz(&mut q, &s2, items.clone());
        assert_eq!(q.quiz.unwrap().items[0].question, "What output?");

        // Back on the first with the second answered: one screen at a time.
        let mut q = question(&screen(1, 1, "Which language?", ["Python", "Ruby"])).unwrap();
        attach_codex_quiz(&mut q, &screen(1, 1, "Which language?", ["Python", "Ruby"]), items.clone());
        assert!(q.quiz.is_none());
        // Other questions than the rollout's: no quiz.
        let mut q = question(&s1).unwrap();
        attach_codex_quiz(&mut q, &s1, vec![item("Something else?", "A", "B"), items[1].clone()]);
        assert!(q.quiz.is_none());
    }

    /// agy's ask_question (1.5.30): `Question 1/2: ...` with its options and
    /// a Write-in row; the footer says Select, or Submit All on the last.
    #[test]
    fn agy_questions_are_a_quiz() {
        use crate::wire::QuizChoice;
        let screen = |n: usize, q: &str, a: &str, b: &str, foot: &str| lines(&format!("\
? Which language?
? Which greeting?
Question
────────────────────────────────────────
Question {n}/2: {q}
> 1. (Recommended) {a}
  2. {b}
  3. Write-in...
  ↑/↓ Navigate · → Next · {foot} · esc Skip"));
        let item = |q: &str, a: &str, b: &str| QuizItem {
            header: String::new(), question: q.into(), multi: false,
            options: vec![QuizChoice { label: format!("(Recommended) {a}"), ..Default::default() }, QuizChoice { label: b.into(), ..Default::default() }],
        };
        let items = vec![item("Which language?", "Python", "Ruby"), item("Which greeting?", "Hello", "Salut")];
        let s1 = screen(1, "Which language?", "Python", "Ruby", "enter Select");
        let mut q = question(&s1).expect("a question");
        attach_agy_quiz(&mut q, &s1, items.clone());
        assert_eq!(q.title, "Which language?");
        let quiz = q.quiz.expect("both");
        assert_eq!((quiz.cursor, quiz.items.len(), quiz.flow.as_str()), (0, 2, "agy"));
        let s2 = screen(2, "Which greeting?", "Hello", "Salut", "enter Submit All");
        let mut q = question(&s2).unwrap();
        attach_agy_quiz(&mut q, &s2, items.clone());
        assert_eq!(q.quiz.unwrap().items.len(), 1);
        // A multi-select one is left to the screen.
        let mut multi = items.clone();
        multi[1].multi = true;
        let mut q = question(&s1).unwrap();
        attach_agy_quiz(&mut q, &s1, multi);
        assert!(q.quiz.is_none());
        // Not agy's question footer: nothing.
        assert!(agy_quiz_progress(&lines("Question 1/2: Which language?\n> 1. Python")).is_none());
    }

    /// Codex's folder trust: no line ENDS in '?' (the explanation runs on
    /// after it), and the line above starts with '>' and holds a path.
    #[test]
    fn codex_folder_trust() {
        let screen = lines(
            "\
> You are in /Users/u/src/app

  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk of
  prompt injection. Trusting the directory allows project-local config, hooks, and exec policies to load.

› 1. Yes, continue
  2. No, quit

  Press enter to continue",
        );
        let q = question(&screen).expect("a question");
        assert_eq!(q.title, "Do you trust the contents of this directory?");
        assert!(q.body.contains("prompt injection"), "{}", q.body);
        assert_eq!(q.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Yes, continue", "No, quit"]);
        assert_eq!(keys(&q.options[1]), b"\x1b[B\r");
    }

    /// Antigravity's command approval: numbered, '>' marker, its own footer,
    /// and a long parenthetical that is part of a label, not a key hint.
    #[test]
    fn antigravity_command_approval() {
        let screen = lines(
            "\
Requesting permission for:
   rm -f old.js

Run this command?
> 1. Yes, run command
  2. Yes, and always allow in this conversation for commands that start with 'rm -f old.js'
  3. Yes, and always allow for commands that start with 'rm -f old.js' (Persist to settings.json)
  4. No, cancel
  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
        );
        let q = question(&screen).expect("a question");
        assert_eq!(q.kind, "command");
        assert_eq!(q.title, "Run this command?");
        assert_eq!(q.body, "Requesting permission for:\nrm -f old.js");
        assert_eq!(q.options.len(), 4);
        assert!(q.options[2].label.ends_with("(Persist to settings.json)"), "{}", q.options[2].label);
        assert_eq!(keys(&q.options[3]), b"\x1b[B\x1b[B\x1b[B\r");
    }

    /// Antigravity's folder trust: UNNUMBERED, so only its footer says it
    /// is a menu to confirm.
    #[test]
    fn antigravity_folder_trust() {
        let screen = lines(
            "\
Accessing workspace:
/Users/u/src/app

Do you trust the contents of this project?
Antigravity CLI requires permission to read, edit, and execute files here.

> Yes, I trust this folder
  No, exit

  ↑/↓ Navigate · enter Confirm",
        );
        let q = question(&screen).expect("a question");
        assert_eq!(q.kind, "menu");
        assert_eq!(q.title, "Do you trust the contents of this project?");
        assert_eq!(q.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Yes, I trust this folder", "No, exit"]);
        assert!(q.options[0].selected);
        assert_eq!(keys(&q.options[1]), b"\x1b[B\r");
    }

    /// A question that LOOKS like a field is still the title when it is the
    /// only question there.
    #[test]
    fn a_field_shaped_question_alone_is_the_title() {
        let screen = lines(
            "\
Database: Postgres or SQLite?
❯ 1. Postgres
  2. SQLite",
        );
        assert_eq!(question(&screen).unwrap().title, "Database: Postgres or SQLite?");
    }

    #[test]
    fn key_hints_are_stripped_and_asides_kept() {
        assert_eq!(strip_key_hint("Yes, proceed (y)"), "Yes, proceed");
        assert_eq!(strip_key_hint("No (esc)"), "No");
        assert_eq!(strip_key_hint("Keep it (Persist to settings.json)"), "Keep it (Persist to settings.json)");
        assert_eq!(strip_key_hint("Run tests (all)"), "Run tests");
        assert_eq!(strip_key_hint("Plain"), "Plain");
    }

    /// agy in a narrow pane wraps long option labels to column 0. The
    /// wrapped text belongs to the option above, and the menu still reads.
    #[test]
    fn antigravity_options_wrapped_in_a_narrow_pane() {
        let screen = lines(
            "\
Requesting permission for:
   rm -f old.js
Run this command?
> 1. Yes, run command
  2. Yes, and always allow in this conversation for commands that start with 'rm
-f old.js'
  3. Yes, and always allow for commands that start with 'rm -f old.js' (Persist
to settings.json)
  4. No, cancel
  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
        );
        let q = question(&screen).expect("a question");
        assert_eq!(q.title, "Run this command?");
        let labels: Vec<_> = q.options.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(labels, [
            "Yes, run command",
            "Yes, and always allow in this conversation for commands that start with 'rm -f old.js'",
            "Yes, and always allow for commands that start with 'rm -f old.js' (Persist to settings.json)",
            "No, cancel",
        ]);
        assert_eq!(keys(&q.options[3]), b"\x1b[B\x1b[B\x1b[B\r");
    }

    /// Claude's folder trust: its question runs on mid-line after a
    /// "Quick safety check:" label, and nothing else on screen is one.
    #[test]
    fn claude_folder_trust_titles_its_question() {
        let screen = lines(
            "\
 Accessing workspace:

 /Users/u/src/app

 Quick safety check: Is this a project you created or one you trust? (Like your
 own code, a well-known open source project, or work from your team). If not,
 take a moment to review what's in this folder first.

 ❯ 1. Yes, I trust this folder
   2. No, exit

 Enter to confirm · Esc to cancel",
        );
        let q = question(&screen).expect("a question");
        assert_eq!(q.title, "Is this a project you created or one you trust?");
        assert!(q.body.contains("Quick safety check"), "{}", q.body);
    }

    /// Codex's update menu shows a release-notes link: a link on screen is
    /// not a request to fetch it.
    #[test]
    fn a_menu_with_a_link_is_not_a_fetch() {
        let screen = lines(
            "\
  Update available! 0.1.0 -> 0.2.0
  Release notes: https://example.com/releases/latest

› 1. Update now
  2. Skip
  3. Skip until next version

  Press enter to continue",
        );
        let q = question(&screen).expect("a question");
        assert_eq!(q.kind, "menu");
        assert_eq!(q.options[1].label, "Skip");
    }

    #[test]
    fn agy_voice_reads_the_box() {
        // Antigravity 1.6.1's frame, retyped: history, the box between two
        // rules, then its voice status row.
        let rule = "─".repeat(40);
        let frame = |input: &str, status: &str| -> Vec<String> {
            let mut l: Vec<String> = vec!["> earlier prompt".into(), "  an answer".into(), "─".repeat(20), "> older".into(), rule.clone(), input.into(), rule.clone()];
            if !status.is_empty() {
                l.push(status.into());
                l.push(rule.clone());
            }
            l
        };
        let v = agy_voice(&frame(">", "● Recording 00:02  enter or f5 to insert · esc to discard"));
        assert_eq!(v, AgentVoice { input: Some("".into()), busy: true, in_call: false });
        let v = agy_voice(&frame("> What is the capital of", "○ Recording 00:04  enter or f5 to insert · esc to discard"));
        assert_eq!(v, AgentVoice { input: Some("What is the capital of".into()), busy: true, in_call: false });
        let v = agy_voice(&frame("> What is it?", "  Finishing up... enter or f5 to insert what you have · esc to discard"));
        assert!(v.busy && !v.in_call);
        let v = agy_voice(&frame("> What is it?", ""));
        assert_eq!(v, AgentVoice { input: Some("What is it?".into()), busy: false, in_call: false });
        for hint in ["f7 hang up", "esc hang up"] {
            let v = agy_voice(&frame(">", &format!("  ● Live 00:08 · speaking · f6 mute · {hint}")));
            assert_eq!(v, AgentVoice { input: Some("".into()), busy: false, in_call: true });
        }
        // The empty box's placeholder reads as text: the caller strips what was there before.
        assert_eq!(agy_voice(&frame("> Auto mode: edits auto-approved", "")).input.as_deref(), Some("Auto mode: edits auto-approved"));
        assert_eq!(agy_voice(&["no box".into()]).input, None);
        assert!(voice_of("agy").is_some() && voice_of("antigravity").is_some() && voice_of("claude").is_some() && voice_of("gemini").is_none());
    }

    #[test]
    fn a_call_shows_in_a_narrow_terminal() {
        // As the real agents shorten their rows (2.1.355, 1.6.2, 0.179).
        let rule = "─".repeat(30);
        for row in ["  ✔ Call · listening · ctrl+x h to hang up", "  ✔ Call · listening", "  … Call · connecting…", "  ◯ Call muted"] {
            assert!(claude_voice(&lines(&format!("{rule}\n❯ \n{rule}\n{row}"))).in_call, "{row}");
        }
        for row in ["⏺ Call muted", "- Call · later", "  ⏵⏵ auto mode on"] {
            assert!(!claude_voice(&lines(&format!("{rule}\n❯ \n{rule}\n{row}"))).in_call, "{row}");
        }
        for row in ["  ● Live 00:09 · listening · f6 mute · esc h…", "  ● Live 00:11 · muted · f6 un…"] {
            assert!(agy_voice(&lines(&format!("{rule}\n> hi\n{rule}\n{row}\n{rule}"))).in_call, "{row}");
        }
        for row in [" voice ●  f9 mute     /voice stop", " voice ◌  f9 unmute   /voice stop"] {
            assert!(codex_voice(&lines(&format!("{rule}\n{row}\n   mic ▁▁\n› hi\n{rule}"))).in_call, "{row}");
        }
    }

    #[test]
    fn codex_voice_sees_its_call() {
        // Codex 0.179's composer, retyped.
        let rule = "─".repeat(40);
        let idle = lines(&format!("• Two plus two is four.\n{rule}\n› Ask Codex to do anything\n{rule}\n  ? for shortcuts"));
        assert_eq!(codex_voice(&idle), AgentVoice { input: Some("Ask Codex to do anything".into()), busy: false, in_call: false });
        for st in ["⠋ connecting", "● listening", "● speaking"] {
            let call = lines(&format!("{rule}\n voice {st}          f9 mute     /voice stop\n   mic ▁▁▁▁  codex ▁▁▁▁\n› \n{rule}"));
            let v = codex_voice(&call);
            assert!(v.in_call && v.input.as_deref() == Some(""), "{st}");
        }
        // A transcript line that mentions the command is not the status row.
        let said = lines(&format!("• Use /voice mute to mute or /voice stop to stop.\n{rule}\n› hi\n{rule}"));
        assert!(!codex_voice(&said).in_call);
        assert_eq!(codex_voice(&lines("no prompt")).input, None);
    }

    #[test]
    fn claude_voice_reads_the_box() {
        let rule = "─".repeat(40);
        let screen = |above: &str, input: &[&str], footer: &str| {
            let mut l = vec!["⏺ earlier".to_string(), format!("{:>40}", above), rule.clone()];
            l.extend(input.iter().map(|s| s.to_string()));
            l.extend([rule.clone(), footer.to_string()]);
            l
        };
        let v = claude_voice(&screen("listening…", &["❯ What is the capital of▄"], "  ⏵⏵ auto mode on"));
        assert_eq!(v, AgentVoice { input: Some("What is the capital of".into()), busy: true, in_call: false });
        let v = claude_voice(&screen("Transcribing…", &["❯ a long sentence that", "  wraps onto a second row"], ""));
        assert_eq!(v.input.as_deref(), Some("a long sentence that wraps onto a second row"));
        assert!(v.busy);
        let v = claude_voice(&screen("", &["❯ "], "  ✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up"));
        assert_eq!(v, AgentVoice { input: Some("".into()), busy: false, in_call: true });
        // "listening…" in the conversation is not the status.
        let mut l = screen("", &["❯ done"], "");
        l.insert(0, "the model said listening…".into());
        assert!(!claude_voice(&l).busy);
        assert_eq!(claude_voice(&["no box".into()]).input, None);
        // The rule above can carry the session's name.
        let named = vec!["──────────────── claude-2 ─".to_string(), "❯ hello".into(), rule.clone()];
        assert_eq!(claude_voice(&named).input.as_deref(), Some("hello"));
        // No closing rule yet: the footer under the box is not its text.
        let open = vec![rule.clone(), "❯ ".into(), "".into(), "  █ · ← 3 agents".into()];
        assert_eq!(claude_voice(&open).input.as_deref(), Some(""));
        // The meter drawn at the start of an empty box.
        assert_eq!(claude_voice(&screen("listening…", &["❯ ▆"], "")).input.as_deref(), Some(""));
    }

    #[test]
    fn a_repeated_character_is_drawn_as_many_times() {
        // Claude Code's box with a named session: both rules use REP.
        let frame = "\x1b[2J\x1b[2H\x1b[38;2;136;136;136m─\x1b[17b my-task ─\r\x1b[B\x1b[m❯ hi\r\x1b[B\x1b[38;2;136;136;136m─\x1b[28b─\x1b[m";
        let lines = render(frame.as_bytes(), 6, 30);
        assert_eq!(lines[1], format!("{} my-task ─", "─".repeat(18)));
        assert_eq!(lines[3], "─".repeat(30));
        assert_eq!(claude_voice(&lines).input.as_deref(), Some("hi"));
        // Split anywhere, it is the same screen.
        for cut in 1..frame.len() {
            let mut s = Screen::new(6, 30);
            s.feed(&frame.as_bytes()[..cut]);
            s.feed(&frame.as_bytes()[cut..]);
            assert_eq!(s.lines(), lines, "cut at {cut}");
        }
        // A title's or a link's text is not the last character, no count is one.
        assert_eq!(render(b"a\x1b]0;title\x07\x1b[2b\x1b]8;;\x1b\\\x1b[b", 2, 20)[0], "aaaa");
        assert_eq!(render(b"\x1b[5bok", 2, 20)[0], "ok");
    }

    #[test]
    fn a_live_screen_keeps_what_a_tail_loses() {
        // A whole frame, then the cell-by-cell updates Claude Code sends
        // while its meter moves: the tail alone has no box.
        let frame = "\x1b[H\x1b[2J\x1b[3;1H────────────\x1b[4;1H❯ hello\x1b[5;1H────────────";
        let meter = "\x1b[H\r\x1b[2C\x1b[1B\u{2585}".repeat(50);
        let mut live = Screen::new(6, 20);
        live.feed(frame.as_bytes());
        live.feed(meter.as_bytes());
        assert_eq!(claude_voice(&live.lines()).input.as_deref(), Some("hello"));
        assert_eq!(claude_voice(&render(meter.as_bytes(), 6, 20)).input, None);
        // Following the PTY's size keeps it.
        live.resize(8, 30);
        assert_eq!(live.lines().len(), 8);
        assert_eq!(claude_voice(&live.lines()).input.as_deref(), Some("hello"));
    }
}

