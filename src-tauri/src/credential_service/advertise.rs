//! The advertisement a command-line tool discovers this app by:
//! `~/.buzz-foundation/credential-providers/<instance>.json`, `{instance,url}`.
//! It holds no secret; written atomically, removed on quit.
use std::path::{Path, PathBuf};

pub(crate) fn path(home: &Path, instance: &str) -> PathBuf {
    home.join(".buzz-foundation/credential-providers")
        .join(format!("{instance}.json"))
}

#[cfg(unix)]
pub(crate) fn write(home: &Path, instance: &str, url: &str) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    let file = path(home, instance);
    let dir = file.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    let body = serde_json::json!({ "instance": instance, "url": url }).to_string();
    buzz_fs::atomic_write(&file, body.as_bytes())
}

pub(crate) fn remove(home: &Path, instance: &str) {
    let _ = std::fs::remove_file(path(home, instance));
}
