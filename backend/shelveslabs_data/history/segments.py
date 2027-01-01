from collections.abc import Iterable
from typing import Any

from ..datasets import Dataset, read_document
from ..session import Session
from ..text import to_json
from .periods import join_ranges, overlaps, period_range
from .records import (
    EMPTY,
    Record,
    drop_folded,
    get_record_key,
    get_series_key,
    is_segment,
    sort_records,
)

Segment = dict[str, Any]


def _is_removed(tombstones: list[Any], record: Record) -> bool:
    return any(
        get_series_key(stone) == get_series_key(record)
        and overlaps(stone["range"], period_range(record["period"]))
        for stone in tombstones
    )


def _merge_records(current: Segment, incoming: Segment, revive: bool) -> list[Record]:
    merged = {get_record_key(record): record for record in current["records"]}
    for record in incoming["records"]:
        if not revive and _is_removed(current["tombstones"], record):
            continue
        key = get_record_key(record)
        if key not in merged or record["revision"] > merged[key]["revision"]:
            merged[key] = record
    return list(merged.values())


def merge_coverage(a: Iterable[Any], b: Iterable[Any]) -> list[Any]:
    origins: dict[str, dict[str, Any]] = {}
    for span in [*a, *b]:
        found = origins.setdefault(
            to_json(span["origin"]), {"origin": span["origin"], "ranges": []}
        )
        found["ranges"].append(span["range"])
    return [
        {"origin": found["origin"], "range": span}
        for _, found in sorted(origins.items())
        for span in join_ranges(found["ranges"])
    ]


def merge_tombstones(a: list[Any], b: list[Any]) -> list[Any]:
    latest: dict[str, Any] = {}
    for stone in [*a, *b]:
        key = to_json({name: value for name, value in stone.items() if name != "at"})
        if key not in latest or stone["at"] > latest[key]["at"]:
            latest[key] = stone
    return sorted(latest.values(), key=to_json)


def merge_segments(current: Segment | None, incoming: Segment, revive: bool = False) -> Segment:
    base = current or EMPTY
    return {
        "records": sort_records(drop_folded(_merge_records(base, incoming, revive))),
        "coverage": merge_coverage(base["coverage"], incoming["coverage"]),
        "tombstones": merge_tombstones(base["tombstones"], incoming["tombstones"]),
    }


def history_dataset(id: str, observed: Iterable[str] = (), quota: int | None = None) -> Dataset:
    """Metrics in `observed` are readings of one figure: a query answers the later one."""
    return Dataset(
        id=id,
        version=1,
        scope="account",
        durability="essential",
        validate=is_segment,
        merge=merge_segments,
        replace=lambda _, incoming: incoming,
        quota=quota,
        section="history",
        observed=frozenset(observed),
    )


def list_accounts(session: Session, dataset: Dataset) -> list[str]:
    prefix = dataset.id + ":"
    own = [key.split(":")[1] for key in session.records.sorted_keys() if key.startswith(prefix)]
    return list(dict.fromkeys(own))


def read_segments(
    session: Session, dataset: Dataset, account: str, ids: list[str]
) -> list[tuple[str, Segment]]:
    found = []
    for one in ids:
        document = read_document(session.records, dataset, {"account": account, "id": one})
        if document:
            found.append((one, document["value"]))
    return found
