from typing import Any

from .answers import Refused
from .datasets import Dataset, decode, filter_keys, get_dataset_id
from .session import Session
from .snapshots import read_snapshot, read_snapshot_index
from .text import is_same

QUARANTINE = "_quarantine:"
KEPT_COPIES = 3
KEPT_FOR = 7 * 24 * 60 * 60 * 1000


def _scan_datasets(
    session: Session, datasets: list[Dataset], keys: list[str]
) -> tuple[list[tuple[str, Any]], dict[str, list[int]]]:
    unreadable: list[tuple[str, Any]] = []
    updated_at: dict[str, list[int]] = {}
    for dataset in datasets:
        times = updated_at[dataset.id] = []
        for key in filter_keys(keys, dataset):
            found, raw = session.read(key)
            try:
                document = decode(dataset, raw) if found else None
            except Refused:
                document = None
            if document:
                times.append(document["updatedAt"])
            else:
                unreadable.append((key, raw if found else None))
    return unreadable, updated_at


def _list_copies(keys: list[str]) -> list[dict[str, Any]]:
    copies = []
    for key in keys:
        if key.startswith(QUARANTINE):
            at, _, original = key[len(QUARANTINE) :].partition(":")
            copies.append({"key": key, "at": int(at) if at.isdigit() else 0, "original": original})
    return sorted(copies, key=lambda copy: -copy["at"])


def _is_copied(session: Session, copies: list[dict[str, Any]], key: str, raw: Any) -> bool:
    newest = next((copy for copy in copies if copy["original"] == key), None)
    if newest is None:
        return False
    found, value = session.read(newest["key"])
    return found and is_same(value, raw)


def _find_expired(copies: list[dict[str, Any]], now: int) -> list[str]:
    counts: dict[str, int] = {}
    expired = []
    for copy in copies:
        name = get_dataset_id(copy["original"])
        counts[name] = counts.get(name, 0) + 1
        if counts[name] > KEPT_COPIES or now - copy["at"] > KEPT_FOR:
            expired.append(copy["key"])
    return expired


def _quarantine(session: Session, unreadable: list[tuple[str, Any]], keys: list[str]) -> int:
    now = session.now
    earlier = _list_copies(keys)
    added, changes = [], []
    for key, raw in unreadable:
        if not _is_copied(session, earlier, key, raw):
            copy = f"{QUARANTINE}{now}:{key}"
            added.append({"key": copy, "at": now, "original": key})
            changes.append({"key": copy, "value": raw})
    copies = sorted(added + earlier, key=lambda copy: -copy["at"])
    session.commit(changes + [{"key": key} for key in _find_expired(copies, now)])
    return len(added)


def _find_offer(
    session: Session, unreadable: list[str], updated_at: dict[str, list[int]]
) -> dict[str, Any] | None:
    try:
        index = read_snapshot_index(session)
    except Refused:
        return None
    for snapshot in index:
        try:
            captured = read_snapshot(session, snapshot["id"])
        except Refused:
            continue
        names = {entry["id"] for entry in captured["manifest"]["datasets"]}
        datasets = [name for name in unreadable if name in names]
        if not datasets:
            return None
        times = [at for name in datasets for at in updated_at.get(name, [])]
        changed = sum(at > snapshot["createdAt"] for at in times)
        return {"snapshot": snapshot, "datasets": datasets, "changedSince": changed}
    return None


def recover_data(session: Session, only: Any = None) -> dict[str, Any]:
    keys = session.records.sorted_keys()
    datasets = [dataset for dataset in session.datasets if only is None or dataset.id in only]
    unreadable_keys, updated_at = _scan_datasets(session, datasets, keys)
    unreadable = list(dict.fromkeys(get_dataset_id(key) for key, _ in unreadable_keys))
    quarantined = _quarantine(session, unreadable_keys, keys)
    offer = _find_offer(session, unreadable, updated_at) if unreadable else None
    degraded = [name for name in unreadable if not offer or name not in offer["datasets"]]
    report = {"unreadable": unreadable, "quarantined": quarantined, "degraded": degraded}
    return {**report, "offer": offer} if offer else report
