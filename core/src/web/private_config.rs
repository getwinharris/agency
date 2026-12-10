use std::{
    fs::OpenOptions,
    io::{self, Read},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
};

pub(super) fn read(path: &Path, web_root: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let invalid = || {
        io::Error::other(
            "Account mail configuration requires a private file outside source checkouts and the web root",
        )
    };
    let directory = path
        .parent()
        .filter(|parent| parent.is_absolute())
        .ok_or_else(invalid)?
        .canonicalize()?;
    if directory.starts_with(web_root) {
        return Err(invalid());
    }
    // Linked worktrees use a .git file and ordinary checkouts a directory.
    for parent in directory.ancestors() {
        if parent.join(".git").try_exists()? {
            return Err(invalid());
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(directory.join(path.file_name().ok_or_else(invalid)?))?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 || metadata.len() > limit {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(invalid());
    }
    Ok(bytes)
}
