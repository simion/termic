//! An agent's plan, one per task (`termic plan`, MCP `plan_write`): the
//! steps it means to take and how far it got, shown as progress in the
//! task's footer, on its sidebar row and in the phone's Plan tab.
//!
//! Kept in `<global dir>/plans/<task id>.json`, outside the worktree, and in
//! memory: the phone's task list reads it every second. Lists written
//! before the rename sit in `todos/` and are read from there until rewritten.

use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

pub use termic_proto::PlanItem as Item;

pub const MAX_ITEMS: usize = 50;
pub const MAX_CHARS: usize = 200;
pub const STATUSES: [&str; 3] = ["pending", "in_progress", "completed"];

/// Loaded lists by task id; a task not in it is read from disk on first use.
static CACHE: std::sync::LazyLock<Mutex<HashMap<String, Vec<Item>>>> = std::sync::LazyLock::new(Default::default);

fn id_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 80 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn path_in(dir: &str, task: &str) -> Option<PathBuf> {
    id_ok(task).then(|| crate::global_dir().ok().map(|d| d.join(dir).join(format!("{task}.json")))).flatten()
}

fn path(task: &str) -> Option<PathBuf> {
    path_in("plans", task)
}

/// Where lists lived before the rename (2.5.25).
fn legacy_path(task: &str) -> Option<PathBuf> {
    path_in("todos", task)
}

pub fn get(task: &str) -> Vec<Item> {
    let mut c = CACHE.lock().unwrap();
    if let Some(v) = c.get(task) {
        return v.clone();
    }
    let v: Vec<Item> = path(task)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .or_else(|| legacy_path(task).and_then(|p| std::fs::read_to_string(p).ok()))
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    c.insert(task.into(), v.clone());
    v
}

/// Replace the list, after checking it; tells the windows.
pub fn put(task: &str, items: Vec<Item>) -> Result<Vec<Item>, String> {
    check(&items)?;
    let p = path(task).ok_or_else(|| format!("bad task id {task:?}"))?;
    if let Some(old) = legacy_path(task) {
        let _ = std::fs::remove_file(old);
    }
    if items.is_empty() {
        let _ = std::fs::remove_file(&p);
    } else {
        std::fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
        crate::write_atomic(&p, &serde_json::to_vec_pretty(&items).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    }
    CACHE.lock().unwrap().insert(task.into(), items.clone());
    crate::server_projects::emit_all("plans://changed", Changed { task: task.into(), items: items.clone() });
    Ok(items)
}

#[derive(Clone, Serialize)]
struct Changed {
    task: String,
    items: Vec<Item>,
}

fn check(items: &[Item]) -> Result<(), String> {
    if items.len() > MAX_ITEMS {
        return Err(format!("at most {MAX_ITEMS} items"));
    }
    for i in items {
        if i.text.trim().is_empty() {
            return Err("an item has no text".into());
        }
        if i.text.chars().count() > MAX_CHARS || i.text.contains('\n') {
            return Err(format!("an item is one line of at most {MAX_CHARS} characters"));
        }
        if !STATUSES.contains(&i.status.as_str()) {
            return Err(format!("status {:?}: use pending, in_progress or completed", i.status));
        }
    }
    Ok(())
}

pub fn item(text: &str) -> Item {
    Item { text: text.trim().into(), status: "pending".into() }
}

/// What `termic plan` does to a list. `n` is 1-based, as the list prints.
pub fn apply(mut items: Vec<Item>, op: &termic_proto::PlanOp) -> Result<Vec<Item>, String> {
    use termic_proto::PlanOp as Op;
    let at = |items: &Vec<Item>, n: usize| -> Result<usize, String> {
        (1..=items.len()).contains(&n).then(|| n - 1).ok_or_else(|| format!("no item {n}: the list has {}", items.len()))
    };
    match op {
        Op::List => {}
        Op::Set { items: new } => items = new.clone(),
        Op::Add { texts } => items.extend(texts.iter().map(|t| item(t))),
        Op::Start { n } => {
            let i = at(&items, *n)?;
            items[i].status = "in_progress".into();
        }
        Op::Done { n } => {
            let i = at(&items, *n)?;
            items[i].status = "completed".into();
        }
        Op::Remove { n } => {
            let i = at(&items, *n)?;
            items.remove(i);
        }
        Op::ClearDone => items.retain(|i| i.status != "completed"),
        Op::Clear => items.clear(),
    }
    Ok(items)
}

#[tauri::command]
pub async fn plans_all() -> HashMap<String, Vec<Item>> {
    let Ok(root) = crate::global_dir() else { return HashMap::new() };
    ["plans", "todos"]
        .iter()
        .filter_map(|d| std::fs::read_dir(root.join(d)).ok())
        .flat_map(|rd| rd.flatten())
        .filter_map(|e| e.file_name().to_str()?.strip_suffix(".json").map(String::from))
        .map(|t| (t.clone(), get(&t)))
        .filter(|(_, v)| !v.is_empty())
        .collect()
}

#[tauri::command]
pub async fn plans_clear_done(task_id: String) -> Result<Vec<Item>, String> {
    put(&task_id, apply(get(&task_id), &termic_proto::PlanOp::ClearDone)?)
}

/// Deletes the whole list: the person's call from the Plan panel.
#[tauri::command]
pub async fn plans_clear(task_id: String) -> Result<Vec<Item>, String> {
    put(&task_id, vec![])
}

#[cfg(test)]
mod tests {
    use super::*;
    use termic_proto::PlanOp as Op;

    #[test]
    fn the_cli_steps_change_the_list_by_its_numbers() {
        let l = apply(vec![], &Op::Set { items: vec![item("a"), item("b"), item("c")] }).unwrap();
        let l = apply(l, &Op::Start { n: 2 }).unwrap();
        assert_eq!(l[1].status, "in_progress");
        let l = apply(l, &Op::Done { n: 1 }).unwrap();
        let l = apply(l, &Op::Add { texts: vec!["d".into()] }).unwrap();
        assert_eq!(l.iter().map(|i| i.status.as_str()).collect::<Vec<_>>(), ["completed", "in_progress", "pending", "pending"]);
        assert!(apply(l.clone(), &Op::Done { n: 5 }).unwrap_err().contains("no item 5"));
        assert!(apply(l.clone(), &Op::Start { n: 0 }).is_err());
        let l = apply(l, &Op::ClearDone).unwrap();
        assert_eq!(l.iter().map(|i| i.text.as_str()).collect::<Vec<_>>(), ["b", "c", "d"]);
        let l = apply(l, &Op::Remove { n: 1 }).unwrap();
        assert_eq!(l.len(), 2);
        assert!(apply(l, &Op::Clear).unwrap().is_empty());
    }

    #[test]
    fn a_bad_list_is_refused() {
        assert!(check(&[Item { text: "x".into(), status: "doing".into() }]).is_err());
        assert!(check(&[item(" ")]).is_err());
        assert!(check(&[item("a\nb")]).is_err());
        assert!(check(&vec![item("x"); MAX_ITEMS + 1]).is_err());
        assert!(check(&[item("ok")]).is_ok());
    }
}
