//! Updates that are ready before you ask: downloaded and verified in the
//! background, installed when the app quits (or on "Restart to update").
//!
//! Nothing is installed while agents run. Swapping the bundle under them
//! would leave them calling a new `termic` command that talks to the old app.
//! The package waits on disk, not in memory (44 to 100 MB for days), and its
//! hash, taken from the bytes the updater verified, is checked before use.

use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterExt};

struct Ready {
    update: Update,
    path: PathBuf,
    sha: [u8; 32],
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Status {
    version: String,
    /// Quitting installs it. False: only the button does (Windows, whose
    /// installer reopens the app, or a bundle that needs an admin password).
    on_quit: bool,
}

static READY: Mutex<Option<Ready>> = Mutex::new(None);
/// One check or download at a time: every profile window runs the probe.
static WORK: tauri::async_runtime::Mutex<()> = tauri::async_runtime::Mutex::const_new(());

const DOWNLOAD_LIMIT: Duration = Duration::from_secs(30 * 60);

/// A deb or rpm asks for a password to install, so it keeps the plain button.
fn supported() -> bool {
    if cfg!(debug_assertions) { return false; }
    !cfg!(target_os = "linux") || std::env::var_os("APPIMAGE").is_some()
}

/// A file rather than a window preference: one switch for every profile.
fn off_file() -> Result<PathBuf, String> {
    Ok(crate::global_dir().map_err(|e| e.to_string())?.join("updates-manual"))
}
fn enabled() -> bool { off_file().is_ok_and(|f| !f.exists()) }

#[tauri::command]
pub async fn update_auto_get() -> bool { enabled() }

#[tauri::command]
pub async fn update_auto_set(on: bool) -> Result<(), String> {
    let f = off_file()?;
    if !on {
        std::fs::write(&f, b"").map_err(|e| e.to_string())?;
        // Off means off: nothing already fetched installs itself on quit.
        discard();
    } else if f.exists() {
        std::fs::remove_file(&f).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Beta asks for `beta.json` first and falls back to Stable's manifest, so it
/// works before the first beta exists and never sits behind Stable.
const BETA_MANIFEST: &str = "https://termic.dev/updates/beta.json";
const STABLE_MANIFEST: &str = "https://termic.dev/updates/latest.json";

/// The update channel, one for every profile like `updates-manual`. Present
/// and saying "beta": Beta. Anything else: Stable.
fn channel_file() -> Result<PathBuf, String> {
    Ok(crate::global_dir().map_err(|e| e.to_string())?.join("updates-channel"))
}
fn on_beta() -> bool {
    channel_file().is_ok_and(|f| std::fs::read_to_string(f).is_ok_and(|s| s.trim() == "beta"))
}
/// The BETA badge (Dock icon and top-bar pill) is on unless this file exists.
fn badge_off_file() -> Result<PathBuf, String> {
    Ok(crate::global_dir().map_err(|e| e.to_string())?.join("updates-beta-badge-off"))
}
fn badge_on() -> bool { badge_off_file().is_ok_and(|f| !f.exists()) }

#[tauri::command]
pub fn update_beta_badge_get() -> bool { badge_on() }

#[tauri::command]
pub fn update_beta_badge_set(app: AppHandle, on: bool) -> Result<(), String> {
    let f = badge_off_file()?;
    if on {
        if f.exists() { std::fs::remove_file(&f).map_err(|e| e.to_string())?; }
    } else {
        std::fs::write(&f, b"").map_err(|e| e.to_string())?;
    }
    paint_channel_icon(&app, on && on_beta());
    Ok(())
}

fn manifests(beta: bool) -> Vec<&'static str> {
    if beta { vec![BETA_MANIFEST, STABLE_MANIFEST] } else { vec![STABLE_MANIFEST] }
}

/// The updater for this install's channel.
fn updater_for<R: tauri::Runtime, M: tauri::Manager<R>>(app: &M) -> Result<tauri_plugin_updater::UpdaterBuilder, String> {
    let urls = manifests(on_beta()).into_iter().map(|u| u.parse().expect("constant manifest url")).collect();
    app.updater_builder().endpoints(urls).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_channel_get() -> &'static str { if on_beta() { "beta" } else { "stable" } }

/// Leaving Beta downloads nothing and never goes back to older code: a beta's
/// version is above every Stable that lacks its changes, so Stable is offered
/// once it has caught up. Whatever was downloaded for the old channel goes.
#[tauri::command]
pub async fn update_channel_set(app: AppHandle, beta: bool) -> Result<(), String> {
    let f = channel_file()?;
    if beta {
        std::fs::write(&f, b"beta").map_err(|e| e.to_string())?;
    } else if f.exists() {
        std::fs::remove_file(&f).map_err(|e| e.to_string())?;
    }
    paint_channel_icon(&app, beta && badge_on());
    let _one = WORK.lock().await;
    discard();
    Ok(())
}

/// The BETA Dock icon while Beta (and its badge) is on, painted onto the running app only:
/// the bundle's icon file is never touched (that would break its signature),
/// so Finder, and the Dock once the app quits, keep the normal icon. Only the
/// shipped app: `make local` shares the channel file but has its own
/// LOCAL icon, and dev has its own. Off clears it back to the bundle's icon.
pub fn paint_channel_icon(app: &AppHandle, beta: bool) {
    #[cfg(all(target_os = "macos", not(debug_assertions)))]
    {
        if app.config().identifier != "com.simion.termic" { return; }
        let _ = app.run_on_main_thread(move || {
            use objc2::{AnyThread, MainThreadMarker};
            use objc2_app_kit::{NSApplication, NSImage};
            use objc2_foundation::NSData;
            const BETA_ICON_PNG: &[u8] = include_bytes!("../icons/beta/icon.png");
            let Some(mtm) = MainThreadMarker::new() else { return };
            let image = beta.then(|| NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(BETA_ICON_PNG))).flatten();
            if beta && image.is_none() { return; }
            // SAFETY: main thread (MainThreadMarker); AppKit retains the image.
            unsafe { NSApplication::sharedApplication(mtm).setApplicationIconImage(image.as_deref()) };
        });
    }
    #[cfg(not(all(target_os = "macos", not(debug_assertions))))]
    let _ = (app, beta);
}

/// At launch, on Ready (earlier, AppKit drops it), and only when on Beta so a
/// Stable launch keeps whatever the after-update refresh painted.
pub fn paint_channel_icon_at_launch(app: &AppHandle) {
    if on_beta() && badge_on() { paint_channel_icon(app, true); }
}

/// What the plugin's JS `check()` returns, read from this install's channel.
/// The plugin's own command reads only the manifest in tauri.conf.json.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    rid: tauri::ResourceId,
    current_version: String,
    version: String,
    date: Option<String>,
    body: Option<String>,
    raw_json: serde_json::Value,
}

#[tauri::command]
pub async fn update_check(webview: tauri::Webview, timeout_ms: Option<u64>) -> Result<Option<Found>, String> {
    let mut builder = updater_for(&webview)?;
    if let Some(ms) = timeout_ms { builder = builder.timeout(Duration::from_millis(ms)); }
    let Some(update) = builder.build().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    use tauri::Manager;
    Ok(Some(Found {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        date: update.raw_json.get("pub_date").and_then(|d| d.as_str()).map(str::to_owned),
        body: update.body.clone(),
        raw_json: update.raw_json.clone(),
        // The plugin's download and install commands find it here by id.
        rid: webview.resources_table().add(update),
    }))
}

fn discard() {
    if let Some(r) = READY.lock().unwrap().take() {
        let _ = std::fs::remove_file(r.path);
    }
}

fn status() -> Option<Status> {
    let version = READY.lock().unwrap().as_ref().map(|r| r.update.version.clone())?;
    Some(Status { version, on_quit: installs_on_quit() })
}

/// Have the newest release downloaded and verified. `force` is the Update
/// button, which fetches even with automatic downloads off. None: nothing is
/// ready (no update, switched off, or a package this install cannot hold).
#[tauri::command]
pub async fn update_prepare(app: AppHandle, force: bool) -> Result<Option<Status>, String> {
    if !supported() { return Ok(None); }
    if !force && !enabled() { return Ok(status()); }
    let _one = WORK.lock().await;
    let updater = updater_for(&app)?.timeout(DOWNLOAD_LIMIT).build().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        // Up to date, or the release was pulled: do not install it later.
        discard();
        return Ok(None);
    };
    if status().is_some_and(|s| s.version == update.version) { return Ok(status()); }
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    let dir = crate::global_dir().map_err(|e| e.to_string())?.join("updates");
    let path = dir.join(format!("{}.pkg", update.version.replace(['/', '\\'], "_")));
    let file = path.clone();
    let sha = tauri::async_runtime::spawn_blocking(move || -> std::io::Result<[u8; 32]> {
        // Also clears what a crash or an older release left behind.
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        std::fs::write(&file, &bytes)?;
        Ok(Sha256::digest(&bytes).into())
    }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    if !force && !enabled() {
        let _ = std::fs::remove_file(&path);
        return Ok(None);
    }
    crate::dlog(&format!("[update] {} downloaded, waiting for a restart", update.version));
    *READY.lock().unwrap() = Some(Ready { update, path, sha });
    Ok(status())
}

/// `termic update`: the newer version on this install's channel, downloaded
/// too when asked. The error or note says what to do instead.
pub async fn cli_update(app: &AppHandle, download: bool) -> Result<termic_proto::UpdateData, String> {
    if cfg!(debug_assertions) || app.config().identifier != "com.simion.termic" {
        return Err("this is a development or local build; it does not update itself".into());
    }
    let mut out = termic_proto::UpdateData {
        current: app.package_info().version.to_string(),
        channel: update_channel_get().await.into(),
        latest: None,
        ready: false,
        note: None,
    };
    let updater = updater_for(app)?.timeout(Duration::from_secs(20)).build().map_err(|e| e.to_string())?;
    let Some(found) = updater.check().await.map_err(|e| format!("could not check for updates: {e}"))? else {
        return Ok(out);
    };
    if !supported() {
        out.note = Some("Termic was installed as a system package, and installing needs your password: use the Update button in the app".into());
    } else if download {
        update_prepare(app.clone(), true).await?;
    }
    out.ready = ready_version().as_deref() == Some(found.version.as_str());
    out.latest = Some(found.version);
    Ok(out)
}

/// The downloaded update a restart installs.
pub fn ready_version() -> Option<String> { status().map(|s| s.version) }

/// Restart into the update that is ready. False: agents are working, so the
/// user is being asked first, and the restart comes from their answer.
#[tauri::command]
pub async fn update_restart(app: AppHandle) -> Result<bool, String> {
    if status().is_none() { return Err("no update is ready".into()); }
    if crate::confirm_restart(&app) { return Ok(false); }
    restart_now(&app)?;
    Ok(true)
}

/// Off the main thread: an install that needs a password asks on it.
pub fn restart_now(app: &AppHandle) -> Result<(), String> {
    if !installs_on_quit() {
        let taken = READY.lock().unwrap().take();
        if let Some(r) = taken {
            let done = verified(&r.path, &r.sha).and_then(|b| r.update.install(b).map_err(|e| e.to_string()));
            if let Err(e) = done {
                // Still there to try again.
                *READY.lock().unwrap() = Some(r);
                return Err(e);
            }
            let _ = std::fs::remove_file(r.path);
        }
    }
    crate::relaunch(app)
}

/// The app is going, its agents are stopped: put the update in place, so the
/// next start is the new version. Never shows anything and never blocks on
/// the main thread; a failure leaves the running version where it is.
pub fn install_at_exit() {
    if !installs_on_quit() { return; }
    let Some(r) = READY.lock().unwrap().take() else { return };
    let done = verified(&r.path, &r.sha).and_then(|b| install_quietly(&r.update, &b));
    let _ = std::fs::remove_file(&r.path);
    match done {
        Ok(()) => crate::dlog(&format!("[update] {} installed on quit", r.update.version)),
        Err(e) => crate::dlog(&format!("[update] {} not installed on quit: {e}", r.update.version)),
    }
}

fn verified(path: &Path, sha: &[u8; 32]) -> Result<Vec<u8>, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let now: [u8; 32] = Sha256::digest(&bytes).into();
    if &now != sha { return Err("the downloaded update changed on disk".into()); }
    Ok(bytes)
}

#[cfg(target_os = "macos")]
fn install_quietly(_: &Update, bytes: &[u8]) -> Result<(), String> {
    // Not the plugin's: refused a rename, it asks for a password on the main
    // thread, which is waiting here.
    let bundle = own_bundle().ok_or("not inside an .app bundle")?;
    mac::swap(&bundle, bytes)
}
#[cfg(not(target_os = "macos"))]
fn install_quietly(update: &Update, bytes: &[u8]) -> Result<(), String> {
    update.install(bytes).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn installs_on_quit() -> bool {
    own_bundle().is_some_and(|b| mac::can_swap(&b))
}
#[cfg(target_os = "linux")]
fn installs_on_quit() -> bool {
    use std::os::unix::ffi::OsStrExt as _;
    let Some(image) = std::env::var_os("APPIMAGE").map(PathBuf::from) else { return false };
    let Some(dir) = image.parent() else { return false };
    std::ffi::CString::new(dir.as_os_str().as_bytes())
        .is_ok_and(|c| unsafe { libc::access(c.as_ptr(), libc::W_OK) } == 0)
}
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn installs_on_quit() -> bool { false }

/// `<Name>.app` of `<Name>.app/Contents/MacOS/<binary>`.
#[cfg(target_os = "macos")]
pub fn own_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    exe.ancestors().nth(3).filter(|p| p.extension().is_some_and(|e| e == "app")).map(Path::to_path_buf)
}

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::CString;
    use std::io::Write as _;
    use std::os::unix::ffi::OsStrExt as _;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    fn c(p: &Path) -> Result<CString, String> {
        CString::new(p.as_os_str().as_bytes()).map_err(|e| e.to_string())
    }

    /// No password, and still the version that is running: Homebrew or a
    /// dragged-in copy may have put a newer one there meanwhile.
    pub fn can_swap(bundle: &Path) -> bool {
        let writable = |p: &Path| c(p).is_ok_and(|c| unsafe { libc::access(c.as_ptr(), libc::W_OK) } == 0);
        bundle.parent().is_some_and(writable)
            && writable(bundle)
            && version_of(bundle).as_deref() == Some(env!("CARGO_PKG_VERSION"))
    }

    fn version_of(bundle: &Path) -> Option<String> {
        let out = Command::new("/usr/bin/plutil")
            .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
            .arg(bundle.join("Contents/Info.plist"))
            .output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    /// Unpack beside the bundle (same volume), then exchange the two in one
    /// step, so there is no moment without an app, whatever kills us.
    pub fn swap(bundle: &Path, tgz: &[u8]) -> Result<(), String> {
        let stage = bundle.parent().ok_or("no parent folder")?.join(".termic-update");
        let _ = std::fs::remove_dir_all(&stage);
        std::fs::create_dir(&stage).map_err(|e| e.to_string())?;
        let done = unpack(&stage, tgz).and_then(|new| exchange(&new, bundle));
        let _ = std::fs::remove_dir_all(&stage);
        done?;
        // Finder and LaunchServices notice the new version.
        let _ = Command::new("/usr/bin/touch").arg(bundle).status();
        Ok(())
    }

    fn unpack(stage: &Path, tgz: &[u8]) -> Result<PathBuf, String> {
        let mut tar = Command::new("/usr/bin/tar")
            .args(["-xzf", "-", "-C"]).arg(stage)
            .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().map_err(|e| e.to_string())?;
        // Dropped after the write, which is the end of file tar waits for.
        let wrote = tar.stdin.take().ok_or("no stdin")?.write_all(tgz);
        let status = tar.wait().map_err(|e| e.to_string())?;
        wrote.map_err(|e| e.to_string())?;
        if !status.success() { return Err(format!("could not unpack it: {status}")); }
        std::fs::read_dir(stage).map_err(|e| e.to_string())?
            .flatten().map(|e| e.path())
            .find(|p| p.extension().is_some_and(|e| e == "app") && p.join("Contents/MacOS").is_dir())
            .ok_or_else(|| "no app in the package".into())
    }

    fn exchange(new: &Path, bundle: &Path) -> Result<(), String> {
        let (from, to) = (c(new)?, c(bundle)?);
        // SAFETY: two live NUL-terminated paths.
        if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_SWAP) } != 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn app(dir: &Path, name: &str, version: &str) -> PathBuf {
            let b = dir.join(name);
            std::fs::create_dir_all(b.join("Contents/MacOS")).unwrap();
            std::fs::write(b.join("Contents/MacOS/termic"), version).unwrap();
            std::fs::write(b.join("Contents/Info.plist"), format!(
                "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleShortVersionString</key><string>{version}</string></dict></plist>")).unwrap();
            b
        }
        fn pack(dir: &Path) -> Vec<u8> {
            Command::new("/usr/bin/tar").args(["-czf", "-", "-C"]).arg(dir).arg("Termic.app").output().unwrap().stdout
        }

        #[test]
        fn the_new_app_takes_the_old_ones_place_and_nothing_is_left_beside_it() {
            let (src, dst) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
            app(src.path(), "Termic.app", "9.9.9");
            // A renamed bundle keeps its name.
            let installed = app(dst.path(), "My Termic.app", env!("CARGO_PKG_VERSION"));
            assert!(can_swap(&installed));
            swap(&installed, &pack(src.path())).unwrap();
            assert_eq!(std::fs::read_to_string(installed.join("Contents/MacOS/termic")).unwrap(), "9.9.9");
            assert_eq!(std::fs::read_dir(dst.path()).unwrap().count(), 1);
            // Someone else's newer copy is not ours to replace.
            assert!(!can_swap(&installed));
        }

        #[test]
        fn a_package_that_is_broken_or_has_no_app_leaves_the_installed_one_alone() {
            let dst = tempfile::tempdir().unwrap();
            let installed = app(dst.path(), "Termic.app", "1.0.0");
            assert!(swap(&installed, b"not a tarball").is_err());
            let src = tempfile::tempdir().unwrap();
            std::fs::create_dir(src.path().join("Termic.app")).unwrap();
            assert!(swap(&installed, &pack(src.path())).is_err());
            assert_eq!(std::fs::read_to_string(installed.join("Contents/MacOS/termic")).unwrap(), "1.0.0");
            assert_eq!(std::fs::read_dir(dst.path()).unwrap().count(), 1);
        }

        #[test]
        fn a_folder_it_may_not_write_is_left_to_the_button() {
            use std::os::unix::fs::PermissionsExt as _;
            let dst = tempfile::tempdir().unwrap();
            let installed = app(dst.path(), "Termic.app", env!("CARGO_PKG_VERSION"));
            std::fs::set_permissions(dst.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
            let can = can_swap(&installed);
            std::fs::set_permissions(dst.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(!can);
        }
    }
}

/// The detached shell that starts `argv` once `pid` is gone. Split out so a
/// test can run it. `$1` the pid, the rest the program.
///
/// The wait is bounded: an unreaped process answers `kill -0` for ever.
#[cfg(unix)]
pub fn start_after(pid: u32, argv: &[&std::ffi::OsStr]) -> std::process::Command {
    use std::os::unix::process::CommandExt as _;
    // proc_ctl, for the host's environment: an AppImage's own library path
    // breaks the shell tools AppRun uses on Ubuntu 25.10 and later.
    let mut cmd = crate::proc_ctl::command("/bin/sh");
    cmd.arg("-c")
        .arg(r#"p=$1; shift; i=0; while kill -0 "$p" 2>/dev/null && [ $i -lt 1200 ]; do sleep 0.1; i=$((i+1)); done; exec "$@""#)
        .arg("termic-relaunch")
        .arg(pid.to_string())
        .args(argv)
        // The old launch's startup tokens are spent.
        .env_remove("DESKTOP_STARTUP_ID")
        .env_remove("XDG_ACTIVATION_TOKEN")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        // Its own group, so nothing that tears down ours takes it.
        .process_group(0);
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_package_that_changed_on_disk_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("x.pkg");
        std::fs::write(&p, b"good").unwrap();
        let sha: [u8; 32] = Sha256::digest(b"good").into();
        assert_eq!(verified(&p, &sha).unwrap(), b"good");
        std::fs::write(&p, b"evil").unwrap();
        assert!(verified(&p, &sha).is_err());
        assert!(verified(&d.path().join("gone"), &sha).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn the_new_process_starts_only_once_the_old_one_is_gone() {
        let d = tempfile::tempdir().unwrap();
        let mark = d.path().join("a file with spaces");
        let mut old = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let mut helper = start_after(old.id(), &["/usr/bin/touch".as_ref(), mark.as_os_str()]).spawn().unwrap();
        std::thread::sleep(Duration::from_millis(400));
        assert!(!mark.exists(), "started beside the old one");
        old.kill().unwrap();
        old.wait().unwrap();
        assert!(helper.wait().unwrap().success());
        assert!(mark.exists());
    }
}

// ─── Rescue ─────────────────────────────────────────────────────────────
//
// The update check runs from the UI. A release whose window crashes, stays
// blank or throws during startup never runs it, so the release that fixes it
// could never arrive: every user would have to reinstall by hand. Rust keeps a
// count of launches that never became healthy (the UI says so with
// `app_healthy` a few seconds after it is up) and, when the UI does not come
// up, checks and installs on its own: at once after CRASH_LOOP unhealthy
// launches in a row, or HEALTHY_WITHIN into a launch whose window is not up.

const HEALTHY_WITHIN: Duration = Duration::from_secs(60);
const CRASH_LOOP: u32 = 2;

fn pending_file() -> Option<PathBuf> {
    crate::global_dir().ok().map(|d| d.join("launch-pending"))
}

/// Launches before this one that never became healthy, from the file.
fn unhealthy_before(contents: Option<&str>) -> u32 {
    contents.and_then(|s| s.trim().parse().ok()).unwrap_or(0)
}

/// Rescue at once, without waiting to see whether this launch comes up.
fn rescue_at_once(before: u32) -> bool { before >= CRASH_LOOP }

/// A local bundle (`make local`, once `.beta`) must not update itself into
/// the shipped app (store/update.ts).
fn rescue_allowed(app: &AppHandle) -> bool {
    let id = &app.config().identifier;
    supported() && !id.ends_with(".local") && !id.ends_with(".beta")
}

/// Called first thing in setup.
pub fn rescue_watch(app: &AppHandle) {
    if !rescue_allowed(app) { return; }
    let Some(file) = pending_file() else { return };
    let before = unhealthy_before(std::fs::read_to_string(&file).ok().as_deref());
    let _ = std::fs::write(&file, (before + 1).to_string());
    let app = app.clone();
    std::thread::spawn(move || {
        if rescue_at_once(before) {
            tauri::async_runtime::block_on(rescue(app, &format!("{before} launches in a row never came up")));
            return;
        }
        std::thread::sleep(HEALTHY_WITHIN);
        if file.exists() {
            tauri::async_runtime::block_on(rescue(app, "the window is not up after 60 s"));
        }
    });
}

/// The UI is up: this launch is healthy, and so is the version.
#[tauri::command]
pub fn app_healthy() {
    if let Some(f) = pending_file() { let _ = std::fs::remove_file(f); }
}

async fn rescue(app: AppHandle, why: &str) {
    crate::dlog(&format!("[update] rescue ({why}): checking for a newer release"));
    match update_prepare(app.clone(), true).await {
        Ok(Some(s)) => {
            crate::dlog(&format!("[update] rescue: installing {}", s.version));
            // Asks first when agents are working, and restarts from the answer.
            if !crate::confirm_restart(&app) {
                if let Err(e) = restart_now(&app) { crate::dlog(&format!("[update] rescue: restart failed: {e}")); }
            }
        }
        Ok(None) => crate::dlog("[update] rescue: nothing newer to install"),
        Err(e) => crate::dlog(&format!("[update] rescue: check failed: {e}")),
    }
}

#[cfg(test)]
mod channel_tests {
    use super::*;

    #[test]
    fn beta_reads_its_own_manifest_then_stables_and_stable_only_its_own() {
        assert_eq!(manifests(true), vec![BETA_MANIFEST, STABLE_MANIFEST]);
        assert_eq!(manifests(false), vec![STABLE_MANIFEST]);
    }
}

#[cfg(test)]
mod rescue_tests {
    use super::*;

    #[test]
    fn counts_launches_that_never_came_up() {
        assert_eq!(unhealthy_before(None), 0);
        assert_eq!(unhealthy_before(Some("")), 0);
        assert_eq!(unhealthy_before(Some("junk")), 0);
        assert_eq!(unhealthy_before(Some("2\n")), 2);
    }

    #[test]
    fn rescues_at_once_only_after_two_failed_launches() {
        assert!(!rescue_at_once(0));
        assert!(!rescue_at_once(1));
        assert!(rescue_at_once(2));
        assert!(rescue_at_once(7));
    }
}
