use std::collections::HashSet;

use flate2::Crc;

use crate::inflate::{Inflated, inflate};
use crate::{Error, Refused};

/// Bytes a backup file may have.
pub const FILE: usize = 16 << 20;
/// Bytes a backup file, or a snapshot, may unpack to.
pub const UNPACKED: usize = 64 << 20;
/// Entries a backup file may hold.
pub const ENTRIES: usize = 1000;
const RATIO: u64 = 100;

// Entries are stored and dated alike, so one capture always gives the same bytes.
const UTF8_NAMES: u16 = 0x0800;
const DOS_DATE: u16 = 0x21;
const SYMLINK: u32 = 0o120000;

fn to_u16(value: usize) -> Result<u16, Error> {
    u16::try_from(value).map_err(|_| Error::Invalid)
}

fn to_u32(value: usize) -> Result<u32, Error> {
    u32::try_from(value).map_err(|_| Error::Invalid)
}

fn write_shared_fields(out: &mut Vec<u8>, name: &[u8], data: &[u8]) -> Result<(), Error> {
    let mut crc = Crc::new();
    crc.update(data);
    for half in [20, UTF8_NAMES, 0, 0, DOS_DATE] {
        out.extend(half.to_le_bytes());
    }
    for word in [crc.sum(), to_u32(data.len())?, to_u32(data.len())?] {
        out.extend(word.to_le_bytes());
    }
    out.extend(to_u16(name.len())?.to_le_bytes());
    out.extend(0u16.to_le_bytes());
    Ok(())
}

pub(crate) fn write_zip(files: &[(String, Vec<u8>)]) -> Result<Vec<u8>, Error> {
    let (mut local, mut central) = (Vec::new(), Vec::new());
    for (path, data) in files {
        let (name, offset) = (path.as_bytes(), to_u32(local.len())?);
        local.extend(0x0403_4b50u32.to_le_bytes());
        write_shared_fields(&mut local, name, data)?;
        local.extend(name);
        local.extend(data);
        central.extend(0x0201_4b50u32.to_le_bytes());
        central.extend(20u16.to_le_bytes());
        write_shared_fields(&mut central, name, data)?;
        central.extend([0; 10]);
        central.extend(offset.to_le_bytes());
        central.extend(name);
    }
    let count = to_u16(files.len())?;
    let mut end = 0x0605_4b50u32.to_le_bytes().to_vec();
    for half in [0, 0, count, count] {
        end.extend(half.to_le_bytes());
    }
    end.extend(to_u32(central.len())?.to_le_bytes());
    end.extend(to_u32(local.len())?.to_le_bytes());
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
fn read_u16(data: &[u8], at: usize) -> usize {
    usize::from(u16::from_le_bytes([data[at], data[at + 1]]))
}

fn read_u32(data: &[u8], at: usize) -> usize {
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

fn read_member(data: &[u8], at: usize) -> Result<(Member, usize), Refused> {
    if at + 46 > data.len() || &data[at..at + 4] != b"PK\x01\x02" {
        return Err(Refused::new("bad-entry").with("at", at));
    }
    let name_length = read_u16(data, at + 28);
    let raw = &data[at + 46..(at + 46 + name_length).min(data.len())];
    let external = read_u32(data, at + 38) as u32;
    let member = Member {
        path: String::from_utf8(raw.to_vec()).unwrap_or_else(|_| "\0".to_string()),
        method: read_u16(data, at + 10),
        flags: read_u16(data, at + 8),
        packed: read_u32(data, at + 20),
        size: read_u32(data, at + 24),
        offset: read_u32(data, at + 42),
        unix_mode: if data[at + 5] == 3 { external >> 16 } else { 0 },
    };
    let next = at + 46 + name_length + read_u16(data, at + 30) + read_u16(data, at + 32);
    Ok((member, next))
}

fn read_members(data: &[u8]) -> Result<Vec<Member>, Refused> {
    let end = find_end(data).ok_or_else(|| Refused::new("unknown-format"))?;
    let count = read_u16(data, end + 10);
    if count > ENTRIES {
        return Err(Refused::new("too-large").with("entries", count));
    }
    let mut at = read_u32(data, end + 16);
    let mut found = Vec::with_capacity(count);
    for _ in 0..count {
        let (member, next) = read_member(data, at)?;
        found.push(member);
        at = next;
    }
    Ok(found)
}

pub(crate) fn check_path(path: &str) -> Result<(), Refused> {
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    let empty_or_up = path.split('/').any(|part| part.is_empty() || part == "..");
    if path.contains(['\\', '\0']) || drive || empty_or_up {
        return Err(Refused::new("bad-path").with("path", path));
    }
    Ok(())
}

fn check_members(members: &[Member]) -> Result<(), Refused> {
    let paths: HashSet<&str> = members.iter().map(|member| member.path.as_str()).collect();
    if paths.len() != members.len() {
        return Err(Refused::new("bad-entry").with("reason", "duplicate"));
    }
    let unpacked: usize = members.iter().map(|member| member.size).sum();
    if unpacked > UNPACKED {
        return Err(Refused::new("too-large").with("unpacked", unpacked));
    }
    for member in members {
        let refuse = |code: &str| Err(Refused::new(code).with("path", member.path.as_str()));
        if member.unix_mode & 0o170000 == SYMLINK {
            return refuse("bad-path");
        }
        if member.flags & 1 != 0 {
            return refuse("bad-entry");
        }
        if member.packed > 0 && member.size as u64 > RATIO * member.packed as u64 {
            return refuse("too-large");
        }
        check_path(&member.path)?;
    }
    Ok(())
}

fn inflate_member(packed: &[u8], cap: usize) -> Result<Vec<u8>, Refused> {
    let broken = || Refused::new("bad-entry").with("reason", "deflate");
    match inflate(packed, false, cap).map_err(|_| broken())? {
        Inflated::Whole(out) => Ok(out),
        Inflated::Over => Err(Refused::new("too-large").with("size", cap + 1)),
        Inflated::Cut => Err(broken()),
    }
}

fn read_contents(data: &[u8], member: &Member) -> Result<Vec<u8>, Refused> {
    let at = member.offset;
    let entry = || Refused::new("bad-entry").with("path", member.path.as_str());
    if at + 30 > data.len() || &data[at..at + 4] != b"PK\x03\x04" {
        return Err(entry());
    }
    let start = (at + 30 + read_u16(data, at + 26) + read_u16(data, at + 28)).min(data.len());
    let packed = &data[start..(start + member.packed).min(data.len())];
    match member.method {
        8 => inflate_member(packed, member.size),
        0 if packed.len() == member.size => Ok(packed.to_vec()),
        _ => Err(entry()),
    }
}

pub(crate) fn read_zip(data: &[u8]) -> Result<Vec<(String, Vec<u8>)>, Refused> {
    let found = read_members(data)?;
    check_members(&found)?;
    found
        .iter()
        .map(|member| Ok((member.path.clone(), read_contents(data, member)?)))
        .collect()
}
