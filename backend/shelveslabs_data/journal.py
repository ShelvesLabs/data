"""A commit over a folder of records: stage every value, record the journal, apply, then clear both.
Staged values are written before the journal, so a journal on disk always names a complete set; the
checksums catch a staged value that changed after it was written. The keys and the journal's shape
are the ones the TypeScript side uses over a store without its own commit."""

from typing import Any

from .answers import Refused
from .files import Records
from .text import compact, sha256

JOURNAL = "_journal"
STAGED = "_staged:"


def _change(raw: Any) -> tuple[str, bool, Any]:
    if not isinstance(raw, dict) or not isinstance(raw.get("key"), str):
        raise Refused("invalid-value", reason="change")
    return raw["key"], "value" in raw, raw.get("value")


def _entry(at: int, change: tuple[str, bool, Any]) -> dict[str, str]:
    key, writes, value = change
    if not writes:
        return {"key": key}
    return {"key": key, "staged": f"{STAGED}{at}", "sum": sha256(compact(value))}


def _apply(records: Records, changes: list[tuple[str, bool, Any]]) -> None:
    for key, writes, value in changes:
        if writes:
            records.write(key, value)
        else:
            records.remove(key)


def _clear_staged(records: Records) -> None:
    for key in records.sizes():
        if key.startswith(STAGED):
            records.remove(key)


def commit(records: Records, raw_changes: Any) -> None:
    """Applies the changes whole or not at all; a cut after the journal is finished by `recover`."""
    changes = [_change(raw) for raw in raw_changes or []]
    try:
        for at, (_, writes, value) in enumerate(changes):
            if writes:
                records.write(f"{STAGED}{at}", value)
        entries = [_entry(at, change) for at, change in enumerate(changes)]
        records.write(JOURNAL, {"step": "apply", "entries": entries})
    except Exception:
        _clear_staged(records)
        raise
    _apply(records, changes)
    records.remove(JOURNAL)
    _clear_staged(records)


def _staged(records: Records, entry: dict[str, Any]) -> tuple[str, bool, Any] | None:
    if "staged" not in entry:
        return entry["key"], False, None
    try:
        found, value = records.read(entry["staged"])
    except Refused:
        return None
    intact = found and sha256(compact(value)) == entry.get("sum")
    return (entry["key"], True, value) if intact else None


def _entries(journal: Any) -> list[dict[str, Any]] | None:
    entries = journal.get("entries") if isinstance(journal, dict) else None
    if not isinstance(entries, list):
        return None
    valid = all(isinstance(entry, dict) and isinstance(entry.get("key"), str) for entry in entries)
    return entries if valid else None


def _replay(records: Records, entries: list[dict[str, Any]]) -> str:
    changes = [_staged(records, entry) for entry in entries]
    if any(change is None for change in changes):
        return "rolled-back"
    _apply(records, [change for change in changes if change is not None])
    return "finished"


def recover(records: Records) -> str:
    """Finishes a commit cut after its journal when every staged value is intact, and rolls it back
    otherwise: `none`, `finished` or `rolled-back`."""
    try:
        found, journal = records.read(JOURNAL)
    except Refused:
        found, journal = True, None
    if not found:
        _clear_staged(records)
        return "none"
    entries = _entries(journal)
    outcome = _replay(records, entries) if entries is not None else "rolled-back"
    records.remove(JOURNAL)
    _clear_staged(records)
    return outcome
