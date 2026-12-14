//! Local terminals keep running across an update restart.
//!
//! On an update the old app hands each eligible terminal's PTY master to a
//! holder process: this binary run as `--termic-pty-holder <socket>`. The
//! holder keeps the masters open, so the agents get no hangup, and keeps
//! reading them, so they never block on a full PTY. The new app connects at
//! startup and takes them over (`collect`), and a spawn for the same tab
//! attaches to the running process instead of starting a new one (`take`).
//! A normal quit hands nothing off.
//!
//! Wire, on both legs: a u32 little-endian length carrying the PTY's fd as
//! SCM_RIGHTS, then that many bytes of JSON (`Meta`). Length 0 ends the list.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine as _;

const FLAG: &str = "--termic-pty-holder";
const SOCK: &str = "pty-handoff.sock";
/// What the holder keeps of a terminal's output while no app shows it.
const BACKLOG: usize = 1 << 20;
/// The holder gives up after this long with no new app: its terminals end.
const HOLD_FOR: Duration = Duration::from_secs(600);
/// A taken-over terminal no tab asked for in this long ends, rather than
/// running on where nothing shows it.
const CLAIM_WITHIN: Duration = Duration::from_secs(180);

/// Set by an update restart: `cleanup_children` hands terminals off.
pub(crate) static ON_EXIT: AtomicBool = AtomicBool::new(false);

#[derive(serde::Serialize, serde::Deserialize)]
struct Meta {
    claim: String,
    pid: u32,
    backlog: String,
}

/// One terminal leaving this app.
pub(crate) struct Out {
    pub claim: String,
    pub pid: u32,
    pub fd: RawFd,
    pub backlog: Vec<u8>,
}

/// A terminal the previous app left running.
pub(crate) struct Adopted {
    pub pid: u32,
    pub fd: OwnedFd,
    pub backlog: Vec<u8>,
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

fn sock_path() -> Option<PathBuf> {
    crate::global_dir().ok().map(|d| d.join(SOCK))
}

// ─── Wire ───────────────────────────────────────────────────────────────

fn send_msg(s: &UnixStream, json: &[u8], fd: Option<RawFd>) -> io::Result<()> {
    let head = (json.len() as u32).to_le_bytes();
    let mut iov = libc::iovec { iov_base: head.as_ptr() as *mut _, iov_len: head.len() };
    // SAFETY: CMSG_SPACE is a pure size computation.
    let space = unsafe { libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) } as usize;
    let mut cbuf = vec![0u8; space];
    // SAFETY: an all-zero msghdr is a valid empty one.
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1 as _;
    if let Some(fd) = fd {
        msg.msg_control = cbuf.as_mut_ptr() as *mut _;
        msg.msg_controllen = space as _;
        // SAFETY: msg_control points at `space` bytes, room for one header
        // and one fd, so the first header and its data are in bounds.
        unsafe {
            let c = libc::CMSG_FIRSTHDR(&msg);
            (*c).cmsg_level = libc::SOL_SOCKET;
            (*c).cmsg_type = libc::SCM_RIGHTS;
            (*c).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<RawFd>() as u32) as _;
            std::ptr::write_unaligned(libc::CMSG_DATA(c) as *mut RawFd, fd);
        }
    }
    // SAFETY: msg and everything it points at outlive the call.
    let n = unsafe { libc::sendmsg(s.as_raw_fd(), &msg, 0) };
    if n < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut w = s;
    w.write_all(&head[n as usize..])?;
    w.write_all(json)
}

/// The next message, or None at the end of the list (or the stream).
fn recv_msg(s: &UnixStream) -> io::Result<Option<(Vec<u8>, Option<OwnedFd>)>> {
    let mut head = [0u8; 4];
    let mut iov = libc::iovec { iov_base: head.as_mut_ptr() as *mut _, iov_len: head.len() };
    // SAFETY: as in send_msg.
    let space = unsafe { libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) } as usize;
    let mut cbuf = vec![0u8; space];
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1 as _;
    msg.msg_control = cbuf.as_mut_ptr() as *mut _;
    msg.msg_controllen = space as _;
    // SAFETY: msg and its buffers outlive the call.
    let n = unsafe { libc::recvmsg(s.as_raw_fd(), &mut msg, 0) };
    if n < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut fd = None;
    // SAFETY: the kernel filled msg_control; walking it with the CMSG macros
    // stays inside msg_controllen. An SCM_RIGHTS fd is ours to own.
    unsafe {
        let mut c = libc::CMSG_FIRSTHDR(&msg);
        while !c.is_null() {
            if (*c).cmsg_level == libc::SOL_SOCKET && (*c).cmsg_type == libc::SCM_RIGHTS {
                let raw = std::ptr::read_unaligned(libc::CMSG_DATA(c) as *const RawFd);
                libc::fcntl(raw, libc::F_SETFD, libc::FD_CLOEXEC);
                fd = Some(OwnedFd::from_raw_fd(raw));
            }
            c = libc::CMSG_NXTHDR(&msg, c);
        }
    }
    if n == 0 {
        return Ok(None);
    }
    let mut r = s;
    r.read_exact(&mut head[n as usize..])?;
    let len = u32::from_le_bytes(head) as usize;
    if len == 0 {
        return Ok(None);
    }
    if len > 16 << 20 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
    }
    let mut json = vec![0u8; len];
    r.read_exact(&mut json)?;
    Ok(Some((json, fd)))
}

fn send_all(s: &UnixStream, items: &[(Meta, RawFd)]) -> io::Result<()> {
    for (m, fd) in items {
        send_msg(s, &serde_json::to_vec(m)?, Some(*fd))?;
    }
    send_msg(s, b"", None)
}

fn recv_all(s: &UnixStream) -> Vec<(Meta, OwnedFd)> {
    let mut out = Vec::new();
    while let Ok(Some((json, fd))) = recv_msg(s) {
        if let (Ok(m), Some(fd)) = (serde_json::from_slice::<Meta>(&json), fd) {
            out.push((m, fd));
        }
    }
    out
}

// ─── The old app ────────────────────────────────────────────────────────

/// Whether the binary at `exe` (the one just installed) can hold terminals:
/// an older build run with the flag would start a whole second app.
fn speaks_handoff(exe: &Path) -> bool {
    let Ok(bytes) = std::fs::read(exe) else { return false };
    bytes.windows(FLAG.len()).any(|w| w == FLAG.as_bytes())
}

/// Give `ptys` to a holder. Ok once it holds them and waits for the new app;
/// on an error the caller stops them as on any quit.
pub(crate) fn hand_off(ptys: &[Out]) -> Result<(), String> {
    use std::os::unix::process::CommandExt as _;
    // An AppImage's mount goes away with this process, and the holder with it.
    if std::env::var_os("APPIMAGE").is_some() {
        return Err("AppImage".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if !speaks_handoff(&exe) {
        return Err("the installed build cannot hold terminals".into());
    }
    let sock = sock_path().ok_or("no data dir")?;
    let (mine, theirs) = UnixStream::pair().map_err(|e| e.to_string())?;
    crate::proc_ctl::command(&exe)
        .arg(FLAG)
        .arg(&sock)
        .stdin(std::process::Stdio::from(OwnedFd::from(theirs)))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        // Its own group, so nothing that tears down ours takes it.
        .process_group(0)
        .spawn()
        .map_err(|e| e.to_string())?;
    let items: Vec<(Meta, RawFd)> = ptys
        .iter()
        .map(|p| (Meta { claim: p.claim.clone(), pid: p.pid, backlog: b64().encode(&p.backlog) }, p.fd))
        .collect();
    send_all(&mine, &items).map_err(|e| e.to_string())?;
    // The holder answers once it listens, so the new app cannot miss it.
    mine.set_read_timeout(Some(Duration::from_secs(3))).map_err(|e| e.to_string())?;
    let mut ok = [0u8; 1];
    (&mine).read_exact(&mut ok).map_err(|e| format!("holder did not answer: {e}"))?;
    Ok(())
}

// ─── The holder ─────────────────────────────────────────────────────────

/// Run as the holder when started as one; true when this process was it.
pub fn hold_if_requested() -> bool {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(FLAG)) {
        return false;
    }
    if let Some(sock) = args.next() {
        // SAFETY: the old app put our end of a socket pair on stdin.
        let _ = hold(unsafe { UnixStream::from_raw_fd(0) }, Path::new(&sock));
    }
    true
}

struct Held {
    meta: Meta,
    file: File,
    backlog: Vec<u8>,
}

fn hold(parent: UnixStream, sock: &Path) -> io::Result<()> {
    let mut held: Vec<Held> = recv_all(&parent)
        .into_iter()
        .map(|(meta, fd)| {
            // SAFETY: fd is a live PTY master we own.
            unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
            let backlog = b64().decode(&meta.backlog).unwrap_or_default();
            Held { meta, file: File::from(fd), backlog }
        })
        .collect();
    let _ = std::fs::remove_file(sock);
    let listener = UnixListener::bind(sock)?;
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(sock, std::fs::Permissions::from_mode(0o600))?;
    }
    listener.set_nonblocking(true)?;
    (&parent).write_all(b"k")?;
    drop(parent);
    let end = Instant::now() + HOLD_FOR;
    let mut buf = vec![0u8; 65536];
    while Instant::now() < end && !held.is_empty() {
        let mut fds: Vec<libc::pollfd> = held
            .iter()
            .map(|h| libc::pollfd { fd: h.file.as_raw_fd(), events: libc::POLLIN, revents: 0 })
            .chain(std::iter::once(libc::pollfd { fd: listener.as_raw_fd(), events: libc::POLLIN, revents: 0 }))
            .collect();
        // SAFETY: fds is a live array of fds.len() pollfds.
        unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, 1000) };
        // Drain every terminal; one that ended (its agent exited) drops out.
        held.retain_mut(|h| loop {
            match (&h.file).read(&mut buf) {
                Ok(0) => return false,
                Ok(n) => {
                    h.backlog.extend_from_slice(&buf[..n]);
                    if h.backlog.len() > 2 * BACKLOG {
                        h.backlog.drain(..h.backlog.len() - BACKLOG);
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return true,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => return false,
            }
        });
        if let Ok((conn, _)) = listener.accept() {
            conn.set_nonblocking(false)?;
            let items: Vec<(Meta, RawFd)> = held
                .iter()
                .map(|h| {
                    let tail = &h.backlog[h.backlog.len().saturating_sub(BACKLOG)..];
                    (Meta { claim: h.meta.claim.clone(), pid: h.meta.pid, backlog: b64().encode(tail) }, h.file.as_raw_fd())
                })
                .collect();
            if send_all(&conn, &items).is_ok() {
                // Until the app closes its end: by then it holds every fd.
                let _ = (&conn).read(&mut [0u8; 1]);
                break;
            }
        }
    }
    let _ = std::fs::remove_file(sock);
    Ok(())
}

// ─── The new app ────────────────────────────────────────────────────────

static ADOPTED: Mutex<Option<HashMap<String, Adopted>>> = Mutex::new(None);

/// At startup: take over what a holder kept running through the update.
pub(crate) fn collect() {
    let Some(sock) = sock_path() else { return };
    if !sock.exists() {
        return;
    }
    let Ok(s) = UnixStream::connect(&sock) else {
        let _ = std::fs::remove_file(&sock);
        return;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    let got: HashMap<String, Adopted> = recv_all(&s).into_iter().map(adopted).collect();
    drop(s);
    crate::dlog(&format!("[handoff] took over {} terminal(s)", got.len()));
    if got.is_empty() {
        return;
    }
    *ADOPTED.lock().unwrap() = Some(got);
    std::thread::spawn(|| {
        std::thread::sleep(CLAIM_WITHIN);
        for (claim, a) in ADOPTED.lock().unwrap().take().unwrap_or_default() {
            crate::dlog(&format!("[handoff] {claim}: no tab asked for it, ending it"));
            crate::proc_ctl::signal_pid(a.pid as i32, crate::proc_ctl::Sig::Term);
        }
    });
}

/// A terminal as the holder sent it. The holder made it non-blocking, and
/// that flag lives on the PTY itself: left set, the app's first idle read
/// would look like the agent exiting.
fn adopted((m, fd): (Meta, OwnedFd)) -> (String, Adopted) {
    // SAFETY: fcntl on an fd we own.
    unsafe {
        let fl = libc::fcntl(fd.as_raw_fd(), libc::F_GETFL);
        libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, fl & !libc::O_NONBLOCK);
    }
    (m.claim, Adopted { pid: m.pid, fd, backlog: b64().decode(&m.backlog).unwrap_or_default() })
}

/// Every taken-over terminal no tab has claimed yet, out of the map: the
/// next update hands them on, a quit stops them.
pub(crate) fn unclaimed() -> Vec<(String, Adopted)> {
    ADOPTED.lock().unwrap().take().map(|m| m.into_iter().collect()).unwrap_or_default()
}

/// The running terminal for `claim`, once.
pub(crate) fn take(claim: &str) -> Option<Adopted> {
    ADOPTED.lock().unwrap().as_mut()?.remove(claim)
}

/// A taken-over PTY master, as the slot and its threads use one.
pub(crate) struct Master(pub OwnedFd);

impl Master {
    fn dup(&self) -> anyhow::Result<File> {
        Ok(File::from(self.0.try_clone()?))
    }
}

impl portable_pty::MasterPty for Master {
    fn resize(&self, size: portable_pty::PtySize) -> anyhow::Result<()> {
        let ws = libc::winsize { ws_row: size.rows, ws_col: size.cols, ws_xpixel: size.pixel_width, ws_ypixel: size.pixel_height };
        // SAFETY: TIOCSWINSZ reads one winsize from a valid pointer.
        if unsafe { libc::ioctl(self.0.as_raw_fd(), libc::TIOCSWINSZ as _, &ws) } != 0 {
            return Err(io::Error::last_os_error().into());
        }
        Ok(())
    }
    fn get_size(&self) -> anyhow::Result<portable_pty::PtySize> {
        // SAFETY: TIOCGWINSZ writes one winsize to a valid pointer.
        let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
        if unsafe { libc::ioctl(self.0.as_raw_fd(), libc::TIOCGWINSZ as _, &mut ws) } != 0 {
            return Err(io::Error::last_os_error().into());
        }
        Ok(portable_pty::PtySize { rows: ws.ws_row, cols: ws.ws_col, pixel_width: ws.ws_xpixel, pixel_height: ws.ws_ypixel })
    }
    fn try_clone_reader(&self) -> anyhow::Result<Box<dyn Read + Send>> {
        Ok(Box::new(self.dup()?))
    }
    fn take_writer(&self) -> anyhow::Result<Box<dyn Write + Send>> {
        Ok(Box::new(self.dup()?))
    }
    fn process_group_leader(&self) -> Option<libc::pid_t> {
        // SAFETY: tcgetpgrp only reads the fd's terminal.
        match unsafe { libc::tcgetpgrp(self.0.as_raw_fd()) } {
            pid if pid > 0 => Some(pid),
            _ => None,
        }
    }
    fn as_raw_fd(&self) -> Option<RawFd> {
        Some(self.0.as_raw_fd())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pty_and_its_backlog_cross_the_socket() {
        let pty = portable_pty::native_pty_system()
            .openpty(portable_pty::PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let fd = pty.master.as_raw_fd().unwrap();
        let (a, b) = UnixStream::pair().unwrap();
        let items = vec![(Meta { claim: "t:agent".into(), pid: 42, backlog: b64().encode(b"hello") }, fd)];
        send_all(&a, &items).unwrap();
        let got = recv_all(&b);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0.claim, "t:agent");
        assert_eq!(got[0].0.pid, 42);
        assert_eq!(b64().decode(&got[0].0.backlog).unwrap(), b"hello");
        // The fd that arrived is the same PTY: a size set through it reads back.
        let m = Master(got.into_iter().next().unwrap().1);
        use portable_pty::MasterPty as _;
        m.resize(portable_pty::PtySize { rows: 33, cols: 99, pixel_width: 0, pixel_height: 0 }).unwrap();
        assert_eq!(pty.master.get_size().unwrap().cols, 99);
    }

    #[test]
    fn a_process_keeps_running_through_the_holder_and_is_reachable_after() {
        let pty = portable_pty::native_pty_system()
            .openpty(portable_pty::PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let mut cmd = portable_pty::CommandBuilder::new("/bin/sh");
        cmd.args(["-c", "stty -echo; echo before; read l; echo got:$l"]);
        let mut child = pty.slave.spawn_command(cmd).unwrap();
        drop(pty.slave);
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join(SOCK);
        let (mine, theirs) = UnixStream::pair().unwrap();
        let s2 = sock.clone();
        let holder = std::thread::spawn(move || hold(theirs, &s2));
        let pid = child.process_id().unwrap();
        send_all(&mine, &[(Meta { claim: "t:agent".into(), pid, backlog: String::new() }, pty.master.as_raw_fd().unwrap())]).unwrap();
        let mut ok = [0u8; 1];
        (&mine).read_exact(&mut ok).unwrap();
        // The old app is gone: only the holder has the master now.
        drop(pty.master);
        std::thread::sleep(Duration::from_millis(300));
        assert!(child.try_wait().unwrap().is_none(), "the process died with the old app's master");
        let s = UnixStream::connect(&sock).unwrap();
        let mut got: Vec<_> = recv_all(&s).into_iter().map(adopted).collect();
        drop(s);
        holder.join().unwrap().unwrap();
        assert_eq!(got.len(), 1);
        let (claim, a) = got.remove(0);
        assert_eq!((claim.as_str(), a.pid), ("t:agent", pid));
        assert!(String::from_utf8_lossy(&a.backlog).contains("before"));
        let mut f = File::from(a.fd);
        f.write_all(b"hi\n").unwrap();
        let mut out = Vec::new();
        let mut buf = [0u8; 256];
        while !String::from_utf8_lossy(&out).contains("got:hi") {
            let n = f.read(&mut buf).unwrap();
            assert!(n > 0);
            out.extend_from_slice(&buf[..n]);
        }
        assert!(child.wait().unwrap().success());
        assert!(!sock.exists(), "the holder leaves no socket behind");
    }

    #[test]
    fn this_build_can_hold_terminals() {
        assert!(speaks_handoff(&std::env::current_exe().unwrap()));
    }
}
