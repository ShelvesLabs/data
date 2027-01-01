import errno
import hashlib
import io
import json
import os
import re
import secrets
import stat
import time
from contextlib import suppress
from pathlib import Path
from typing import Any

from .answers import Refused
from .text import sha256, to_json

KEY = re.compile(r"[A-Za-z0-9._:-]{1,200}")
SUFFIX = ".record"
# Seconds: an older temporary file belongs to a write that was cut.
ABANDONED = 600
Stamp = tuple[int, int]
RECORD = 64 << 20

# Windows lacks the first three and needs the last, or it reads bytes as text.
NO_LINK = getattr(os, "O_NOFOLLOW", 0)
NO_BLOCK = getattr(os, "O_NONBLOCK", 0)
FOLDER = getattr(os, "O_DIRECTORY", None)
BYTES = getattr(os, "O_BINARY", 0)


def sync_folder(folder: Path) -> None:
    if FOLDER is None:
        return
    handle = os.open(folder, os.O_RDONLY | FOLDER)
    try:
        os.fsync(handle)
    finally:
        os.close(handle)


def write_atomic(path: Path, data: bytes) -> None:
    temporary = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    try:
        with open(temporary, "xb") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    except OSError:
        temporary.unlink(missing_ok=True)
        raise
    sync_folder(path.parent)


def write_new(path: Path, data: bytes) -> None:
    try:
        # The name is taken first, so a file that appears meanwhile is never written over.
        open(path, "xb").close()
    except FileExistsError as error:
        raise Refused("bad-path", path=path.name, reason="exists") from error
    try:
        write_atomic(path, data)
    except OSError:
        path.unlink(missing_ok=True)
        raise


def _is_file(path: Path) -> bool:
    """Unlike `Path.is_file` on Python 3.14, fails for a folder that cannot be searched."""
    try:
        return stat.S_ISREG(os.stat(path).st_mode)
    except OSError as error:
        if error.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
            return False
        raise


def read_limited(path: Path, limit: int) -> bytes:
    """Reads one byte past `limit`, so a longer file shows."""
    if path.is_symlink():
        raise Refused("bad-path", path=path.name, reason="link")
    # A named pipe opened without NO_BLOCK hangs until something writes to it.
    handle = os.open(path, os.O_RDONLY | NO_LINK | NO_BLOCK | BYTES)
    if not stat.S_ISREG(os.fstat(handle).st_mode):
        os.close(handle)
        raise Refused("bad-path", path=path.name, reason="not-a-file")
    with open(handle, "rb") as file:
        return file.read(limit + 1)


def _get_file_name(key: str) -> str:
    # Keys differ in case and hold ':', which some file systems fold or refuse.
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:40] + SUFFIX


def _check_key(key: Any) -> str:
    if not isinstance(key, str) or not KEY.fullmatch(key):
        raise Refused("invalid-key", key=str(key))
    return key


def _read_parts(path: Path) -> tuple[str, str, str]:
    try:
        data = read_limited(path, RECORD)
        if len(data) > RECORD:
            return "", "", ""
        # As text, so line ends another system rewrote still split the parts.
        whole = io.TextIOWrapper(io.BytesIO(data), encoding="utf-8").read()
        key, total, text = whole.split("\n", 2)
    except (Refused, UnicodeDecodeError, ValueError):
        return "", "", ""
    return key, total, text


class Records:
    def __init__(self, folder: Path) -> None:
        self.folder = folder

    def read(self, key: Any) -> tuple[bool, Any]:
        path = self.folder / _get_file_name(_check_key(key))
        if not _is_file(path):
            return False, None
        stored, total, text = _read_parts(path)
        if stored != key or sha256(text) != total:
            raise Refused("corrupt", key=key)
        try:
            return True, json.loads(text)
        except ValueError as error:
            raise Refused("corrupt", key=key) from error

    def write(self, key: Any, value: Any) -> None:
        key = _check_key(key)
        text = to_json(value)
        data = f"{key}\n{sha256(text)}\n{text}".encode()
        if len(data) > RECORD:
            # A longer file would not read back, and a commit's journal has to.
            raise Refused("too-large", key=key, size=len(data))
        write_atomic(self.folder / _get_file_name(key), data)

    def has(self, key: str) -> bool:
        return _is_file(self.folder / _get_file_name(_check_key(key)))

    def stamp(self, key: str) -> Stamp | None:
        try:
            found = os.stat(self.folder / _get_file_name(_check_key(key)))
        except OSError:
            return None
        return found.st_ino, found.st_mtime_ns

    def clear_temporary(self) -> None:
        for path in self.folder.glob(f".*{SUFFIX}.*.tmp"):
            with suppress(OSError):
                if time.time() - path.stat().st_mtime > ABANDONED:
                    path.unlink()

    def sorted_keys(self) -> list[str]:
        return sorted(self.sizes())

    def remove(self, key: Any, lasting: bool = True) -> None:
        """When not `lasting`, the key may be back after a power cut."""
        try:
            (self.folder / _get_file_name(_check_key(key))).unlink()
        except FileNotFoundError:
            return
        if lasting:
            sync_folder(self.folder)

    def sizes(self) -> dict[str, int]:
        found = {}
        # A glob takes a folder it cannot read for an empty one.
        for name in sorted(os.listdir(self.folder)):
            key, _, text = (
                _read_parts(self.folder / name) if name.endswith(SUFFIX) else ("", "", "")
            )
            if key:
                found[key] = len(text.encode("utf-8"))
        return found
