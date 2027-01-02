import re
from datetime import date, timedelta
from typing import Any

from ..answers import Refused

SHAPE = re.compile(r"\d{4}(-\d{2}(-\d{2})?)?")
Range = dict[str, str]


def _parse_day(text: str) -> date | None:
    try:
        day = date.fromisoformat(text)
    except ValueError:
        return None
    # Years before 100 do not round-trip through the renderer's dates.
    return day if day.year >= 100 else None


def is_period(period: Any) -> bool:
    return (
        isinstance(period, str)
        and bool(SHAPE.fullmatch(period))
        and _parse_day(f"{period}-01-01"[:10]) is not None
    )


def get_level(period: str) -> str:
    return {10: "day", 7: "month"}.get(len(period), "year")


def period_range(period: str) -> Range:
    start = f"{period}-01-01"[:10]
    year, month = int(start[:4]), int(start[5:7])
    level = get_level(period)
    if level == "day":
        end = (date.fromisoformat(start) + timedelta(days=1)).isoformat()
    elif level == "month":
        end = date(year + month // 12, month % 12 + 1, 1).isoformat()
    else:
        end = f"{year + 1}-01-01"
    return {"from": start, "to": end}


def is_inside(inner: Range, outer: Range) -> bool:
    return inner["from"] >= outer["from"] and inner["to"] <= outer["to"]


def overlaps(a: Range, b: Range) -> bool:
    return a["from"] < b["to"] and b["from"] < a["to"]


def check_range(raw: Any) -> Range:
    ends = [raw.get("from"), raw.get("to")] if isinstance(raw, dict) else [None, None]
    if not all(isinstance(end, str) and len(end) == 10 and is_period(end) for end in ends):
        raise Refused("bad-period", **{"from": str(ends[0]), "to": str(ends[1])})
    if ends[0] >= ends[1]:
        raise Refused("bad-range", **raw)
    return {"from": ends[0], "to": ends[1]}


def list_months(span: Range) -> list[str]:
    months, month = [], span["from"][:7]
    while month < span["to"]:
        months.append(month)
        month = period_range(month)["to"][:7]
    return months


def list_years(span: Range) -> list[str]:
    years, year = [], int(span["from"][:4])
    while f"{year}-01-01" < span["to"]:
        years.append(str(year))
        year += 1
    return years


def join_ranges(ranges: list[Range]) -> list[Range]:
    out: list[Range] = []
    for span in sorted(ranges, key=lambda item: item["from"]):
        if out and span["from"] <= out[-1]["to"]:
            out[-1] = {"from": out[-1]["from"], "to": max(out[-1]["to"], span["to"])}
        else:
            out.append(span)
    return out


def clip_range(span: Range, to: Range) -> Range | None:
    part = {"from": max(span["from"], to["from"]), "to": min(span["to"], to["to"])}
    return part if part["from"] < part["to"] else None


def cut_range(span: Range, cut: Range) -> list[Range]:
    if not overlaps(span, cut):
        return [span]
    parts = [{"from": span["from"], "to": cut["from"]}, {"from": cut["to"], "to": span["to"]}]
    return [part for part in parts if part["from"] < part["to"]]
