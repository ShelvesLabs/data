from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from . import journal
from .answers import Refused
from .datasets import Dataset, build_key, get_dataset_id, is_record, read_document
from .files import Records
from .text import is_same, to_json

Change = dict[str, Any]
Update = tuple[Dataset, Mapping[str, Any], Callable[[Any], Any]]


@dataclass
class Session:
    records: Records
    datasets: list[Dataset]
    product: str
    active: str
    now: int
    watermark: int
    random: Callable[[int], bytes]
    minimum_gap: int = 0
    warn_at: float = float("inf")

    def commit(self, changes: list[Change]) -> None:
        if changes:
            journal.commit(self.records, changes)

    def read(self, key: str) -> tuple[bool, Any]:
        try:
            return self.records.read(key)
        except Refused:
            return False, None


def _read_current(records: Records, key: str) -> dict[str, Any] | None:
    try:
        found, raw = records.read(key)
    except Refused as refusal:
        # A corrupt value can still be written over.
        if refusal.code == "corrupt":
            return None
        raise
    return raw if found and is_record(raw) else None


def _check_stored(dataset: Dataset, stored: dict[str, Any] | None, revision: int | None) -> None:
    if stored is None:
        return
    if stored["version"] > dataset.version:
        raise Refused("newer-schema", dataset=dataset.id, version=stored["version"])
    if revision is not None and revision < stored["revision"]:
        raise Refused("stale-revision", dataset=dataset.id, revision=stored["revision"])


def _check_quota(records: Records, dataset: Dataset, change: Change) -> None:
    if dataset.quota is None:
        return
    sizes = records.sizes()
    others = sum(
        size
        for key, size in sizes.items()
        if key != change["key"] and get_dataset_id(key) == dataset.id
    )
    if others + len(to_json(change["value"]).encode("utf-8")) > dataset.quota:
        raise Refused("over-quota", dataset=dataset.id, quota=dataset.quota)


def prepare_write(
    session: Session,
    dataset: Dataset,
    value: Any,
    place: Mapping[str, Any],
    revision: int | None = None,
) -> Change:
    key = build_key(dataset, place)
    if not dataset.validate(value):
        raise Refused("invalid-value", dataset=dataset.id)
    stored = _read_current(session.records, key)
    _check_stored(dataset, stored, revision)
    if revision is None:
        revision = (stored["revision"] if stored else 0) + 1
    record = {
        "version": dataset.version,
        "revision": revision,
        "updatedAt": session.now,
        "value": value,
    }
    change = {"key": key, "value": record}
    _check_quota(session.records, dataset, change)
    return change


def _prepare_update(session: Session, update: Update) -> Change:
    dataset, place, next_value = update
    current = read_document(session.records, dataset, place)
    value = next_value(current["value"] if current else None)
    if value is None:
        return {"key": build_key(dataset, place)}
    return prepare_write(session, dataset, value, place)


def transact(session: Session, updates: list[Update]) -> None:
    session.commit([_prepare_update(session, update) for update in updates])


def verify_changes(session: Session, changes: list[Change]) -> None:
    for change in changes:
        found, value = session.records.read(change["key"])
        if not is_same(value if found else None, change.get("value")):
            raise Refused("corrupt", key=change["key"])
