//! The CLI verbs about the app itself: `update`, `restart`, `caffeinate` and
//! `phone`. Sandboxed agents never reach them (`cli_policy::caged_gate` is an
//! allowlist) and paired computers reach only `caffeinate`
//! (`peers::drive_denied`).

use crate::caffeinate::{self, Mode};
use crate::cli_server::{CliHost, EventSink, HEARTBEAT_EVERY, RESTART_AFTER_REPLY};
use crate::peers::{self, Node};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use termic_proto::{self as proto, Command, ErrorCode, PhoneOp, Reply, ReplyData, Request, StreamEvent};

pub(crate) fn handle(req: &Request, app: &AppHandle, host: &dyn CliHost, sink: &mut dyn EventSink) -> Reply {
    let done = match &req.cmd {
        Command::Update { download } => update(&req.id, app, *download, sink).map(ReplyData::Update),
        Command::Restart { commit } => restart(app, host, *commit).map(ReplyData::Restart),
        Command::Caffeinate { set } => caffeinate(app, set.as_ref()).map(ReplyData::Caffeinate),
        Command::Phone { op } => phone(&req.id, app, host, op, sink).map(ReplyData::Phones),
        _ => Err("not an app verb".into()),
    };
    match done {
        Ok(d) => Reply::ok(&req.id, d),
        Err(e) => Reply::err(&req.id, ErrorCode::BadRequest, e),
    }
}

fn update(id: &str, app: &AppHandle, download: bool, sink: &mut dyn EventSink) -> Result<proto::UpdateData, String> {
    let (tx, rx) = mpsc::channel();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = tx.send(crate::updates::cli_update(&app, download).await);
    });
    loop {
        match rx.recv_timeout(HEARTBEAT_EVERY) {
            Ok(done) => return done,
            // A caller that left does not stop the download: it is wanted anyway.
            Err(mpsc::RecvTimeoutError::Timeout) => { let _ = sink.emit(&StreamEvent::heartbeat(id)); }
            Err(e) => return Err(e.to_string()),
        }
    }
}

fn restart(app: &AppHandle, host: &dyn CliHost, commit: bool) -> Result<proto::RestartData, String> {
    // Said now: after the reply there is nobody left to tell.
    #[cfg(target_os = "macos")]
    if crate::updates::own_bundle().is_none() {
        return Err("this Termic does not run from an .app, so it cannot start itself again".into());
    }
    if commit {
        RESTART_AFTER_REPLY.with(|f| f.set(true));
    }
    Ok(proto::RestartData {
        restarting: commit,
        live_agents: host.live_agent_counts().1,
        stopped_agents: crate::restart_stops(app),
        update: crate::updates::ready_version(),
    })
}

// ───────────────────────────── caffeinate ────────────────────────────

/// Told to the windows after a change made here: the one that restores
/// caffeinate at launch remembers the last request (src/lib/caffeinate.ts).
const CAFFEINATE_REQUESTED: &str = "caffeinate://requested";

fn caffeinate(app: &AppHandle, set: Option<&proto::CaffeinateSet>) -> Result<proto::CaffeinateData, String> {
    let status = match set {
        None => caffeinate::caffeinate_status()?,
        Some(set) => {
            let request = caffeinate_request(set, chrono::Local::now())?;
            let status = tauri::async_runtime::block_on(caffeinate::caffeinate_set(request.clone())).map_err(|e| {
                if request.closed_lid { format!("{e} (the coffee mug in Termic's sidebar sets it up)") } else { e }
            })?;
            let _ = app.emit(CAFFEINATE_REQUESTED, &request);
            status
        }
    };
    let mode = serde_json::to_value(&status.mode).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
    Ok(proto::CaffeinateData {
        mode,
        active: status.active,
        display: status.display,
        closed_lid: status.closed_lid,
        deadline_ms: status.deadline_ms,
        until: status.deadline_ms
            .and_then(|ms| chrono::DateTime::from_timestamp_millis(ms as i64))
            .map(|t| t.with_timezone(&chrono::Local).format("%H:%M").to_string()),
        working_agents: status.working as u32,
        error: status.error,
    })
}

fn caffeinate_request<Tz: chrono::TimeZone>(set: &proto::CaffeinateSet, now: chrono::DateTime<Tz>) -> Result<caffeinate::Request, String> {
    let mode = serde_json::from_value::<Mode>(set.mode.clone().into())
        .map_err(|_| format!("unknown caffeinate mode \"{}\"", set.mode))?;
    let until_ms = match (&mode, &set.until) {
        (Mode::Until, Some(t)) => Some(next_time(t, now)?),
        _ => None,
    };
    Ok(caffeinate::Request { mode, duration_minutes: set.minutes, until_ms, closed_lid: set.closed_lid, display: set.display })
}

/// The next `HH:MM` on this computer's clock, in epoch milliseconds.
fn next_time<Tz: chrono::TimeZone>(hhmm: &str, now: chrono::DateTime<Tz>) -> Result<u64, String> {
    let at = chrono::NaiveTime::parse_from_str(hhmm.trim(), "%H:%M")
        .map_err(|_| format!("\"{hhmm}\" is not a time; write it as HH:MM, like 18:30"))?;
    let today = now.date_naive();
    [Some(today), today.succ_opt()]
        .into_iter()
        .flatten()
        .filter_map(|d| d.and_time(at).and_local_timezone(now.timezone()).earliest())
        .find(|t| *t > now)
        .map(|t| t.timestamp_millis() as u64)
        .ok_or_else(|| format!("{hhmm} does not exist on this computer's clock today"))
}

// ───────────────────────────── phones ────────────────────────────────

fn phone(id: &str, app: &AppHandle, host: &dyn CliHost, op: &PhoneOp, sink: &mut dyn EventSink) -> Result<proto::PhonesData, String> {
    let node = host.peers().ok_or("pairing is not available in this app")?;
    match op {
        PhoneOp::List => {}
        PhoneOp::Access { on } => { peers::set_phone_access(app, Some(*on))?; }
        PhoneOp::Unpair { phone } => node.unpair_phone(&find(&phones(&node), phone)?)?,
        PhoneOp::Rename { phone, name } => {
            if name.trim().is_empty() {
                return Err("the name is empty".into());
            }
            node.rename_phone(&find(&phones(&node), phone)?, name)?;
        }
        PhoneOp::Pair => {
            // Off until now: pairing turns it on, and a link nobody used
            // turns it off again, as closing the window's dialog does.
            let was = if node.status().phones_enabled { None } else { Some(peers::set_phone_access(app, Some(true))?) };
            let paired = pair(id, &node, sink);
            if let (Err(_), Some(was)) = (&paired, was) {
                let _ = peers::set_phone_access(app, was);
            }
            return Ok(proto::PhonesData { paired: Some(paired?), ..phones(&node) });
        }
        PhoneOp::Offer | PhoneOp::Cancel | PhoneOp::Add { .. } | PhoneOp::Covers { .. } => return Err("that is for a server; this is a computer".into()),
    }
    Ok(phones(&node))
}

/// Offer one link and wait for the phone. Ends when it is used, expires, is
/// replaced by another, or the caller goes away (Ctrl+C), which withdraws it.
pub(crate) fn pair(id: &str, node: &Arc<Node>, sink: &mut dyn EventSink) -> Result<String, String> {
    let before: Vec<(String, i64)> = node.status().phones.iter().map(|p| (p.id.clone(), p.paired_at_ms)).collect();
    let view = node.start_phone_pairing()?;
    let link = proto::PhoneLink { qr: peers::qr_text(&view.link), link: view.link.clone(), expires_at_ms: view.expires_at_ms };
    let mut sent = sink.emit(&StreamEvent::phone_link(id, &link)).is_ok();
    let mut beat = Instant::now();
    let mut closed = 0;
    while sent {
        // A pairing phone paired before keeps its id with a new date.
        let open = node.phone_link_open(&view.link);
        if let Some(p) = node.status().phones.iter().find(|p| !before.contains(&(p.id.clone(), p.paired_at_ms))) {
            return Ok(p.id.clone());
        }
        // The key is spent a moment before the phone is on the list.
        closed += u32::from(!open);
        if closed > 2 {
            return Err("the link expired or was replaced by a newer one; run it again for another".into());
        }
        // A poll, but only while someone watches, for minutes at most; the
        // beat is what notices that they left.
        std::thread::sleep(Duration::from_millis(500));
        if beat.elapsed() >= Duration::from_secs(1) {
            beat = Instant::now();
            sent = sink.emit(&StreamEvent::heartbeat(id)).is_ok();
        }
    }
    node.withdraw_phone_link(&view.link);
    Err("the caller went away, so the link was withdrawn".into())
}

fn phones(node: &Arc<Node>) -> proto::PhonesData {
    let s = node.status();
    proto::PhonesData {
        enabled: s.phones_enabled,
        phones: s.phones.into_iter().map(|p| proto::PhoneInfo {
            id: p.id, name: p.name, connected: p.connected, os: p.os, app_version: p.app_version, last_seen_ms: p.last_seen_ms,
        }).collect(),
        paired: None,
        link: None,
    }
}

/// A phone by id or name. Two with one name: refused, not guessed.
fn find(d: &proto::PhonesData, wanted: &str) -> Result<String, String> {
    let w = wanted.trim();
    if let Some(p) = d.phones.iter().find(|p| p.id == w) {
        return Ok(p.id.clone());
    }
    let hits: Vec<&proto::PhoneInfo> = d.phones.iter().filter(|p| p.name.eq_ignore_ascii_case(w)).collect();
    match hits[..] {
        [one] => Ok(one.id.clone()),
        [] => Err(format!("no paired phone is named \"{w}\"; `termic phone list` shows them")),
        _ => Err(format!("{} phones are named \"{w}\"; use the id from `termic phone list`", hits.len())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn a_time_is_the_next_one_on_the_clock() {
        let zone = chrono::FixedOffset::east_opt(2 * 3600).unwrap();
        let now = zone.with_ymd_and_hms(2026, 3, 4, 18, 0, 0).unwrap();
        let at = |s: &str| next_time(s, now).map(|ms| (ms as i64 - now.timestamp_millis()) / 60_000);
        assert_eq!(at("18:30"), Ok(30));
        assert_eq!(at("17:00"), Ok(23 * 60), "already past: tomorrow");
        assert_eq!(at("18:00"), Ok(24 * 60), "now is not in the future");
        assert!(at("6pm").unwrap_err().contains("HH:MM"));
        assert!(at("25:00").is_err());
    }

    #[test]
    fn a_caffeinate_mode_is_known_or_refused() {
        let set = |mode: &str| proto::CaffeinateSet { mode: mode.into(), until: Some("18:30".into()), display: true, ..Default::default() };
        let now = chrono::Utc::now();
        let r = caffeinate_request(&set("indefinite"), now).unwrap();
        assert!(r.mode == Mode::Indefinite && r.display && r.until_ms.is_none());
        assert!(caffeinate_request(&set("until"), now).unwrap().until_ms.is_some());
        assert!(caffeinate_request(&set("forever"), now).is_err());
    }

    #[test]
    fn a_phone_is_found_by_id_or_a_name_only_it_has() {
        let p = |id: &str, name: &str| proto::PhoneInfo { id: id.into(), name: name.into(), ..Default::default() };
        let d = proto::PhonesData { phones: vec![p("a", "Pixel"), p("b", "iPhone"), p("c", "iphone")], ..Default::default() };
        assert_eq!(find(&d, " pixel "), Ok("a".into()));
        assert_eq!(find(&d, "c"), Ok("c".into()));
        assert!(find(&d, "iPhone").unwrap_err().contains("2 phones"));
        assert!(find(&d, "Nokia").is_err());
    }

    #[test]
    fn a_terminal_qr_holds_the_whole_link_in_80_columns() {
        let link = format!("https://termic.dev/remote/pair?v=1&h={}&id={}&m=Studio&n=1&k={}", "192%2E168%2E1%2E20%3A23620%2C".repeat(3), "a".repeat(32), "k".repeat(43));
        let qr = peers::qr_text(&link);
        let widths: Vec<usize> = qr.lines().map(|l| l.chars().count()).collect();
        assert!(widths.iter().all(|w| *w == widths[0] && *w <= 80), "{widths:?}");
        // Drawn is dark: the CLI prints black on white, so the margin is
        // blank. Inverted, many cameras read nothing.
        assert!(qr.lines().next().unwrap().trim().is_empty(), "the margin is drawn, so the colours are inverted");
        if let Ok(f) = std::env::var("TERMIC_QR_OUT") {
            std::fs::write(f, format!("{link}\n{qr}")).unwrap();
        }
    }
}
