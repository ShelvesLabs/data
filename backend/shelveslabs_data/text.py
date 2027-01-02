import hashlib
import json
from datetime import UTC, datetime, timedelta
from typing import Any

EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


def _normalize_numbers(value: Any) -> Any:
    # JSON has one type of number: a whole float is written without its fraction.
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, dict):
        return {key: _normalize_numbers(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_normalize_numbers(item) for item in value]
    return value


def to_json(value: Any) -> str:
    return json.dumps(
        _normalize_numbers(value), ensure_ascii=False, separators=(",", ":"), allow_nan=False
    )


def canonical_json(value: Any) -> str:
    return json.dumps(
        _normalize_numbers(value),
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
        allow_nan=False,
    )


def parse_json(text: str | None) -> Any:
    try:
        return None if text is None else json.loads(text)
    except ValueError:
        return None


def is_same(a: Any, b: Any) -> bool:
    return canonical_json(a) == canonical_json(b)


def iso_time(milliseconds: int) -> str:
    at = EPOCH + timedelta(milliseconds=milliseconds)
    return at.strftime("%Y-%m-%dT%H:%M:%S.") + f"{at.microsecond // 1000:03d}Z"


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()
