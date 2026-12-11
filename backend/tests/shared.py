import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from shelveslabs_data.files import Records

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures"


def fixture_json(*parts: str) -> Any:
    return json.loads((FIXTURES.joinpath(*parts)).read_text(encoding="utf-8"))


def fixture_bytes(*parts: str) -> bytes:
    return FIXTURES.joinpath(*parts).read_bytes()


def contents(records: Records) -> dict[str, Any]:
    return {key: records.read(key)[1] for key in sorted(records.sizes())}


class InFolder(unittest.TestCase):
    """A test with an empty folder of its own."""

    def setUp(self) -> None:
        self._folder = tempfile.TemporaryDirectory()
        self.folder = Path(self._folder.name)
        self.records = Records(self.folder)

    def tearDown(self) -> None:
        self._folder.cleanup()
