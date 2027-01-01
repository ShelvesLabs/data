import math
from typing import Any

from ..text import to_json
from .periods import Range, get_level, is_period, period_range

Record = dict[str, Any]
EMPTY: dict[str, list[Any]] = {"records": [], "coverage": [], "tombstones": []}


def get_series_key(record: Record) -> str:
    origin = record["origin"]
    entity = record.get("entity") or ""
    return to_json(
        [origin.get("device"), origin.get("epoch"), record["metric"], entity, record["kind"]]
    )


def get_record_key(record: Record) -> str:
    return get_series_key(record) + record["period"]


def _is_number(value: Any) -> bool:
    plain = isinstance(value, (int, float)) and not isinstance(value, bool)
    return plain and math.isfinite(value)


def _is_count(value: Any) -> bool:
    return _is_number(value) and float(value).is_integer() and value >= 0


def _is_text_list(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(member, str) for member in value)


FITS_KIND = {
    "count": _is_count,
    "sum": _is_number,
    "max": _is_number,
    "min": _is_number,
    "last": _is_number,
    "set": _is_text_list,
}


def _is_valid(record: Record) -> bool:
    if not is_period(record.get("period")):
        return False
    fits = FITS_KIND.get(record.get("kind"))
    return fits is not None and fits(record.get("value"))


def pick_later(a: Record, b: Record) -> Record:
    return b if b["at"] > a["at"] or (b["at"] == a["at"] and b["revision"] > a["revision"]) else a


JOIN_BY_KIND = {
    "count": lambda a, b: a + b,
    "sum": lambda a, b: a + b,
    "max": max,
    "min": min,
    "set": lambda a, b: sorted(set(a) | set(b)),
}


def join_values(a: Record, b: Record) -> Any:
    return (
        pick_later(a, b)["value"]
        if a["kind"] == "last"
        else JOIN_BY_KIND[a["kind"]](a["value"], b["value"])
    )


def _is_record(raw: Any) -> bool:
    if not isinstance(raw, dict) or not isinstance(raw.get("origin"), dict):
        return False
    texts = isinstance(raw.get("metric"), str) and isinstance(raw.get("period"), str)
    whole = isinstance(raw.get("revision"), int) and not isinstance(raw.get("revision"), bool)
    return texts and whole and _is_number(raw.get("at")) and _is_valid(raw)


def is_segment(raw: Any) -> bool:
    if not isinstance(raw, dict) or not isinstance(raw.get("records"), list):
        return False
    lists = isinstance(raw.get("coverage"), list) and isinstance(raw.get("tombstones"), list)
    return lists and all(map(_is_record, raw["records"]))


def sort_records(records: list[Record]) -> list[Record]:
    return sorted(records, key=get_record_key)


def get_folded_unit(consolidated: str, period: str) -> str:
    return period if get_level(consolidated) == "month" else period[:7]


def has_folded(consolidated: Record, record: Record) -> bool:
    within = record["period"].startswith(consolidated["period"] + "-")
    if not within or get_series_key(consolidated) != get_series_key(record):
        return False
    folded = consolidated.get("folded")
    return folded is None or get_folded_unit(consolidated["period"], record["period"]) in folded


def list_counted_ranges(record: Record) -> list[Range]:
    folded = record.get("folded")
    named = bool(folded) and isinstance(folded, list) and all(is_period(unit) for unit in folded)
    return [period_range(unit) for unit in (folded if named else [record["period"]])]


def drop_folded(records: list[Record]) -> list[Record]:
    consolidated = [record for record in records if get_level(record["period"]) != "day"]
    return [
        record for record in records if not any(has_folded(other, record) for other in consolidated)
    ]


def join_records(records: list[Record]) -> Record:
    total = records[0]
    for record in records[1:]:
        total = {
            **record,
            "value": join_values(total, record),
            "at": max(total["at"], record["at"]),
            "revision": max(total["revision"], record["revision"]),
        }
    return total
