from typing import Any

from ..datasets import Dataset, list_documents
from ..session import Session, transact
from .periods import Range, check_range, clip_range, cut_range, overlaps, period_range
from .records import EMPTY
from .segments import Segment, list_accounts, merge_segments

EVERYTHING = {"from": "0000-01-01", "to": "9999-12-31"}


def cut_segment(segment: Segment, one: str, span: Range, at: int) -> Segment:
    removed_range = clip_range(span, period_range(one)) or span
    records, tombstones = [], [*segment["tombstones"]]
    for record in segment["records"]:
        if not overlaps(period_range(record["period"]), span):
            records.append(record)
            continue
        series = {"origin": record["origin"], "metric": record["metric"]}
        if record.get("entity") is not None:
            series["entity"] = record["entity"]
        tombstones.append({**series, "kind": record["kind"], "range": removed_range, "at": at})
    coverage = [
        {"origin": item["origin"], "range": rest}
        for item in segment["coverage"]
        for rest in cut_range(item["range"], span)
    ]
    cut = {"records": records, "coverage": coverage, "tombstones": []}
    return merge_segments(cut, {**EMPTY, "tombstones": tombstones})


def _find_targets(
    session: Session, dataset: Dataset, span: Range, account: str | None
) -> list[tuple[str, str]]:
    found = []
    for one in [account] if account else list_accounts(session, dataset):
        ids = list_documents(session.records, dataset, one)
        found.extend((one, segment) for segment in ids if overlaps(period_range(segment), span))
    return found


def remove_history(
    session: Session, dataset: Dataset, raw: Any, at: int, account: str | None = None
) -> int:
    span = check_range(raw) if raw is not None else EVERYTHING
    found = _find_targets(session, dataset, span, account)
    updates = [
        (
            dataset,
            {"account": one, "id": segment},
            lambda current, segment=segment: cut_segment(current or EMPTY, segment, span, at),
        )
        for one, segment in found
    ]
    transact(session, updates)
    return len(found)


def merge_history(
    session: Session, dataset: Dataset, incoming: list[dict[str, Any]], revive: bool = False
) -> None:
    updates = [
        (
            dataset,
            {"account": item["account"], "id": item["id"]},
            lambda current, item=item: merge_segments(current, item["segment"], revive),
        )
        for item in incoming
    ]
    transact(session, updates)
