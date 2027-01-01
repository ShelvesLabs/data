from collections.abc import Callable
from typing import Any

from ..datasets import Dataset, list_documents
from ..session import Session, transact
from .records import (
    EMPTY,
    Record,
    get_folded_unit,
    get_level,
    get_series_key,
    has_folded,
    join_records,
    sort_records,
)
from .segments import Segment, list_accounts, merge_coverage, read_segments

Plan = tuple[str, str, Callable[[Any], Any]]
Pick = Callable[[str, list[tuple[str, Segment]]], list[Plan]]


def _group_by_series(records: list[Record]) -> dict[str, list[Record]]:
    groups: dict[str, list[Record]] = {}
    for record in records:
        groups.setdefault(get_series_key(record), []).append(record)
    return groups


def _fold_into(period: str, consolidated: list[Record], finer: list[Record]) -> list[Record]:
    fresh = [
        record for record in finer if not any(has_folded(other, record) for other in consolidated)
    ]
    groups = _group_by_series(fresh)
    folded = [record for record in consolidated if get_series_key(record) not in groups]
    bases = {get_series_key(record): record for record in reversed(consolidated)}
    for key, records in groups.items():
        base = bases.get(key)
        joined = join_records([base, *records] if base else records)
        units = {get_folded_unit(period, record["period"]) for record in records}
        units.update(base.get("folded", []) if base else [])
        revision = joined["revision"] + 1
        folded.append({**joined, "period": period, "folded": sorted(units), "revision": revision})
    return folded


def _is_day(record: Record) -> bool:
    return get_level(record["period"]) == "day"


def _has_days(segment: Segment) -> bool:
    return any(map(_is_day, segment["records"]))


def fold_month(segment: Segment, month: str) -> Segment:
    if not _has_days(segment):
        return segment
    days = [record for record in segment["records"] if _is_day(record)]
    months = [record for record in segment["records"] if not _is_day(record)]
    return {**segment, "records": sort_records(_fold_into(month, months, days))}


def subtract_months(month: str, count: int) -> str:
    index = int(month[:4]) * 12 + int(month[5:7]) - 1 - count
    return f"{index // 12}-{index % 12 + 1:02d}"


def _plan_accounts(
    session: Session, dataset: Dataset, account: str | None, pick: Pick
) -> list[Plan]:
    plans = []
    for one in [account] if account else list_accounts(session, dataset):
        ids = list_documents(session.records, dataset, one)
        plans.extend(pick(one, read_segments(session, dataset, one, ids)))
    return plans


def _apply_plans(session: Session, dataset: Dataset, plans: list[Plan]) -> int:
    transact(
        session, [(dataset, {"account": account, "id": one}, step) for account, one, step in plans]
    )
    return len(plans)


def _plan_months(before: str) -> Pick:
    def pick(account: str, segments: list[tuple[str, Segment]]) -> list[Plan]:
        return [
            (account, one, lambda current, one=one: fold_month(current or EMPTY, one))
            for one, segment in segments
            if len(one) == 7 and one < before and _has_days(segment)
        ]

    return pick


def consolidate(session: Session, dataset: Dataset, month: str, account: str | None = None) -> int:
    return _apply_plans(
        session, dataset, _plan_accounts(session, dataset, account, _plan_months(month))
    )


def fold_year(year: str, months: list[tuple[str, Segment]], current: Segment | None) -> Segment:
    monthly = [record for one, segment in months for record in fold_month(segment, one)["records"]]
    base = current or EMPTY
    return {
        "records": sort_records(_fold_into(year, base["records"], monthly)),
        "coverage": merge_coverage(
            base["coverage"], [span for _, month in months for span in month["coverage"]]
        ),
        "tombstones": base["tombstones"]
        + [stone for _, month in months for stone in month["tombstones"]],
    }


def _plan_years(before: str) -> Pick:
    def pick(account: str, segments: list[tuple[str, Segment]]) -> list[Plan]:
        years: dict[str, list[tuple[str, Segment]]] = {}
        for one, segment in segments:
            if len(one) == 7 and f"{one[:4]}-12" < before:
                years.setdefault(one[:4], []).append((one, segment))
        plans: list[Plan] = []
        for year, months in years.items():
            plans.append(
                (
                    account,
                    year,
                    lambda current, year=year, months=months: fold_year(year, months, current),
                )
            )
            plans += [(account, one, lambda _: None) for one, _ in months]
        return plans

    return pick


def _plan_retention(daily: int, monthly: int, now: str) -> Pick:
    to_years = _plan_years(subtract_months(now, monthly))
    to_months = _plan_months(subtract_months(now, daily))

    def pick(account: str, segments: list[tuple[str, Segment]]) -> list[Plan]:
        years = to_years(account, segments)
        taken = {one for _, one, _ in years}
        return years + [plan for plan in to_months(account, segments) if plan[1] not in taken]

    return pick


def retain(
    session: Session,
    dataset: Dataset,
    daily: int,
    monthly: int,
    month: str,
    account: str | None = None,
) -> int:
    return _apply_plans(
        session,
        dataset,
        _plan_accounts(session, dataset, account, _plan_retention(daily, monthly, month)),
    )
