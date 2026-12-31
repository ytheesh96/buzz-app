//! Shared file helpers across Buzz workspace crates.

use std::fs;
#[cfg(unix)]
use std::fs::File;
use std::io::{self, Write};
use std::path::Path;

/// Prefix used for staging files created beside the target path.
pub const TEMP_PREFIX: &str = ".buzz-atomic-write-";

/// Atomically replaces `path` with `bytes`, creating missing parent directories.
///
/// Writes to a private temporary file in `path`'s parent directory, flushes its
/// data and metadata with `sync_all`, replaces `path`, and on Unix flushes the
/// parent directory entry. If any step before replacement fails, `path` is left
/// untouched and the temporary file is removed. On Unix, an error from the
/// final parent-directory `sync_all` means `path` already holds the new bytes.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing parent directory"))?;
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    fs::create_dir_all(parent)?;
    #[cfg(unix)]
    let parent_dir = File::open(parent)?;
    let mut temp = tempfile::Builder::new()
        .prefix(TEMP_PREFIX)
        .tempfile_in(parent)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    publish(temp, path)?;
    #[cfg(unix)]
    parent_dir.sync_all()?;
    Ok(())
}

#[cfg(not(windows))]
fn publish(temp: tempfile::NamedTempFile, path: &Path) -> io::Result<()> {
    temp.persist(path).map(drop).map_err(|error| error.error)
}

/// A caller (such as a credential target pinning `registry.json`) may hold an open
/// handle to `path`, and Windows refuses `NamedTempFile::persist` while any handle
/// is open. `std::fs::rename` falls back to a POSIX-semantics replace that leaves
/// such a handle on the old file while still refusing a read-only destination.
#[cfg(windows)]
fn publish(temp: tempfile::NamedTempFile, path: &Path) -> io::Result<()> {
    // `keep` makes it an ordinary file, as `persist` would, and ends tempfile's own
    // cleanup, so a failed rename removes the temporary path here. A failed `keep`
    // hands the file back to tempfile, which removes it on drop.
    let (file, temp_path) = temp.keep().map_err(|error| error.error)?;
    drop(file);
    fs::rename(&temp_path, path).inspect_err(|_| {
        let _ = fs::remove_file(&temp_path);
    })
}

#[cfg(test)]
mod tests {
    use super::atomic_write;
    use std::fs::{self, File};
    use std::io::Read;
    use std::path::Path;

    fn entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn creates_missing_parents_and_replaces_existing_file_cleanly() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("nested/state/config.json");

        atomic_write(&target, b"first").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"first");
        assert_eq!(entries(target.parent().unwrap()), vec!["config.json"]);

        // Keep an open reader handle to verify replacement works on Windows too.
        let mut open_old = File::open(&target).unwrap();
        atomic_write(&target, b"second-version").unwrap();

        assert_eq!(fs::read(&target).unwrap(), b"second-version");
        assert_eq!(entries(target.parent().unwrap()), vec!["config.json"]);

        let mut old_contents = Vec::new();
        open_old.read_to_end(&mut old_contents).unwrap();
        assert_eq!(old_contents, b"first");
    }

    #[test]
    fn failed_replace_leaves_no_temporary_file_behind() {
        let root = tempfile::tempdir().unwrap();
        let target_dir = root.path().join("occupied");
        fs::create_dir(&target_dir).unwrap();

        assert!(atomic_write(&target_dir, b"data").is_err());
        assert!(target_dir.is_dir());
        assert_eq!(entries(root.path()), vec!["occupied"]);
    }

    #[cfg(unix)]
    #[test]
    fn created_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("secret.json");
        atomic_write(&target, b"private").unwrap();

        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
}
