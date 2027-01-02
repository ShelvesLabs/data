from contextlib import suppress
from pathlib import Path
from typing import Any

from .answers import Refused
from .files import Records, Stamp, sync_folder
from .text import is_same, sha256, to_json

JOURNAL = "_journal"
STAGED = "_staged:"

# The journal of a commit that failed and could not be undone, by folder. It is never finished, as
# its caller may write the same again.
_refused_journals: dict[Path, Stamp] = {}


def _parse_change(raw: Any) -> tuple[str, bool, Any]:
    if not isinstance(raw, dict) or not isinstance(raw.get("key"), str):
        raise Refused("invalid-value", reason="change")
    return raw["key"], "value" in raw, raw.get("value")


def _build_entry(records: Records, index: int, change: tuple[str, bool, Any]) -> dict[str, Any]:
    key, writes, value = change
    try:
        found, current = records.read(key)
        before = {"value": current} if found else {}
    except Refused as refusal:
        # A corrupt value can still be written over.
        if refusal.code != "corrupt":
            raise
        before = {}
    if not writes:
        return {"key": key, "before": before}
    staged = f"{STAGED}{index}"
    return {"key": key, "staged": staged, "sum": sha256(to_json(value)), "before": before}


def _apply_changes(records: Records, changes: list[tuple[str, bool, Any]]) -> None:
    for key, writes, value in changes:
        if writes:
            records.write(key, value)
        else:
            records.remove(key)


def _clear_staged(records: Records) -> None:
    for key in records.sizes():
        if key.startswith(STAGED):
            records.remove(key, lasting=False)


def _remove_journal(records: Records) -> None:
    """The commit ends with its journal; staged values that would not go wait for the next one."""
    try:
        records.remove(JOURNAL)
        _clear_staged(records)
    except OSError:
        if records.has(JOURNAL):
            raise
        # Gone but not synced, it could be back after a power cut, in need of what it names.
        with suppress(OSError):
            sync_folder(records.folder)
    _refused_journals.pop(records.folder, None)


def _undo_failed(records: Records, entries: list[dict[str, Any]]) -> None:
    stamp = records.stamp(JOURNAL)
    try:
        if stamp is None:
            _clear_staged(records)
        elif is_same(_read_entries(records), entries):
            _undo_entries(records, entries)
    except (OSError, Refused):
        if stamp:
            _refused_journals[records.folder] = stamp


def commit(records: Records, raw_changes: Any) -> None:
    """Every value is staged before the journal, so a journal always names a complete set."""
    changes = [_parse_change(raw) for raw in raw_changes or []]
    entries = [_build_entry(records, index, change) for index, change in enumerate(changes)]
    try:
        for index, (_, writes, value) in enumerate(changes):
            if writes:
                records.write(f"{STAGED}{index}", value)
        records.write(JOURNAL, {"step": "apply", "entries": entries})
        _apply_changes(records, changes)
        _remove_journal(records)
    except Exception:
        _undo_failed(records, entries)
        raise


def _read_staged(records: Records, entry: dict[str, Any]) -> tuple[str, bool, Any] | None:
    if "staged" not in entry:
        return entry["key"], False, None
    try:
        found, value = records.read(entry["staged"])
    except Refused:
        return None
    intact = found and sha256(to_json(value)) == entry.get("sum")
    return (entry["key"], True, value) if intact else None


def _is_entry(entry: Any) -> bool:
    # A journal without `before` still reads; its commit then rolls back without undoing.
    return (
        isinstance(entry, dict)
        and isinstance(entry.get("key"), str)
        and isinstance(entry.get("before", {}), dict)
    )


def _parse_entries(journal: Any) -> list[dict[str, Any]] | None:
    entries = journal.get("entries") if isinstance(journal, dict) else None
    if not isinstance(entries, list):
        return None
    return entries if all(_is_entry(entry) for entry in entries) else None


def _is_applied(records: Records, change: tuple[str, bool, Any]) -> bool:
    key, writes, value = change
    try:
        found, stored = records.read(key)
    except Refused:
        return False
    return found == writes and is_same(stored, value)


def _apply_missing(records: Records, changes: list[tuple[str, bool, Any]]) -> None:
    """Skips what is already there: writing over an equal value would need room for both."""
    # Whoever wrote what is there, the journal included, may not have synced it.
    sync_folder(records.folder)
    last = {change[0]: change for change in changes}.values()
    _apply_changes(records, [change for change in last if not _is_applied(records, change)])


def _undo_entries(records: Records, entries: list[dict[str, Any]]) -> None:
    """Staged values go first and the keys go back last to first, so none needs more room."""
    _clear_staged(records)
    befores = [(entry["key"], entry["before"]) for entry in entries if "before" in entry]
    _apply_missing(records, [(key, "value" in old, old.get("value")) for key, old in befores[::-1]])
    _remove_journal(records)


def _replay_entries(records: Records, entries: list[dict[str, Any]]) -> bool:
    staged = [_read_staged(records, entry) for entry in entries]
    changes = [change for change in staged if change is not None]
    if len(changes) < len(staged):
        return False
    try:
        _apply_missing(records, changes)
    except OSError:
        return False
    _remove_journal(records)
    return True


def _read_entries(records: Records) -> list[dict[str, Any]] | None:
    try:
        return _parse_entries(records.read(JOURNAL)[1])
    except Refused:
        return None


def recover(records: Records) -> str:
    if not records.has(JOURNAL):
        with suppress(OSError):
            if any(key.startswith(STAGED) for key in records.sizes()):
                # Staged values may go only once the journal is gone for good.
                sync_folder(records.folder)
                _clear_staged(records)
        return "none"
    entries = _read_entries(records)
    if entries is None:
        _remove_journal(records)
        return "rolled-back"
    refused = _refused_journals.get(records.folder)
    if (refused is None or refused != records.stamp(JOURNAL)) and _replay_entries(records, entries):
        return "finished"
    _undo_entries(records, entries)
    return "rolled-back"


class _RecordsBefore(Records):
    def __init__(self, records: Records, failure: Exception) -> None:
        super().__init__(records.folder)
        self._failure = failure
        entries = _read_entries(records) or []
        self._before = {entry["key"]: entry["before"] for entry in entries if "before" in entry}

    def read(self, key: Any) -> tuple[bool, Any]:
        if key not in self._before:
            return super().read(key)
        before = self._before[key]
        return "value" in before, before.get("value")

    def has(self, key: str) -> bool:
        return "value" in self._before[key] if key in self._before else super().has(key)

    def sorted_keys(self) -> list[str]:
        return [k for k in super().sorted_keys() if k != JOURNAL and not k.startswith(STAGED)]

    def sizes(self) -> dict[str, int]:
        found = {key: size for key, size in super().sizes().items() if key not in self._before}
        for key, before in self._before.items():
            if "value" in before:
                found[key] = len(to_json(before["value"]).encode("utf-8"))
        return found

    def write(self, key: Any, value: Any) -> None:
        raise self._failure

    def remove(self, key: Any, lasting: bool = True) -> None:
        raise self._failure


def settle(records: Records) -> tuple[Records, str]:
    stamp = records.stamp(JOURNAL)
    try:
        return records, recover(records)
    except (OSError, Refused) as failure:
        # What reads as undone is never finished later.
        if stamp:
            _refused_journals[records.folder] = stamp
        return _RecordsBefore(records, failure), "rolled-back"


def open_for_reading(records: Records) -> Records:
    return _RecordsBefore(records, Refused("unavailable")) if records.has(JOURNAL) else records
