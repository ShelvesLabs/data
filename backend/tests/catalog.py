"""The datasets the operation fixtures run with; the TypeScript tests declare the same ones."""

from collections.abc import Callable

from shelveslabs_data import Dataset, history_dataset


def _has(name: str) -> Callable[[object], bool]:
    return lambda value: isinstance(value, dict) and isinstance(value.get(name), str)


def _longer(current, incoming):
    return current if current and len(current["text"]) > len(incoming["text"]) else incoming


def _theme(value):
    return {"theme": "dark" if value.get("dark") else "light"}


CATALOG = [
    Dataset("settings", 2, "device", "essential", _has("theme"), migrations={1: _theme}),
    Dataset("notes", 1, "account", "essential", _has("text"), merge=_longer),
    Dataset("tokens", 1, "device", "secret", _has("text")),
    Dataset("cache", 1, "device", "cache", _has("text")),
    history_dataset("usage", observed=["battery"]),
]


def counting_random() -> Callable[[int], bytes]:
    """Bytes that count up from 1 on each call, so every snapshot id differs and repeats run alike."""
    calls = 0

    def random(size: int) -> bytes:
        nonlocal calls
        calls += 1
        return bytes([calls]) * size

    return random
