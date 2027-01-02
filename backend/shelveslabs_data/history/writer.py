from typing import Any

from ..datasets import Dataset
from ..session import Session, transact
from .records import EMPTY, get_record_key, join_values, sort_records
from .segments import Segment, merge_coverage, merge_tombstones


def _add_part(current: Segment | None, part: dict[str, Any]) -> Segment:
    base = current or EMPTY
    existing = {get_record_key(record): record for record in reversed(base["records"])}
    added = []
    for record in part["records"]:
        own = existing.get(get_record_key(record))
        record = {**record, "revision": (own["revision"] if own else 0) + 1}
        if own:
            value, at = join_values(own, record), max(own["at"], record["at"])
            record = {**record, "value": value, "at": at}
        added.append(record)
    keys = {get_record_key(record) for record in added}
    others = [record for record in base["records"] if get_record_key(record) not in keys]
    return {
        **base,
        "records": sort_records(others + added),
        "coverage": merge_coverage(base["coverage"], part["coverage"]),
        "tombstones": merge_tombstones(base["tombstones"], []),
    }


def write_parts(
    session: Session, dataset: Dataset, account: str, parts: list[dict[str, Any]]
) -> None:
    updates = [
        (
            dataset,
            {"account": account, "id": part["id"]},
            lambda current, part=part: _add_part(current, part),
        )
        for part in parts
    ]
    transact(session, updates)
