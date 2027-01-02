import os
import re
import secrets
import time
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

from . import __version__, journal
from .answers import Answer, Refused, answer, returns_answer
from .archive import FILE
from .capture import capture
from .datasets import Dataset
from .envelope import read_backup, write_backup
from .files import Records, read_limited, write_new
from .history.compact import consolidate, retain
from .history.query import query_range
from .history.remove import merge_history, remove_history
from .history.writer import write_parts
from .session import Session
from .snapshots import read_snapshot, read_snapshot_index, remove_snapshot, take_snapshot
from .startup import recover_data
from .transfer import import_capture, preview_capture, reset_data, restore_snapshot

PROTOCOL = 1
NAME = re.compile(r"[A-Za-z0-9._ -]{1,120}\.slvault")


def _is_inside(path: Path, roots: list[Path]) -> bool:
    return any(path == root or root in path.parents for root in roots)


def _export_capture(path: Path, capture: dict[str, Any], container: str) -> int:
    data = write_backup(capture, container)
    products = [capture["manifest"]["product"]]
    write_new(path, data)
    try:
        read_backup(read_limited(path, FILE), products)
    except (Refused, OSError):
        path.unlink(missing_ok=True)
        raise
    return path.stat().st_size


def _read_account(value: Any) -> str:
    return "unassigned" if value is None else str(value)


def _read_now(context: dict[str, Any]) -> int:
    now = context.get("now")
    return int(now) if isinstance(now, (int, float)) else int(time.time() * 1000)


class DataMethods:
    """Nothing is written outside `folders`; `datasets` declare the same rules as the renderer's."""

    def __init__(
        self,
        folders: Iterable[str],
        datasets: Iterable[Dataset] = (),
        random: Callable[[int], bytes] = secrets.token_bytes,
    ) -> None:
        self._roots = [Path(os.path.realpath(folder)) for folder in folders]
        self._datasets = {dataset.id: dataset for dataset in datasets}
        self._random = random

    def _open_records(self, folder: Any) -> Records:
        path = Path(os.path.realpath(folder)) if isinstance(folder, str) and folder else None
        if path is None or not _is_inside(path, self._roots):
            raise Refused("no-access", folder=str(folder))
        path.mkdir(parents=True, exist_ok=True)
        return Records(path)

    def _get_path(self, folder: Any, name: Any) -> Path:
        if not isinstance(name, str) or not NAME.fullmatch(name) or name.startswith("."):
            raise Refused("bad-path", path=str(name))
        return self._open_records(folder).folder / name

    def _find_dataset(self, name: Any) -> Dataset:
        if name not in self._datasets:
            raise Refused("unknown-dataset", dataset=str(name))
        return self._datasets[name]

    def _recover_records(self, folder: Any) -> Records:
        records = self._open_records(folder)
        return journal.settle(records)[0] if records.has(journal.JOURNAL) else records

    def _find_declared(self, entry: Any) -> Dataset:
        declared = entry if isinstance(entry, dict) else {"id": entry}
        name, version = declared.get("id"), declared.get("version")
        known = self._datasets.get(name) if isinstance(name, str) else None
        if known is None or known.version != version:
            given = {} if version is None else {"version": version}
            raise Refused("unknown-dataset", dataset=str(name), **given)
        return known

    def _open_session(self, folder: Any, context: dict[str, Any]) -> Session:
        warn_at = context.get("warnAt")
        return Session(
            records=self._recover_records(folder),
            datasets=[self._find_declared(entry) for entry in context.get("datasets") or []],
            product=str(context.get("product", "")),
            active=_read_account(context.get("active")),
            now=_read_now(context),
            watermark=int(context.get("watermark") or 0),
            random=self._random,
            minimum_gap=context.get("minimumGap") or 0,
            warn_at=float("inf") if warn_at is None else warn_at,
        )

    @returns_answer
    def data_protocol(self, **_: Any) -> Answer:
        return answer(protocol=PROTOCOL, version=__version__)

    @returns_answer
    def data_open(self, folder: Any = None, **_: Any) -> Answer:
        records = self._open_records(folder)
        records.clear_temporary()
        return answer(outcome=journal.settle(records)[1])

    @returns_answer
    def data_read(self, folder: Any = None, key: Any = None, **_: Any) -> Answer:
        found, value = journal.open_for_reading(self._open_records(folder)).read(key)
        return answer(value=value) if found else answer()

    @returns_answer
    def data_write(
        self, folder: Any = None, key: Any = None, value: Any = None, **_: Any
    ) -> Answer:
        self._recover_records(folder).write(key, value)
        return answer()

    @returns_answer
    def data_remove(self, folder: Any = None, key: Any = None, **_: Any) -> Answer:
        self._recover_records(folder).remove(key)
        return answer()

    @returns_answer
    def data_list(self, folder: Any = None, **_: Any) -> Answer:
        return answer(keys=journal.open_for_reading(self._open_records(folder)).sorted_keys())

    @returns_answer
    def data_measure(self, folder: Any = None, **_: Any) -> Answer:
        return answer(sizes=journal.open_for_reading(self._open_records(folder)).sizes())

    @returns_answer
    def data_commit(self, folder: Any = None, changes: Any = None, **_: Any) -> Answer:
        journal.commit(self._recover_records(folder), changes)
        return answer()

    @returns_answer
    def data_export(
        self,
        folder: Any = None,
        name: Any = None,
        capture: Any = None,
        container: Any = None,
        **_: Any,
    ) -> Answer:
        path = self._get_path(folder, name)
        if not isinstance(capture, dict) or container not in ("archive", "text"):
            raise Refused("invalid-value", reason="capture")
        return answer(size=_export_capture(path, capture, container))

    @returns_answer
    def data_backup_read(
        self,
        folder: Any = None,
        name: Any = None,
        products: Any = None,
        scope: Any = None,
        maxBytes: Any = FILE,
        **_: Any,
    ) -> Answer:
        path = self._get_path(folder, name)
        limit = min(maxBytes, FILE) if isinstance(maxBytes, int) and maxBytes > 0 else FILE
        data = read_limited(path, limit)
        return answer(capture=read_backup(data, list(products or []), scope, limit))

    @returns_answer
    def data_capture(self, folder: Any = None, options: Any = None, **context: Any) -> Answer:
        return answer(capture=capture(self._open_session(folder, context), options or {}))

    @returns_answer
    def data_snapshot(
        self,
        folder: Any = None,
        kind: Any = None,
        counts: Any = None,
        partial: Any = False,
        **context: Any,
    ) -> Answer:
        taken = take_snapshot(self._open_session(folder, context), str(kind), counts, bool(partial))
        return answer(snapshot=taken)

    @returns_answer
    def data_snapshots(self, folder: Any = None, **context: Any) -> Answer:
        return answer(snapshots=read_snapshot_index(self._open_session(folder, context)))

    @returns_answer
    def data_snapshot_remove(self, folder: Any = None, id: Any = None, **context: Any) -> Answer:
        remove_snapshot(self._open_session(folder, context), id)
        return answer()

    @returns_answer
    def data_snapshot_read(self, folder: Any = None, id: Any = None, **context: Any) -> Answer:
        return answer(capture=read_snapshot(self._open_session(folder, context), str(id)))

    @returns_answer
    def data_import_plan(
        self, folder: Any = None, capture: Any = None, options: Any = None, **context: Any
    ) -> Answer:
        preview = preview_capture(self._open_session(folder, context), capture, options or {})
        return answer(preview=preview)

    @returns_answer
    def data_import(
        self, folder: Any = None, capture: Any = None, options: Any = None, **context: Any
    ) -> Answer:
        return answer(
            report=import_capture(self._open_session(folder, context), capture, options or {})
        )

    @returns_answer
    def data_restore(
        self, folder: Any = None, id: Any = None, options: Any = None, **context: Any
    ) -> Answer:
        return answer(
            report=restore_snapshot(self._open_session(folder, context), id, options or {})
        )

    @returns_answer
    def data_reset(self, folder: Any = None, options: Any = None, **context: Any) -> Answer:
        return answer(removed=reset_data(self._open_session(folder, context), options or {}))

    @returns_answer
    def data_recover(self, folder: Any = None, only: Any = None, **context: Any) -> Answer:
        return answer(report=recover_data(self._open_session(folder, context), only))

    @returns_answer
    def data_history_write(
        self,
        folder: Any = None,
        dataset: Any = None,
        account: Any = None,
        parts: Any = None,
        **context: Any,
    ) -> Answer:
        known = self._find_dataset(dataset)
        write_parts(self._open_session(folder, context), known, _read_account(account), parts or [])
        return answer()

    @returns_answer
    def data_history_query(
        self, folder: Any = None, dataset: Any = None, query: Any = None, **context: Any
    ) -> Answer:
        known = self._find_dataset(dataset)
        return answer(results=query_range(self._open_session(folder, context), known, query or {}))

    @returns_answer
    def data_history_consolidate(
        self,
        folder: Any = None,
        dataset: Any = None,
        month: Any = None,
        account: Any = None,
        **context: Any,
    ) -> Answer:
        known = self._find_dataset(dataset)
        return answer(
            changed=consolidate(self._open_session(folder, context), known, str(month), account)
        )

    @returns_answer
    def data_history_retain(
        self,
        folder: Any = None,
        dataset: Any = None,
        month: Any = None,
        daily: Any = None,
        monthly: Any = None,
        account: Any = None,
        **context: Any,
    ) -> Answer:
        known = self._find_dataset(dataset)
        session = self._open_session(folder, context)
        return answer(changed=retain(session, known, int(daily), int(monthly), str(month), account))

    @returns_answer
    def data_history_remove(
        self,
        folder: Any = None,
        dataset: Any = None,
        range: Any = None,
        at: Any = None,
        account: Any = None,
        **context: Any,
    ) -> Answer:
        known = self._find_dataset(dataset)
        session = self._open_session(folder, context)
        moment = at if isinstance(at, (int, float)) else session.now
        return answer(changed=remove_history(session, known, range, moment, account))

    @returns_answer
    def data_history_merge(
        self,
        folder: Any = None,
        dataset: Any = None,
        segments: Any = None,
        revive: Any = False,
        **context: Any,
    ) -> Answer:
        known = self._find_dataset(dataset)
        merge_history(self._open_session(folder, context), known, segments or [], bool(revive))
        return answer()
