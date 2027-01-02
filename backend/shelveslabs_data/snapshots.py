import base64
import json
import zlib
from typing import Any

from .answers import Refused
from .archive import UNPACKED
from .capture import capture
from .envelope import digest_capture, verify_backup
from .session import Session
from .text import canonical_json

PREFIX = "_snapshot:"
INDEX = PREFIX + "index"
AUTOMATIC_KEPT = 5


def read_snapshot_index(session: Session) -> list[dict[str, Any]]:
    found, raw = session.records.read(INDEX)
    listed = raw if found and isinstance(raw, list) else []
    return [info for info in listed if isinstance(info, dict) and isinstance(info.get("id"), str)]


def _is_capture(raw: Any) -> bool:
    return (
        isinstance(raw, dict)
        and isinstance(raw.get("manifest"), dict)
        and isinstance(raw.get("entries"), dict)
    )


def _pack_capture(captured: dict[str, Any]) -> dict[str, str]:
    deflated = zlib.compress(canonical_json(captured).encode("utf-8"))
    return {"deflated": base64.b64encode(deflated).decode("ascii")}


def _unpack_capture(raw: Any) -> Any:
    if not (isinstance(raw, dict) and isinstance(raw.get("deflated"), str)):
        return raw
    stream = zlib.decompressobj()
    try:
        deflated = base64.b64decode(raw["deflated"], validate=True)
        data = stream.decompress(deflated, UNPACKED + 1)
        whole = stream.eof and len(data) <= UNPACKED
        return json.loads(data.decode("utf-8")) if whole else None
    except (ValueError, zlib.error):
        return None


def read_snapshot(session: Session, snapshot: str) -> dict[str, Any]:
    found, stored = session.records.read(f"{PREFIX}{snapshot}")
    if not found:
        raise Refused("unknown-snapshot", id=snapshot)
    raw = _unpack_capture(stored)
    if not _is_capture(raw):
        raise Refused("corrupt", id=snapshot)
    try:
        return verify_backup(raw, [session.product])
    except Refused as refusal:
        raise Refused("corrupt", id=snapshot, code=refusal.code) from refusal


def rotate_snapshots(
    index: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    kept, dropped, automatic = [], [], 0
    for info in index:
        if info.get("kind") == "manual":
            kept.append(info)
            continue
        automatic += 1
        (kept if automatic <= AUTOMATIC_KEPT else dropped).append(info)
    return kept, dropped


def _save_snapshot(
    session: Session, kind: str, captured: dict[str, Any], index: list[dict[str, Any]], counts: Any
) -> dict[str, Any]:
    snapshot = session.random(8).hex()
    session.records.write(f"{PREFIX}{snapshot}", _pack_capture(captured))
    read_snapshot(session, snapshot)
    info = {
        "id": snapshot,
        "kind": kind,
        "createdAt": session.now,
        "watermark": captured["manifest"]["watermark"],
        "size": len(canonical_json(captured).encode("utf-8")),
        "counts": counts,
        "digest": digest_capture(captured),
    }
    kept, dropped = rotate_snapshots([info, *index])
    session.commit(
        [{"key": INDEX, "value": kept}, *({"key": f"{PREFIX}{old['id']}"} for old in dropped)]
    )
    total = sum(item["size"] for item in kept)
    taken = {"taken": info}
    return {**taken, "warning": {"size": total}} if total > session.warn_at else taken


def take_snapshot(
    session: Session, kind: str, counts: Any = None, partial: bool = False
) -> dict[str, Any]:
    index = read_snapshot_index(session)
    last = next((info for info in index if info.get("kind") == "automatic"), None)
    if kind == "automatic" and last and session.now - last["createdAt"] < session.minimum_gap:
        return {"skipped": "too-soon"}
    captured = capture(session, {"all": True, "partial": partial})
    if kind == "automatic" and index and index[0].get("digest") == digest_capture(captured):
        return {"skipped": "unchanged"}
    return _save_snapshot(session, kind, captured, index, counts or {})


def remove_snapshot(session: Session, snapshot: Any) -> None:
    index = read_snapshot_index(session)
    if not any(info["id"] == snapshot for info in index):
        raise Refused("unknown-snapshot", id=str(snapshot))
    kept = [info for info in index if info["id"] != snapshot]
    session.commit([{"key": INDEX, "value": kept}, {"key": f"{PREFIX}{snapshot}"}])


def take_safety_snapshot(session: Session, kind: str, skip: Any = False) -> None:
    if skip:
        return
    try:
        # Partial: what does not read is named in the manifest instead of blocking the step.
        take_snapshot(session, kind, {}, True)
    except Refused as refusal:
        raise Refused("safety-failed", code=refusal.code) from refusal
