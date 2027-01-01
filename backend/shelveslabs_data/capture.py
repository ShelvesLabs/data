from typing import Any

from .answers import Refused
from .datasets import Dataset, filter_keys, is_record, parse_place
from .session import Session
from .text import canonical_json, iso_time, sha256


def captured_datasets(datasets: list[Dataset], secrets: Any) -> list[Dataset]:
    named = set(secrets or [])
    return [
        dataset
        for dataset in datasets
        if dataset.durability == "essential"
        or (dataset.durability == "secret" and dataset.id in named)
    ]


def _read_rows(session: Session, dataset: Dataset, keys: list[str]) -> list[dict[str, Any]] | None:
    rows = []
    for key in keys:
        found, raw = session.read(key)
        if not found or not is_record(raw):
            return None
        rows.append({**raw, **parse_place(dataset, key)})
    return rows


def _build_entry(dataset: Dataset, rows: list[dict[str, Any]], text: str) -> dict[str, Any]:
    entry = {
        "id": dataset.id,
        "version": dataset.version,
        "path": f"{dataset.section}/{dataset.id}.json",
        "size": len(text.encode("utf-8")),
        "sha256": sha256(text),
        "records": len(rows),
    }
    ids = sorted(row["id"] for row in rows if "id" in row)
    if dataset.section == "history" and ids:
        entry["period"] = {"from": ids[0], "to": ids[-1]}
    return entry


def capture(session: Session, options: dict[str, Any]) -> dict[str, Any]:
    keys = session.records.sorted_keys()
    account = options.get("account")
    if account is None:
        account = session.active
    scope = "all" if options.get("all") else {"account": account}
    datasets, entries, missing = [], {}, []
    for dataset in captured_datasets(session.datasets, options.get("secrets")):
        rows = _read_rows(session, dataset, filter_keys(keys, dataset, scope))
        if rows is None:
            missing.append(dataset.id)
            continue
        text = canonical_json(rows)
        entry = _build_entry(dataset, rows, text)
        datasets.append(entry)
        entries[entry["path"]] = text
    if missing and not options.get("partial"):
        raise Refused("incomplete", datasets=",".join(missing))
    manifest = {
        "format": "shelveslabs-backup",
        "formatVersion": 1,
        "product": session.product,
        "createdAt": iso_time(session.now),
        "scope": scope,
        "complete": missing or True,
        "watermark": session.watermark,
        "datasets": datasets,
    }
    return {"manifest": manifest, "entries": entries}
