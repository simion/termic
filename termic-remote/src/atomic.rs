//! Replacing a file in one step: the desktop's settings and projects, an
//! account's `.claude.json` (accounts.rs), on a Mac, Linux or Windows.

use std::fs;
use std::io::Write as _;
use std::path::Path;

/// Crash-safe replacement of a file: write a sibling temp file, sync it, then
/// atomically `rename()` it over the destination, so a reader never sees a
/// partial file. The parent dir is deliberately not fsynced: a hard power cut
/// can lose the last write, but the file always reads as an intact version.
pub fn write_atomic(dest: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic_mode(dest, bytes, false)
}

/// `write_atomic` for a secret: owner-only (0600 on unix) whatever the old
/// file's mode, and a brand-new file never takes the umask's world-readable
/// default. Fails instead of writing when the mode cannot be set.
pub fn write_atomic_private(dest: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic_mode(dest, bytes, true)
}

fn write_atomic_mode(dest: &Path, bytes: &[u8], private: bool) -> std::io::Result<()> {
    // Resolve symlinks: rename would replace the link itself with a regular
    // file; we must write through to its target. canonicalize fails on a
    // DANGLING link (dotfiles target not created yet), so follow links by
    // hand in that case rather than clobbering the link.
    let resolved = dunce::canonicalize(dest).unwrap_or_else(|_| {
        let mut cur = dest.to_path_buf();
        for _ in 0..8 {
            match fs::read_link(&cur) {
                Ok(t) if t.is_absolute() => cur = t,
                Ok(t) => cur = cur.parent().unwrap_or_else(|| Path::new(".")).join(t),
                Err(_) => break,
            }
        }
        cur
    });
    let dest = resolved.as_path();
    let dir = dest.parent().unwrap_or_else(|| Path::new("."));
    let stem = dest.file_name().and_then(|n| n.to_str()).unwrap_or("out");
    // unguessable, and created with `create_new` (O_EXCL, which also refuses
    // a symlink at the name). The dir is often one an agent can write: a
    // `{pid}.{seq}` name opened with `File::create` let it plant a link there
    // ahead of a save and have termic, outside the cage, write the buffer
    // through it, and the rename then swapped the link in over the file.
    let tmp = dir.join(format!(".{stem}.tmp.{}", crate::rand_hex()));
    let write = || -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        // A secret's temp file is BORN owner-only. Creating it with the umask
        // default and tightening after left a moment where another user could
        // open it, and an fd opened then keeps reading after the chmod.
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        // and set explicitly too: `mode` is filtered through the umask.
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        // A fresh temp inode gets default perms; carry the old mode so a
        // tightened (e.g. chmod 600) file stays tightened. Log, don't fail:
        // some mounts (FUSE/SMB) reject chmod but the write itself is fine.
        if let Some(meta) = fs::metadata(dest).ok().filter(|_| !private) {
            if let Err(e) = f.set_permissions(meta.permissions()) {
                eprintln!("[write_atomic] could not carry mode onto {}: {e}", dest.display());
            }
        }
        f.write_all(bytes)?;
        // Bytes must be durable before the rename is visible.
        f.sync_data()?;
        drop(f);
        rename_replace(&tmp, dest)
    };
    let res = write();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

/// `fs::rename`, except that on Windows the swap is one step for readers.
///
/// std's Windows rename is `MoveFileExW(MOVEFILE_REPLACE_EXISTING)`, which
/// leaves a moment where the destination name does not exist: a concurrent
/// `read_to_string` gets NotFound, so a settings load racing a save read "no
/// file" (GH #195; the concurrent-reader test below caught it on CI). A
/// POSIX-semantics rename replaces the name in place, like unix rename(2).
/// FAT, some network shares and pre-1809 Windows refuse it; those fall back
/// to std's rename, which still replaces, just not in one step.
#[cfg(windows)]
pub fn rename_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileRenameInfoEx, SetFileInformationByHandle, DELETE, FILE_RENAME_INFO,
    };
    // Win32_System_WindowsProgramming, which this crate does not enable.
    const REPLACE_IF_EXISTS: u32 = 0x1;
    const POSIX_SEMANTICS: u32 = 0x2;
    let posix = || -> std::io::Result<()> {
        let file = fs::OpenOptions::new().access_mode(DELETE).open(from)?;
        // With no RootDirectory the new name must be fully qualified.
        let full = std::path::absolute(to)?;
        let text = full.as_os_str().to_string_lossy();
        let verbatim = if text.starts_with(r"\\?\") {
            text.into_owned()
        } else if let Some(unc) = text.strip_prefix(r"\\") {
            format!(r"\\?\UNC\{unc}")
        } else {
            format!(r"\\?\{text}")
        };
        let name: Vec<u16> = std::ffi::OsStr::new(&verbatim).encode_wide().collect();
        let offset = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
        let size = offset + (name.len() + 1) * 2;
        // u64 cells: FILE_RENAME_INFO holds a HANDLE, so it is 8-aligned.
        let mut buf = vec![0u64; size.div_ceil(8)];
        let info = buf.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        unsafe {
            (*info).Anonymous.Flags = REPLACE_IF_EXISTS | POSIX_SEMANTICS;
            (*info).RootDirectory = std::ptr::null_mut();
            (*info).FileNameLength = (name.len() * 2) as u32;
            std::ptr::copy_nonoverlapping(
                name.as_ptr(),
                (&raw mut (*info).FileName).cast::<u16>(),
                name.len(),
            );
            if SetFileInformationByHandle(file.as_raw_handle() as _, FileRenameInfoEx, info.cast(), size as u32) == 0 {
                return Err(std::io::Error::last_os_error());
            }
        }
        Ok(())
    };
    posix().or_else(|_| fs::rename(from, to))
}
#[cfg(not(windows))]
pub fn rename_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::rename(from, to)
}
