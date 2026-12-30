//! One folder of records, one file per key, each written through a synced temporary file and a
//! rename. A file holds its key, the SHA-256 of its text and the text, so a damaged one is caught.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use indexmap::IndexMap;
use serde_json::Value;

use crate::text::{compact, sha256};
use crate::{Error, Refused};

const SUFFIX: &str = ".record";
/// After this, a temporary file belongs to a write that was cut, not to one under way.
const ABANDONED: Duration = Duration::from_secs(600);
/// The most a record's file holds: what a backup file may unpack to.
pub const RECORD: usize = 64 << 20;

/// Tells one file written under a key from the next: its inode and change time.
pub type Stamp = (u64, i128);

/// What a commit writes to: a folder's records, or a view of them.
pub trait Store {
    fn folder(&self) -> &Path;
    /// The value under the key, `None` when it holds nothing.
    fn read(&self, key: &str) -> Result<Option<Value>, Error>;
    fn write(&self, key: &str, value: &Value) -> Result<(), Error>;
    /// Removes the key; one that is not `lasting` may be back after a power cut.
    fn remove(&self, key: &str, lasting: bool) -> Result<(), Error>;
    fn has(&self, key: &str) -> Result<bool, Error>;
    /// Which file the key has now.
    fn stamp(&self, key: &str) -> Option<Stamp>;
    /// Each key with the bytes of its text.
    fn sizes(&self) -> Result<IndexMap<String, usize>, Error>;

    fn sorted_keys(&self) -> Result<Vec<String>, Error> {
        let mut keys: Vec<String> = self.sizes()?.into_keys().collect();
        keys.sort();
        Ok(keys)
    }
}

/// Makes a rename in the folder last through a power cut, where the system allows it.
pub fn sync_folder(folder: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use nix::fcntl::OFlag;
        use std::os::unix::fs::OpenOptionsExt;
        let handle = OpenOptions::new()
            .read(true)
            .custom_flags(OFlag::O_DIRECTORY.bits())
            .open(folder)?;
        sync(&handle)?;
    }
    #[cfg(not(unix))]
    let _ = folder;
    Ok(())
}

fn sync(file: &File) -> io::Result<()> {
    // fsync itself, as the Python side does; on Apple systems `sync_all` asks for more.
    #[cfg(unix)]
    return nix::unistd::fsync(file).map_err(io::Error::from);
    #[cfg(not(unix))]
    file.sync_all()
}

fn parent(path: &Path) -> &Path {
    match path.parent() {
        Some(folder) if !folder.as_os_str().is_empty() => folder,
        _ => Path::new("."),
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn temporary_for(path: &Path) -> io::Result<PathBuf> {
    let mut random = [0u8; 4];
    getrandom::fill(&mut random).map_err(io::Error::other)?;
    let hex: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(path.with_file_name(format!(".{}.{hex}.tmp", file_name(path))))
}

fn remove_if_there(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn write_synced(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(data)?;
    file.flush()?;
    sync(&file)
}

/// Writes the whole file or leaves the earlier one as it was.
pub fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    let temporary = temporary_for(path)?;
    let written = write_synced(&temporary, data).and_then(|()| fs::rename(&temporary, path));
    if let Err(error) = written {
        remove_if_there(&temporary)?;
        return Err(error);
    }
    sync_folder(parent(path))
}

/// Writes a file under a name nothing holds yet, whole or not at all.
pub fn write_new(path: &Path, data: &[u8]) -> Result<(), Error> {
    // The name is taken first, so a file that appears meanwhile is never written over.
    match OpenOptions::new().write(true).create_new(true).open(path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            let refused = Refused::new("bad-path").with("path", file_name(path));
            return Err(refused.with("reason", "exists").into());
        }
        other => drop(other?),
    }
    if let Err(error) = write_atomic(path, data) {
        remove_if_there(path)?;
        return Err(error.into());
    }
    Ok(())
}

fn open_unfollowed(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use nix::fcntl::OFlag;
        use std::os::unix::fs::OpenOptionsExt;
        // A named pipe opened without NONBLOCK hangs until something writes to it.
        options.custom_flags((OFlag::O_NOFOLLOW | OFlag::O_NONBLOCK).bits());
    }
    options.open(path)
}

/// The first `limit + 1` bytes of a regular file, so a longer one shows. A link is not followed.
pub fn read_limited(path: &Path, limit: usize) -> Result<Vec<u8>, Error> {
    let not_file = |reason: &str| {
        Refused::new("bad-path")
            .with("path", file_name(path))
            .with("reason", reason)
    };
    if fs::symlink_metadata(path).is_ok_and(|found| found.file_type().is_symlink()) {
        return Err(not_file("link").into());
    }
    let file = open_unfollowed(path)?;
    if !file.metadata()?.is_file() {
        return Err(not_file("not-a-file").into());
    }
    let mut data = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut data)?;
    Ok(data)
}

fn is_missing(error: &io::Error) -> bool {
    #[cfg(unix)]
    let looped = error.raw_os_error() == Some(nix::errno::Errno::ELOOP as i32);
    #[cfg(not(unix))]
    let looped = false;
    looped
        || matches!(
            error.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
        )
}

/// Whether a regular file is there; a folder that cannot be searched is an error, not an absence.
fn is_file(path: &Path) -> io::Result<bool> {
    match fs::metadata(path) {
        Ok(found) => Ok(found.is_file()),
        Err(error) if is_missing(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

fn record_name(key: &str) -> String {
    // Keys differ in case and hold ':', which some file systems fold or refuse.
    format!("{}{SUFFIX}", &sha256(key)[..40])
}

fn checked(key: &str) -> Result<&str, Refused> {
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-');
    if (1..=200).contains(&key.len()) && key.chars().all(allowed) {
        Ok(key)
    } else {
        Err(Refused::new("invalid-key").with("key", key))
    }
}

struct Parts {
    key: String,
    sum: String,
    text: String,
}

/// The key, the checksum and the text; `None` for a file that is not a record.
fn parts(path: &Path) -> Result<Option<Parts>, Error> {
    let data = match read_limited(path, RECORD) {
        Err(Error::Refused(_)) => return Ok(None),
        other => other?,
    };
    let Ok(whole) = String::from_utf8(data) else {
        return Ok(None);
    };
    if whole.len() > RECORD {
        return Ok(None);
    }
    // As text, so line ends another system rewrote still split the parts.
    let whole = whole.replace("\r\n", "\n").replace('\r', "\n");
    let mut split = whole.splitn(3, '\n').map(str::to_string);
    Ok(match (split.next(), split.next(), split.next()) {
        (Some(key), Some(sum), Some(text)) => Some(Parts { key, sum, text }),
        _ => None,
    })
}

fn is_temporary(name: &str) -> bool {
    let Some(rest) = name.strip_prefix('.') else {
        return false;
    };
    rest.match_indices(".record.")
        .any(|(at, _)| rest[at + 8..].ends_with(".tmp"))
}

fn is_abandoned(path: &Path) -> bool {
    let modified = fs::metadata(path).and_then(|found| found.modified());
    modified.is_ok_and(|at| SystemTime::now().duration_since(at).unwrap_or_default() > ABANDONED)
}

/// The records of one folder.
#[derive(Clone, Debug)]
pub struct Records {
    folder: PathBuf,
}

impl Records {
    pub fn new(folder: impl Into<PathBuf>) -> Self {
        Self {
            folder: folder.into(),
        }
    }

    fn path(&self, key: &str) -> Result<PathBuf, Refused> {
        Ok(self.folder.join(record_name(checked(key)?)))
    }

    /// Removes the temporary files that cut writes left.
    pub fn clear_temporary(&self) {
        let Ok(found) = fs::read_dir(&self.folder) else {
            return;
        };
        for path in found.flatten().map(|entry| entry.path()) {
            if is_temporary(&file_name(&path)) && is_abandoned(&path) {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn parsed(text: &str, key: &str) -> Result<Value, Error> {
    serde_json::from_str(text).map_err(|_| corrupt(key))
}

fn corrupt(key: &str) -> Error {
    Refused::new("corrupt").with("key", key).into()
}

fn listed(folder: &Path) -> io::Result<Vec<PathBuf>> {
    let mut names: Vec<_> = fs::read_dir(folder)?
        .map(|entry| entry.map(|found| found.file_name()))
        .collect::<io::Result<_>>()?;
    names.sort_by(|a, b| a.as_encoded_bytes().cmp(b.as_encoded_bytes()));
    let records = names
        .into_iter()
        .filter(|name| name.as_encoded_bytes().ends_with(SUFFIX.as_bytes()));
    Ok(records.map(|name| folder.join(name)).collect())
}

impl Store for Records {
    fn folder(&self) -> &Path {
        &self.folder
    }

    fn read(&self, key: &str) -> Result<Option<Value>, Error> {
        let path = self.path(key)?;
        if !is_file(&path)? {
            return Ok(None);
        }
        match parts(&path)? {
            Some(parts) if parts.key == key && sha256(&parts.text) == parts.sum => {
                parsed(&parts.text, key).map(Some)
            }
            _ => Err(corrupt(key)),
        }
    }

    fn write(&self, key: &str, value: &Value) -> Result<(), Error> {
        let path = self.path(key)?;
        let text = compact(value)?;
        let data = format!("{key}\n{}\n{text}", sha256(&text));
        if data.len() > RECORD {
            // A file past the limit would not read back, and a commit's journal has to.
            let refused = Refused::new("too-large").with("key", key);
            return Err(refused.with("size", data.len()).into());
        }
        Ok(write_atomic(&path, data.as_bytes())?)
    }

    fn remove(&self, key: &str, lasting: bool) -> Result<(), Error> {
        match fs::remove_file(self.path(key)?) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            other => other?,
        }
        if lasting {
            sync_folder(&self.folder)?;
        }
        Ok(())
    }

    fn has(&self, key: &str) -> Result<bool, Error> {
        Ok(is_file(&self.path(key)?)?)
    }

    fn stamp(&self, key: &str) -> Option<Stamp> {
        let found = fs::metadata(self.path(key).ok()?).ok()?;
        Some(stamp_of(&found))
    }

    fn sizes(&self) -> Result<IndexMap<String, usize>, Error> {
        let mut found = IndexMap::new();
        for path in listed(&self.folder)? {
            if let Some(parts) = parts(&path)?.filter(|parts| !parts.key.is_empty()) {
                found.insert(parts.key, parts.text.len());
            }
        }
        Ok(found)
    }
}

#[cfg(unix)]
fn stamp_of(found: &fs::Metadata) -> Stamp {
    use std::os::unix::fs::MetadataExt;
    let nanos = i128::from(found.mtime()) * 1_000_000_000 + i128::from(found.mtime_nsec());
    (found.ino(), nanos)
}

#[cfg(not(unix))]
fn stamp_of(found: &fs::Metadata) -> Stamp {
    let since = found
        .modified()
        .ok()
        .and_then(|at| at.duration_since(SystemTime::UNIX_EPOCH).ok());
    (found.len(), since.map_or(0, |at| at.as_nanos() as i128))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temporary_names_are_the_ones_writes_leave() {
        let names = [".abc.record.1f2e3d4c.tmp", "..record..tmp"];
        assert!(names.iter().all(|name| is_temporary(name)));
    }

    #[test]
    fn other_names_are_not_temporary() {
        let names = [
            "abc.record.1f2e3d4c.tmp",
            ".backup.slvault.1f2e3d4c.tmp",
            ".abc.record",
        ];
        assert!(!names.iter().any(|name| is_temporary(name)));
    }

    #[test]
    fn keys_are_short_and_plain() {
        assert!(checked("notes:u1:a-b_c.d").is_ok());
        let wrong = [String::new(), "a/b".to_string(), "k".repeat(201)];
        assert!(wrong.iter().all(|key| checked(key).is_err()));
    }

    #[test]
    fn a_file_is_named_by_its_key() {
        let name = format!("{}.record", &sha256("settings")[..40]);
        assert_eq!(record_name("settings"), name);
    }
}
