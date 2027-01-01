//! What agents show the user (`termic show`, MCP `show_user`, Claude's own
//! SendUserFile): pictures and files, per task, for the task's Shown tab and
//! the phone's chat (docs/remote.md, Pictures and files).
//!
//! The file is COPIED in: a screenshot in /tmp is overwritten by the next one
//! before anybody looks. Kept in `<global dir>/shown/<task id>/`, outside the
//! worktree (so never in git) and inside the data dir a caged agent cannot
//! read. A client asks for an ID out of the index, never for a path.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use termic_remote::wire::{Turn, TurnFile};

/// A phone holds a file whole in memory, a video goes to its disk piece by
/// piece (and only once it is tapped), so a video may be bigger.
const MAX_FILE: u64 = 20 * 1024 * 1024;
const MAX_VIDEO: u64 = 100 * 1024 * 1024;
pub const MAX_PER_CALL: usize = 10;
pub const CAPTION_CHARS: usize = 500;
/// The oldest go past either.
const KEEP_FILES: usize = 100;
const KEEP_BYTES: u64 = 400 * 1024 * 1024;
/// One answer to a client: small, so a big file leaves room for the rest of
/// the connection's traffic between its pieces.
pub const CHUNK: usize = 192 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Item {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub caption: String,
    /// RFC 3339, UTC, as transcripts write it.
    pub at: String,
    /// Claude's SendUserFile: its place in the chat is the call itself.
    pub from_chat: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
struct Index {
    items: Vec<Item>,
    /// The tab was closed; the next file brings it back.
    hidden: bool,
}

/// Several agents and the webview write one index.
static LOCK: Mutex<()> = Mutex::new(());

fn root() -> Result<PathBuf, String> {
    Ok(crate::global_dir().map_err(|e| e.to_string())?.join("shown"))
}

fn id_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 80 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn dir_in(root: &Path, task: &str) -> Result<PathBuf, String> {
    if !id_ok(task) { return Err(format!("bad task id {task:?}")); }
    Ok(root.join(task))
}

fn index_in(dir: &Path) -> Index {
    std::fs::read_to_string(dir.join("index.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save_in(dir: &Path, ix: &Index) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(ix).map_err(|e| e.to_string())?;
    crate::write_atomic(&dir.join("index.json"), &json).map_err(|e| e.to_string())
}

/// What a client does with it, by name: a picture is drawn, the rest is named.
pub fn mime_of(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("html" | "htm") => "text/html",
        Some("md" | "txt" | "log" | "json" | "csv" | "yaml" | "yml" | "toml" | "diff" | "patch") => "text/plain",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("zip") => "application/zip",
        _ => "application/octet-stream",
    }
}

fn max_of(name: &str) -> u64 { if mime_of(name).starts_with("video/") { MAX_VIDEO } else { MAX_FILE } }

fn too_big(src: &Path, max: u64) -> String { format!("{} is over {} MB", src.display(), max / 1024 / 1024) }

/// The file on disk: its id alone, so a name can hold anything.
fn blob(dir: &Path, id: &str) -> PathBuf { dir.join(format!("{id}.bin")) }

fn add_in(root: &Path, task: &str, id: &str, src: &Path, caption: &str, at: String, from_chat: bool) -> Result<Item, String> {
    use std::io::Read as _;
    let shown = src.display();
    let name: String = src.file_name().map(|n| n.to_string_lossy().chars().filter(|c| !c.is_control()).take(120).collect()).unwrap_or_default();
    // By the whole name: a long one is cut before its extension.
    let whole = src.to_string_lossy();
    let max = max_of(&whole);
    // Opened once: what is measured is what is copied.
    let f = std::fs::File::open(src).map_err(|e| format!("cannot read {shown}: {e}"))?;
    let meta = f.metadata().map_err(|e| format!("cannot read {shown}: {e}"))?;
    if !meta.is_file() { return Err(format!("{shown} is not a file")); }
    if meta.len() > max { return Err(too_big(src, max)); }
    if meta.len() == 0 { return Err(format!("{shown} is empty")); }
    let dir = dir_in(root, task)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Straight to its place, never whole in memory. It can still be growing
    // (a recording), so the limit holds for the copy too.
    let to = blob(&dir, id);
    let copied = std::fs::File::create(&to).and_then(|mut out| std::io::copy(&mut f.take(max + 1), &mut out));
    let size = match copied {
        Ok(n) if n > 0 && n <= max => n,
        other => {
            let _ = std::fs::remove_file(&to);
            return Err(match other {
                Ok(0) => format!("{shown} is empty"),
                Ok(_) => too_big(src, max),
                Err(e) => format!("cannot copy {shown}: {e}"),
            });
        }
    };
    let item = Item {
        id: id.into(),
        mime: mime_of(&whole).into(),
        name,
        size,
        caption: caption.trim().chars().take(CAPTION_CHARS).collect(),
        at,
        from_chat,
    };
    let mut ix = index_in(&dir);
    ix.items.push(item.clone());
    ix.hidden = false;
    let mut total: u64 = ix.items.iter().map(|i| i.size).sum();
    while ix.items.len() > KEEP_FILES || (total > KEEP_BYTES && ix.items.len() > 1) {
        let old = ix.items.remove(0);
        total -= old.size;
        let _ = std::fs::remove_file(blob(&dir, &old.id));
    }
    save_in(&dir, &ix)?;
    Ok(item)
}

/// All of them or none: an agent that misspelled the second path sends again.
pub fn add(task: &str, files: &[PathBuf], caption: &str) -> Result<Vec<Item>, String> {
    let _g = LOCK.lock().unwrap();
    let root = root()?;
    for f in files {
        let m = std::fs::metadata(f).map_err(|e| format!("cannot read {}: {e}", f.display()))?;
        if !m.is_file() { return Err(format!("{} is not a file", f.display())); }
        if m.len() == 0 { return Err(format!("{} is empty", f.display())); }
        let max = max_of(&f.to_string_lossy());
        if m.len() > max { return Err(too_big(f, max)); }
    }
    let at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let out = files.iter().map(|f| add_in(&root, task, &uuid::Uuid::new_v4().to_string(), f, caption, at.clone(), false)).collect::<Result<Vec<_>, _>>()?;
    changed(task);
    Ok(out)
}

fn changed(task: &str) { crate::server_projects::emit_all("shown://changed", task.to_string()); }

/// The bytes of one shown file from `at` on, one chunk, and its whole size.
fn read_in(root: &Path, task: &str, id: &str, at: u64) -> Result<(Vec<u8>, u64), String> {
    use std::io::{Read as _, Seek as _};
    let dir = dir_in(root, task)?;
    // Through the index: an id that names nothing shown opens nothing.
    let item = index_in(&dir).items.into_iter().find(|i| i.id == id).ok_or("that file is no longer there")?;
    let mut f = std::fs::File::open(blob(&dir, &item.id)).map_err(|_| "that file is no longer there")?;
    f.seek(std::io::SeekFrom::Start(at)).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    f.take(CHUNK as u64).read_to_end(&mut out).map_err(|e| e.to_string())?;
    Ok((out, item.size))
}

pub fn read(task: &str, id: &str, at: u64) -> Result<(Vec<u8>, u64), String> { read_in(&root()?, task, id, at) }

fn turn_file(i: &Item) -> TurnFile { TurnFile { id: i.id.clone(), name: i.name.clone(), mime: i.mime.clone(), size: i.size, src: String::new() } }

/// Put what was shown into a task's conversation, where it happened.
///
/// `caged`: the paths in the transcript were chosen by an agent this computer
/// keeps from reading some of them, so none is opened on its behalf.
fn merge_in(root: &Path, task: &str, turns: &mut Vec<Turn>, caged: bool) -> bool {
    let Ok(dir) = dir_in(root, task) else { return false };
    let mut ix = index_in(&dir);
    let mut grew = false;
    for t in turns.iter_mut().filter(|t| !t.files.is_empty()) {
        let sent = std::mem::take(&mut t.files);
        for f in sent {
            let have = ix.items.iter().find(|i| i.id == f.id).cloned();
            let item = match have {
                Some(i) => Some(i),
                None if caged || !id_ok(&f.id) || f.src.is_empty() => None,
                // Gone already, or never a file: the call still shows as a call.
                None => add_in(root, task, &f.id, Path::new(&f.src), &t.text, t.ts.clone().unwrap_or_default(), true)
                    .ok().inspect(|_| { grew = true; ix = index_in(&dir); }),
            };
            if let Some(i) = item { t.files.push(turn_file(&i)); }
        }
        if !t.files.is_empty() {
            t.role = "assistant".into();
            t.tool = None;
            t.detail = None;
            if t.text.is_empty() { t.text = names(&t.files); }
        }
    }
    // One card per call: its files share a time and a caption.
    let oldest = turns.iter().find_map(|t| t.ts.clone());
    let full = turns.len() >= termic_remote::transcript::TRANSCRIPT_TURNS;
    let own: Vec<&Item> = ix.items.iter().filter(|i| !i.from_chat).collect();
    for group in own.chunk_by(|a, b| a.at == b.at && a.caption == b.caption) {
        let at = &group[0].at;
        // Older than the conversation this carries.
        if full && oldest.as_ref().is_some_and(|o| at < o) { continue; }
        let files: Vec<TurnFile> = group.iter().map(|i| turn_file(i)).collect();
        let text = if group[0].caption.is_empty() { names(&files) } else { group[0].caption.clone() };
        // After the last turn that came before it. A turn with no time (some
        // agents' have none) goes with the one before it.
        let place = turns.iter().rposition(|t| t.ts.as_ref().is_some_and(|ts| ts <= at)).map(|i| i + 1);
        let place = place.unwrap_or(if oldest.is_some() { 0 } else { turns.len() });
        turns.insert(place, Turn { role: "assistant".into(), text, ts: Some(at.clone()), files, ..Default::default() });
    }
    grew
}

pub fn merge(task: &str, turns: &mut Vec<Turn>, caged: bool) {
    let _g = LOCK.lock().unwrap();
    let Ok(root) = root() else { return };
    if merge_in(&root, task, turns, caged) { changed(task); }
}

fn names(files: &[TurnFile]) -> String { files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join(", ") }

/// With the task, for good.
pub fn forget(task: &str) {
    if let Ok(d) = root().and_then(|r| dir_in(&r, task)) { let _ = std::fs::remove_dir_all(d); }
}

// ── the hint ──────────────────────────────────────────────────────────

/// What Claude reads with a prompt sent from a phone (agent_hooks.rs, its
/// prompt hook prints this file once and removes it).
const HINT: &str = "The user sent this prompt from their phone, through Termic, and cannot see your screen or files. If something is worth looking at (a UI you changed, a chart, a picture), send it with the show_user MCP tool or `\"$TERMIC_CLI\" show <file> --caption \"...\"`.\n";
const HINT_LIFE: std::time::Duration = std::time::Duration::from_secs(600);

pub fn hint_file(task: &str) -> Option<PathBuf> {
    id_ok(task).then(|| crate::global_dir().ok().map(|d| d.join("hints").join(task))).flatten()
}

/// A phone sends this task a prompt. Taken back when nothing read it (an
/// agent without the hook), or a later prompt typed here would carry it.
pub fn hint(task: &str) {
    let Some(f) = hint_file(task) else { return };
    let _ = f.parent().map(std::fs::create_dir_all);
    if std::fs::write(&f, HINT).is_err() { return; }
    std::thread::spawn(move || {
        std::thread::sleep(HINT_LIFE);
        if f.metadata().and_then(|m| m.modified()).is_ok_and(|m| m.elapsed().is_ok_and(|e| e >= HINT_LIFE)) {
            let _ = std::fs::remove_file(f);
        }
    });
}

// ── the window ────────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct Listing { items: Vec<Item>, hidden: bool }

#[tauri::command]
pub async fn shown_list(task_id: String) -> Result<Listing, String> {
    let ix = index_in(&dir_in(&root()?, &task_id)?);
    Ok(Listing { items: ix.items, hidden: ix.hidden })
}

#[tauri::command]
pub async fn shown_read(task_id: String, id: String) -> Result<String, String> {
    let dir = dir_in(&root()?, &task_id)?;
    let item = index_in(&dir).items.into_iter().find(|i| i.id == id).ok_or("that file is no longer there")?;
    let bytes = std::fs::read(blob(&dir, &item.id)).map_err(|e| e.to_string())?;
    Ok(termic_remote::b64(&bytes))
}

#[tauri::command]
pub async fn shown_remove(task_id: String, id: String) -> Result<(), String> {
    let _g = LOCK.lock().unwrap();
    let dir = dir_in(&root()?, &task_id)?;
    let mut ix = index_in(&dir);
    if let Some(i) = ix.items.iter().position(|i| i.id == id) {
        let gone = ix.items.remove(i);
        let _ = std::fs::remove_file(blob(&dir, &gone.id));
        save_in(&dir, &ix)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn shown_hide(task_id: String, hidden: bool) -> Result<(), String> {
    let _g = LOCK.lock().unwrap();
    let dir = dir_in(&root()?, &task_id)?;
    let mut ix = index_in(&dir);
    if ix.items.is_empty() { return Ok(()); }
    ix.hidden = hidden;
    save_in(&dir, &ix)
}

/// A copy under its own name, for the default app or the Finder: what is kept
/// here is named by id.
#[tauri::command]
pub async fn shown_export(task_id: String, id: String) -> Result<String, String> {
    let dir = dir_in(&root()?, &task_id)?;
    let item = index_in(&dir).items.into_iter().find(|i| i.id == id).ok_or("that file is no longer there")?;
    let safe: String = item.name.chars().map(|c| if matches!(c, '/' | '\\' | ':') { '_' } else { c }).collect();
    let safe = if safe.trim_matches('.').is_empty() { "file".to_string() } else { safe };
    let out = std::env::temp_dir().join("termic-shown").join(&item.id);
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let out = out.join(safe);
    std::fs::copy(blob(&dir, &item.id), &out).map_err(|e| e.to_string())?;
    Ok(out.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(d: &Path, name: &str, body: &[u8]) -> PathBuf { let p = d.join(name); std::fs::write(&p, body).unwrap(); p }
    fn turn(role: &str, text: &str, ts: &str) -> Turn { Turn { role: role.into(), text: text.into(), ts: Some(ts.into()), ..Default::default() } }

    #[test]
    fn a_shown_file_is_a_copy_read_back_in_pieces_by_id_alone() {
        let d = tempfile::tempdir().unwrap();
        let body: Vec<u8> = (0..CHUNK + 10).map(|i| i as u8).collect();
        let src = put(d.path(), "shot.png", &body);
        let root = d.path().join("shown");
        let it = add_in(&root, "t1", "a-1", &src, " look ", "2026-12-01T10:00:00.000Z".into(), false).unwrap();
        assert_eq!((it.name.as_str(), it.mime.as_str(), it.caption.as_str(), it.size), ("shot.png", "image/png", "look", body.len() as u64));
        std::fs::remove_file(&src).unwrap();
        let (a, size) = read_in(&root, "t1", "a-1", 0).unwrap();
        let (b, _) = read_in(&root, "t1", "a-1", a.len() as u64).unwrap();
        assert_eq!(size as usize, body.len());
        assert_eq!([a, b].concat(), body);
        // Never a path, another task's file, or anything not in the index.
        for (t, i) in [("t1", "../t1/index"), ("t1", "index.json"), ("t2", "a-1"), ("../shown/t1", "a-1"), ("", "a-1"), ("t1", "")] {
            assert!(read_in(&root, t, i, 0).is_err(), "{t:?} {i:?}");
        }
    }

    #[test]
    fn a_folder_an_empty_file_and_a_huge_one_are_refused() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("shown");
        let go = |p: &Path| add_in(&root, "t", "x", p, "", String::new(), false);
        assert!(go(d.path()).is_err());
        assert!(go(&put(d.path(), "empty.png", b"")).is_err());
        assert!(go(&d.path().join("none.png")).is_err());
        let big = d.path().join("big.bin");
        std::fs::File::create(&big).unwrap().set_len(MAX_FILE + 1).unwrap();
        assert!(go(&big).unwrap_err().contains("20 MB"));
        // A video may be bigger, up to its own limit.
        let sized = |name: &str, n: u64| { let p = d.path().join(name); std::fs::File::create(&p).unwrap().set_len(n).unwrap(); p };
        assert!(go(&sized("long.mov", MAX_VIDEO + 1)).unwrap_err().contains("100 MB"));
        assert!(index_in(&root.join("t")).items.is_empty());
        assert!(!blob(&root.join("t"), "x").exists(), "nothing of a refused file stays");
        let (size, mime) = go(&sized("run.WEBM", MAX_FILE + 1)).map(|i| (i.size, i.mime)).unwrap();
        assert_eq!((size, mime.as_str()), (MAX_FILE + 1, "video/webm"));
        assert_eq!(blob(&root.join("t"), "x").metadata().unwrap().len(), MAX_FILE + 1);
    }

    #[test]
    fn the_oldest_files_go_past_the_limit() {
        let d = tempfile::tempdir().unwrap();
        let src = put(d.path(), "a.png", b"x");
        let root = d.path().join("shown");
        for i in 0..KEEP_FILES + 3 { add_in(&root, "t", &format!("f{i}"), &src, "", String::new(), false).unwrap(); }
        let ix = index_in(&root.join("t"));
        assert_eq!((ix.items.len(), ix.items[0].id.as_str()), (KEEP_FILES, "f3"));
        assert!(!blob(&root.join("t"), "f0").exists());
    }

    #[test]
    fn a_shown_file_lands_where_it_happened_in_the_conversation() {
        let d = tempfile::tempdir().unwrap();
        let src = put(d.path(), "a.png", b"x");
        let root = d.path().join("shown");
        for id in ["p1", "p2"] { add_in(&root, "t", id, &src, "before and after", "2026-12-01T10:00:05.000Z".into(), false).unwrap(); }
        let mut turns = vec![turn("user", "show me", "2026-12-01T10:00:00.000Z"), turn("assistant", "done", "2026-12-01T10:00:09.000Z")];
        merge_in(&root, "t", &mut turns, false);
        assert_eq!(turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(), ["show me", "before and after", "done"]);
        assert_eq!(turns[1].files.iter().map(|f| f.id.as_str()).collect::<Vec<_>>(), ["p1", "p2"], "one call, one card");
        // An agent whose transcript carries no times: at the end.
        let mut bare = vec![Turn { role: "assistant".into(), text: "hi".into(), ..Default::default() }];
        merge_in(&root, "t", &mut bare, false);
        assert_eq!(bare.len(), 2);
        assert!(!bare[1].files.is_empty());
    }

    #[test]
    fn claudes_own_file_tool_becomes_the_same_card_unless_the_task_is_caged() {
        let d = tempfile::tempdir().unwrap();
        let src = put(d.path(), "shot.png", b"png");
        let root = d.path().join("shown");
        let call = || vec![Turn { role: "tool".into(), text: "the fix".into(), tool: Some("SendUserFile".into()), ts: Some("2026-12-01T10:00:00.000Z".into()),
            files: vec![TurnFile { id: "toolu_1-0".into(), name: "shot.png".into(), mime: "image/png".into(), size: 3, src: src.display().to_string() }], ..Default::default() }];
        let mut caged = call();
        merge_in(&root, "t", &mut caged, true);
        assert!(caged[0].files.is_empty() && caged[0].role == "tool", "a caged agent's path was opened");
        let mut open = call();
        assert!(merge_in(&root, "t", &mut open, false), "the window is told about a new file");
        assert_eq!((open.len(), open[0].role.as_str(), open[0].files.len()), (1, "assistant", 1));
        assert!(open[0].files[0].src.is_empty(), "a path never leaves this computer");
        // Read again after the file is gone: from the copy, once.
        std::fs::remove_file(&src).unwrap();
        let mut again = call();
        assert!(!merge_in(&root, "t", &mut again, false));
        assert_eq!((again.len(), again[0].files.len()), (1, 1));
    }
}
