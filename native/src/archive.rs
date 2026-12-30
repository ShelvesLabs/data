//! A ZIP file of stored entries, written byte for byte as the other sides write it, and a reader
//! that takes stored and deflated entries within limits. Everything read is untrusted: names,
//! sizes and attributes are checked before any byte is used.

use std::collections::HashSet;

use flate2::Crc;

use crate::inflate::{Inflated, inflate};
use crate::{Error, Refused};

/// The most a backup file may hold.
pub const FILE: usize = 16 << 20;
/// The most a backup file, or a snapshot, may unpack to.
pub const UNPACKED: usize = 64 << 20;
/// The most entries a backup file may hold.
pub const ENTRIES: usize = 1000;
const RATIO: u64 = 100;

// Names in UTF-8, every entry stored, and a fixed time, so one capture always gives the same bytes.
const UTF8_NAMES: u16 = 0x0800;
const DOS_DATE: u16 = 0x21;
const SYMLINK: u32 = 0o120000;

fn small(value: usize) -> Result<u16, Error> {
    u16::try_from(value).map_err(|_| Error::Invalid)
}

fn large(value: usize) -> Result<u32, Error> {
    u32::try_from(value).map_err(|_| Error::Invalid)
}

fn common(out: &mut Vec<u8>, name: &[u8], data: &[u8]) -> Result<(), Error> {
    let mut crc = Crc::new();
    crc.update(data);
    for half in [20, UTF8_NAMES, 0, 0, DOS_DATE] {
        out.extend(half.to_le_bytes());
    }
    for word in [crc.sum(), large(data.len())?, large(data.len())?] {
        out.extend(word.to_le_bytes());
    }
    out.extend(small(name.len())?.to_le_bytes());
    out.extend(0u16.to_le_bytes());
    Ok(())
}

/// A ZIP file holding the files in the order given.
pub(crate) fn write_zip(files: &[(String, Vec<u8>)]) -> Result<Vec<u8>, Error> {
    let (mut local, mut central) = (Vec::new(), Vec::new());
    for (path, data) in files {
        let (name, offset) = (path.as_bytes(), large(local.len())?);
        local.extend(0x0403_4b50u32.to_le_bytes());
        common(&mut local, name, data)?;
        local.extend(name);
        local.extend(data);
        central.extend(0x0201_4b50u32.to_le_bytes());
        central.extend(20u16.to_le_bytes());
        common(&mut central, name, data)?;
        central.extend([0; 10]);
        central.extend(offset.to_le_bytes());
        central.extend(name);
    }
    let count = small(files.len())?;
    let mut end = 0x0605_4b50u32.to_le_bytes().to_vec();
    for half in [0, 0, count, count] {
        end.extend(half.to_le_bytes());
    }
    end.extend(large(central.len())?.to_le_bytes());
    end.extend(large(local.len())?.to_le_bytes());
    end.extend(0u16.to_le_bytes());
    Ok([local, central, end].concat())
}

struct Member {
    path: String,
    method: usize,
    flags: usize,
    packed: usize,
    size: usize,
    offset: usize,
    unix_mode: u32,
}

// Every read below follows a check that the bytes are there.
fn half(data: &[u8], at: usize) -> usize {
    usize::from(u16::from_le_bytes([data[at], data[at + 1]]))
}

fn word(data: &[u8], at: usize) -> usize {
    u32::from_le_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]]) as usize
}

fn find_end(data: &[u8]) -> Option<usize> {
    let start = data.len().saturating_sub(65_557);
    let end = data.len().saturating_sub(18);
    let window = data.get(start..end)?;
    window
        .windows(4)
        .rposition(|four| four == b"PK\x05\x06")
        .map(|at| start + at)
}

fn member_at(data: &[u8], at: usize) -> Result<(Member, usize), Refused> {
    if at + 46 > data.len() || &data[at..at + 4] != b"PK\x01\x02" {
        return Err(Refused::new("bad-entry").with("at", at));
    }
    let name_length = half(data, at + 28);
    let raw = &data[at + 46..(at + 46 + name_length).min(data.len())];
    let external = word(data, at + 38) as u32;
    let member = Member {
        path: String::from_utf8(raw.to_vec()).unwrap_or_else(|_| "\0".to_string()),
        method: half(data, at + 10),
        flags: half(data, at + 8),
        packed: word(data, at + 20),
        size: word(data, at + 24),
        offset: word(data, at + 42),
        unix_mode: if data[at + 5] == 3 { external >> 16 } else { 0 },
    };
    let next = at + 46 + name_length + half(data, at + 30) + half(data, at + 32);
    Ok((member, next))
}

fn members(data: &[u8]) -> Result<Vec<Member>, Refused> {
    let end = find_end(data).ok_or_else(|| Refused::new("unknown-format"))?;
    let count = half(data, end + 10);
    if count > ENTRIES {
        return Err(Refused::new("too-large").with("entries", count));
    }
    let mut at = word(data, end + 16);
    let mut found = Vec::with_capacity(count);
    for _ in 0..count {
        let (member, next) = member_at(data, at)?;
        found.push(member);
        at = next;
    }
    Ok(found)
}

/// Why a path cannot be an entry: absolute, with `..`, an empty part or a backslash.
pub(crate) fn bad_path(path: &str) -> Option<Refused> {
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    let wrong = path.contains(['\\', '\0']) || drive;
    let empty_or_up = path.split('/').any(|part| part.is_empty() || part == "..");
    (wrong || empty_or_up).then(|| Refused::new("bad-path").with("path", path))
}

fn refused(member: &Member) -> Option<Refused> {
    let refusal = |code: &str| Some(Refused::new(code).with("path", member.path.as_str()));
    if member.unix_mode & 0o170000 == SYMLINK {
        return refusal("bad-path");
    }
    if member.flags & 1 != 0 {
        return refusal("bad-entry");
    }
    if member.packed > 0 && member.size as u64 > RATIO * member.packed as u64 {
        return refusal("too-large");
    }
    bad_path(&member.path)
}

fn check(found: &[Member]) -> Result<(), Refused> {
    let paths: HashSet<&str> = found.iter().map(|member| member.path.as_str()).collect();
    if paths.len() != found.len() {
        return Err(Refused::new("bad-entry").with("reason", "duplicate"));
    }
    let unpacked: usize = found.iter().map(|member| member.size).sum();
    if unpacked > UNPACKED {
        return Err(Refused::new("too-large").with("unpacked", unpacked));
    }
    found.iter().find_map(refused).map_or(Ok(()), Err)
}

fn inflated(packed: &[u8], cap: usize) -> Result<Vec<u8>, Refused> {
    let broken = || Refused::new("bad-entry").with("reason", "deflate");
    match inflate(packed, false, cap).map_err(|_| broken())? {
        Inflated::Whole(out) => Ok(out),
        Inflated::Over => Err(Refused::new("too-large").with("size", cap + 1)),
        Inflated::Cut => Err(broken()),
    }
}

fn contents(data: &[u8], member: &Member) -> Result<Vec<u8>, Refused> {
    let at = member.offset;
    let entry = || Refused::new("bad-entry").with("path", member.path.as_str());
    if at + 30 > data.len() || &data[at..at + 4] != b"PK\x03\x04" {
        return Err(entry());
    }
    let start = (at + 30 + half(data, at + 26) + half(data, at + 28)).min(data.len());
    let packed = &data[start..(start + member.packed).min(data.len())];
    match member.method {
        8 => inflated(packed, member.size),
        0 if packed.len() == member.size => Ok(packed.to_vec()),
        _ => Err(entry()),
    }
}

/// The entries of a ZIP file, in order, or the refusal.
pub(crate) fn read_zip(data: &[u8]) -> Result<Vec<(String, Vec<u8>)>, Refused> {
    let found = members(data)?;
    check(&found)?;
    found
        .iter()
        .map(|member| Ok((member.path.clone(), contents(data, member)?)))
        .collect()
}
