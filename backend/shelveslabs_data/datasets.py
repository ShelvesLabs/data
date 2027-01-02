import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from .answers import Refused
from .files import Records

DATASET_ID = re.compile(r"[a-z][a-z0-9._-]{0,39}")
SEGMENT = re.compile(r"[A-Za-z0-9._-]{1,64}")


def _take_incoming(_: Any, incoming: Any) -> Any:
    return incoming


@dataclass(frozen=True)
class Dataset:
    """`merge` and `replace` take the stored value, or `None`, and the incoming one."""

    id: str
    version: int
    scope: str
    durability: str
    validate: Callable[[Any], bool]
    merge: Callable[[Any, Any], Any] = _take_incoming
    replace: Callable[[Any, Any], Any] = _take_incoming
    migrations: Mapping[int, Callable[[Any], Any]] = field(default_factory=dict)
    quota: int | None = None
    section: str = "documents"
    observed: frozenset[str] = frozenset()


def get_dataset_id(key: str) -> str:
    return key.split(":", 1)[0]


def parse_place(dataset: Dataset, key: str) -> dict[str, str]:
    parts = key.split(":")[1:3]
    names = ["account", "id"] if dataset.scope == "account" else ["id"]
    return dict(zip(names, parts, strict=False))


def build_key(dataset: Dataset, place: Mapping[str, Any]) -> str:
    account = place.get("account")
    stray = dataset.scope != "account" and account is not None
    if dataset.scope == "account":
        account = account or ""
    parts = [part for part in (account, place.get("id")) if part is not None]
    if stray or not all(isinstance(part, str) and SEGMENT.fullmatch(part) for part in parts):
        raise Refused("invalid-key", dataset=dataset.id)
    return ":".join([dataset.id, *parts])


def filter_keys(keys: list[str], dataset: Dataset, scope: Any = "all") -> list[str]:
    own = [key for key in keys if not key.startswith("_") and get_dataset_id(key) == dataset.id]
    if scope == "all" or dataset.scope != "account":
        return own
    return [key for key in own if parse_place(dataset, key).get("account") == scope["account"]]


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def is_record(raw: Any) -> bool:
    if not isinstance(raw, dict) or "value" not in raw:
        return False
    return (
        _is_int(raw.get("version"))
        and _is_int(raw.get("revision"))
        and _is_number(raw.get("updatedAt"))
    )


def _migrate_value(dataset: Dataset, record: dict[str, Any]) -> Any:
    value = record["value"]
    for start in range(record["version"], dataset.version):
        step = dataset.migrations.get(start)
        if step is None:
            raise Refused("missing-migration", dataset=dataset.id, **{"from": start})
        value = step(value)
    return value


def decode(dataset: Dataset, raw: Any) -> dict[str, Any]:
    if not is_record(raw):
        raise Refused("unreadable", dataset=dataset.id)
    value = _migrate_value(dataset, raw)
    if not dataset.validate(value):
        raise Refused("unreadable", dataset=dataset.id)
    return {
        "value": value,
        "revision": raw["revision"],
        "updatedAt": raw["updatedAt"],
        "version": raw["version"],
        "newer": raw["version"] > dataset.version,
    }


def read_document(records: Records, dataset: Dataset, place: Mapping[str, Any]) -> Any:
    found, raw = records.read(build_key(dataset, place))
    return decode(dataset, raw) if found else None


def list_documents(records: Records, dataset: Dataset, account: str) -> list[str]:
    prefix = build_key(dataset, {"account": account}) + ":"
    ids = [key[len(prefix) :] for key in records.sorted_keys() if key.startswith(prefix)]
    return [one for one in ids if ":" not in one]
