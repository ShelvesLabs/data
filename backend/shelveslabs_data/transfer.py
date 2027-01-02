from typing import Any

from .answers import Refused
from .datasets import Dataset, build_key, decode, filter_keys, is_record
from .session import Session, verify_changes
from .snapshots import read_snapshot, take_safety_snapshot
from .text import is_same, parse_json

Step = dict[str, Any]


def _read_current(session: Session, dataset: Dataset, scope: Any) -> dict[str, Any]:
    current = {}
    for key in filter_keys(session.records.sorted_keys(), dataset, scope):
        found, raw = session.read(key)
        try:
            current[key] = decode(dataset, raw) if found else None
        except Refused:
            # An unreadable document counts as absent: the file's value may take its place.
            current[key] = None
    return current


def _plan_row(
    session: Session, dataset: Dataset, mode: str, documents: dict[str, Any], row: Any
) -> tuple[str | None, Step]:
    try:
        key = build_key(dataset, row)
        incoming = decode(dataset, row)
    except Refused:
        return None, {"action": "unreadable"}
    current = documents.get(key)
    reconcile = dataset.merge if mode == "merge" else dataset.replace
    value = reconcile(current["value"] if current else None, incoming["value"])
    if not dataset.validate(value):
        return key, {"action": "unreadable"}
    action, revision, conflict = "add", incoming["revision"], False
    if current:
        conflict = not is_same(current["value"], incoming["value"])
        if is_same(value, current["value"]):
            return key, {"action": "keep", "conflict": conflict}
        action, revision = "replace", max(current["revision"], incoming["revision"]) + 1
    record = {
        "version": dataset.version,
        "revision": revision,
        "updatedAt": session.now,
        "value": value,
    }
    change = {"key": key, "value": record}
    return key, {"action": action, "conflict": conflict, "change": change}


def _plan_dataset(
    session: Session, dataset: Dataset, rows: list[Any], mode: str, scope: Any
) -> list[Step]:
    current = _read_current(session, dataset, scope)
    planned = [_plan_row(session, dataset, mode, current, row) for row in rows]
    steps = [step for _, step in planned]
    if mode == "replace":
        incoming = {key for key, _ in planned}
        missing = [key for key in current if key not in incoming]
        steps += [{"action": "remove", "change": {"key": key}} for key in missing]
    return steps


def _plan_transfer(
    session: Session, capture: dict[str, Any], options: dict[str, Any], mode: str
) -> dict[str, Any]:
    only = options.get("datasets")
    datasets = {dataset.id: dataset for dataset in session.datasets}
    manifest = capture["manifest"]
    steps, unknown = {}, []
    for entry in manifest["datasets"]:
        name = entry["id"]
        if only is not None and name not in only:
            continue
        if name not in datasets:
            unknown.append(entry)
            continue
        text = capture["entries"].get(entry["path"])
        rows = parse_json(text if isinstance(text, str) else None)
        if not isinstance(rows, list):
            raise Refused("bad-entry", path=entry["path"])
        rows = [row for row in rows if is_record(row)]
        steps[name] = _plan_dataset(session, datasets[name], rows, mode, manifest["scope"])
    return {"steps": steps, "unknown": unknown}


def _count_steps(steps: list[Step], action: str) -> int:
    return sum(step["action"] == action for step in steps)


def _count_preview(steps: list[Step]) -> dict[str, int]:
    return {
        "adds": _count_steps(steps, "add"),
        "replaces": _count_steps(steps, "replace"),
        "keeps": _count_steps(steps, "keep"),
        "removes": _count_steps(steps, "remove"),
        "unreadable": _count_steps(steps, "unreadable"),
        "conflicts": sum(bool(step.get("conflict")) for step in steps),
    }


def _build_report(plan: dict[str, Any]) -> dict[str, Any]:
    steps = plan["steps"]
    refused = {name: _count_steps(own, "unreadable") for name, own in steps.items()}
    refused.update({entry["id"]: entry["records"] for entry in plan["unknown"]})
    return {
        "restored": {name: sum("change" in step for step in own) for name, own in steps.items()},
        "skipped": {name: _count_steps(own, "keep") for name, own in steps.items()},
        "refused": refused,
    }


def _apply_capture(
    session: Session, capture: dict[str, Any], options: dict[str, Any], mode: str, kind: str
) -> dict[str, Any]:
    plan = _plan_transfer(session, capture, options, mode)
    take_safety_snapshot(session, kind, options.get("withoutRestorePoint"))
    changes = [step["change"] for own in plan["steps"].values() for step in own if "change" in step]
    session.commit(changes)
    verify_changes(session, changes)
    return _build_report(plan)


def preview_capture(
    session: Session, capture: dict[str, Any], options: dict[str, Any]
) -> dict[str, Any]:
    plan = _plan_transfer(session, capture, options, options.get("mode", "merge"))
    manifest = capture["manifest"]
    return {
        "createdAt": manifest["createdAt"],
        "product": manifest["product"],
        "datasets": {name: _count_preview(own) for name, own in plan["steps"].items()},
        "unknown": [entry["id"] for entry in plan["unknown"]],
    }


def import_capture(
    session: Session, capture: dict[str, Any], options: dict[str, Any]
) -> dict[str, Any]:
    return _apply_capture(session, capture, options, options.get("mode", "merge"), "pre-import")


def restore_snapshot(session: Session, snapshot: Any, options: dict[str, Any]) -> dict[str, Any]:
    captured = read_snapshot(session, snapshot)
    configuration = [dataset.id for dataset in session.datasets if dataset.section != "history"]
    wanted = {**options, "datasets": options.get("datasets", configuration)}
    return _apply_capture(session, captured, wanted, options.get("mode", "replace"), "pre-restore")


def reset_data(session: Session, options: dict[str, Any]) -> int:
    only = options.get("datasets")
    keys = session.records.sorted_keys()
    datasets = [dataset for dataset in session.datasets if only is None or dataset.id in only]
    removed = [{"key": key} for dataset in datasets for key in filter_keys(keys, dataset)]
    take_safety_snapshot(session, "pre-reset", options.get("withoutRestorePoint"))
    session.commit(removed)
    verify_changes(session, removed)
    return len(removed)
