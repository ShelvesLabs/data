from typing import Any

from ..datasets import Dataset
from ..session import Session
from .periods import (
    Range,
    check_range,
    clip_range,
    cut_range,
    is_inside,
    join_ranges,
    list_months,
    list_years,
    overlaps,
    period_range,
)
from .records import Record, drop_folded, join_records, list_counted_ranges, pick_later
from .segments import read_segments


def _keep_latest_per_period(records: list[Record]) -> list[Record]:
    by_period: dict[str, Record] = {}
    for record in records:
        own = by_period.get(record["period"])
        by_period[record["period"]] = pick_later(own, record) if own else record
    return list(by_period.values())


def _compute_coverage(collected: list[Range], cut: list[Record], span: Range) -> dict[str, Any]:
    """A period joined with days out of the range cannot be told apart, so it is not covered."""
    covered = collected
    for record in cut:
        days = period_range(record["period"])
        covered = [part for item in covered for part in cut_range(item, days)]
    whole = len(covered) == 1 and covered[0] == span
    status = "known" if whole else "partial" if covered else "unknown"
    return {"covered": covered, "status": status}


def _join_by_entity(
    records: list[Record], wanted: list[Any] | None, observed: bool
) -> list[dict[str, Any]]:
    groups: dict[str, list[Record]] = {}
    for record in records:
        groups.setdefault(record.get("entity") or "", []).append(record)
    found = list(dict.fromkeys(record.get("entity") for record in records))
    results = []
    for entity in wanted if wanted is not None else found or [None]:
        group = groups.get(entity or "", [])
        counted = _keep_latest_per_period(group) if observed else group
        result = {} if entity is None else {"entity": entity}
        if counted:
            result["value"] = join_records(counted)["value"]
        results.append(result)
    return results


def query_range(session: Session, dataset: Dataset, query: dict[str, Any]) -> list[dict[str, Any]]:
    span = check_range(query.get("range"))
    account = query.get("account")
    account = "unassigned" if account is None else account
    ids = list_months(span) + list_years(span)
    segments = [segment for _, segment in read_segments(session, dataset, account, ids)]

    within, cut = [], []
    for record in drop_folded([record for segment in segments for record in segment["records"]]):
        counted = list_counted_ranges(record)
        if all(is_inside(days, span) for days in counted):
            within.append(record)
        elif any(overlaps(days, span) for days in counted):
            cut.append(record)
    spans = [item["range"] for segment in segments for item in segment["coverage"]]
    collected = join_ranges([part for part in (clip_range(item, span) for item in spans) if part])

    results = []
    for metric in query["metrics"]:
        coverage = _compute_coverage(
            collected, [one for one in cut if one["metric"] == metric], span
        )
        records = [record for record in within if record["metric"] == metric]
        joined = _join_by_entity(records, query.get("entities"), metric in dataset.observed)
        results += [{"metric": metric, **result, **coverage} for result in joined]
    return results
