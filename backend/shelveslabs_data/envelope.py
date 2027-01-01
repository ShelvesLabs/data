from typing import Any

from .answers import Refused
from .archive import ENTRIES, FILE, check_path, read_zip, write_zip
from .text import canonical_json, parse_json, sha256

MANIFEST = "manifest.json"
ZIP_START = 0x50
TEXT_START = 0x7B


def write_backup(capture: dict[str, Any], container: str) -> bytes:
    if container == "text":
        return canonical_json(capture).encode("utf-8")
    entries = [(path, text.encode("utf-8")) for path, text in capture["entries"].items()]
    return write_zip([(MANIFEST, canonical_json(capture["manifest"]).encode("utf-8")), *entries])


def _decode_utf8(data: bytes) -> str | None:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _parse_text_backup(text: str | None) -> dict[str, Any]:
    raw = parse_json(text)
    if not isinstance(raw, dict) or not isinstance(raw.get("entries"), dict):
        raise Refused("bad-entry", path="")
    if len(raw["entries"]) > ENTRIES:
        raise Refused("too-large", entries=len(raw["entries"]))
    for path in raw["entries"]:
        check_path(path)
    if not all(isinstance(entry, str) for entry in raw["entries"].values()):
        raise Refused("bad-entry", path="")
    return raw


def _parse_files(files: list[tuple[str, bytes]]) -> dict[str, Any]:
    if not files or files[0][0] != MANIFEST:
        raise Refused("bad-entry", path=MANIFEST)
    entries = {}
    for path, data in files[1:]:
        text = _decode_utf8(data)
        if text is None:
            raise Refused("bad-entry", path=path)
        entries[path] = text
    return {"manifest": parse_json(_decode_utf8(files[0][1])), "entries": entries}


def _is_entry(raw: Any) -> bool:
    if not isinstance(raw, dict):
        return False
    texts = all(isinstance(raw.get(name), str) for name in ("id", "path", "sha256"))
    version = raw.get("version")
    return texts and isinstance(version, int) and not isinstance(version, bool)


def _check_format(manifest: Any) -> None:
    if not isinstance(manifest, dict) or manifest.get("format") != "shelveslabs-backup":
        raise Refused("unknown-format")
    version = manifest.get("formatVersion")
    if isinstance(version, (int, float)) and not isinstance(version, bool) and version > 1:
        raise Refused("newer-format", version=version)
    if version != 1 or isinstance(version, bool):
        raise Refused("unknown-format")
    datasets = manifest.get("datasets")
    if not isinstance(datasets, list) or not all(map(_is_entry, datasets)):
        raise Refused("bad-entry", path=MANIFEST)


def _check_origin(manifest: dict[str, Any], products: list[str], scope: Any) -> None:
    if manifest.get("product") not in products:
        raise Refused("wrong-product", product=str(manifest.get("product")))
    if scope is not None and manifest.get("scope") != scope:
        raise Refused("wrong-scope")


def _check_entries(capture: dict[str, Any]) -> None:
    datasets = capture["manifest"]["datasets"]
    listed = {entry["path"] for entry in datasets}
    for path in capture["entries"]:
        if path not in listed:
            raise Refused("bad-entry", path=path, reason="unlisted")
    for entry in datasets:
        path = entry["path"]
        text = capture["entries"].get(path)
        if text is None:
            raise Refused("bad-entry", path=path, reason="missing")
        if len(text.encode("utf-8")) != entry.get("size") or sha256(text) != entry["sha256"]:
            raise Refused("checksum", path=path)


def verify_backup(
    capture: dict[str, Any], products: list[str], scope: Any = None
) -> dict[str, Any]:
    _check_format(capture["manifest"])
    _check_origin(capture["manifest"], products, scope)
    _check_entries(capture)
    return capture


def read_backup(
    data: bytes, products: list[str], scope: Any = None, max_bytes: int = FILE
) -> dict[str, Any]:
    if len(data) > max_bytes:
        raise Refused("too-large", size=len(data))
    if data[:1] == bytes([TEXT_START]):
        capture = _parse_text_backup(_decode_utf8(data))
    elif data[:1] == bytes([ZIP_START]):
        capture = _parse_files(read_zip(data))
    else:
        raise Refused("unknown-format")
    return verify_backup(capture, products, scope)


def digest_capture(capture: dict[str, Any]) -> str:
    datasets = capture["manifest"]["datasets"]
    return sha256("\n".join(f"{entry['id']}:{entry['sha256']}" for entry in datasets))
