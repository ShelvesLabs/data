import base64
import json
import os
import tempfile
import unittest
import zlib

from shelveslabs_data import DataMethods, Dataset
from shelveslabs_data.history.segments import merge_segments

from .catalog import CATALOG, counting_random
from .shared import FIXTURES, fixture_json

FILES = sorted(path.stem for path in (FIXTURES / "operations").glob("*.json"))


def held(key, value):
    """The deflated bytes depend on the platform's zlib, so a stored snapshot compares by its
    capture; one that does not unpack, as it is."""
    deflated = value.get("deflated") if isinstance(value, dict) else None
    if not key.startswith("_snapshot:") or not isinstance(deflated, str):
        return value
    try:
        return json.loads(zlib.decompress(base64.b64decode(deflated, validate=True)))
    except (ValueError, zlib.error):
        return value


class Operations(unittest.TestCase):
    """Each operation fixture, run as the TypeScript side ran it, gives the same answers and files."""

    def run_case(self, case):
        with tempfile.TemporaryDirectory() as root:
            folder = os.path.join(root, "app")
            methods = DataMethods([root], CATALOG, counting_random())
            for key, value in case["before"].items():
                methods.data_write(folder=folder, key=key, value=value)
            for step in case["calls"]:
                with self.subTest(method=step["method"]):
                    got = getattr(methods, step["method"])(folder=folder, **step["args"])
                    self.assertEqual(got, step["answer"])
            keys = methods.data_list(folder=folder)["keys"]
            after = {
                key: held(key, methods.data_read(folder=folder, key=key).get("value"))
                for key in keys
            }
            self.assertEqual(after, case["after"])

    def test_runs_every_operation_as_the_renderer_does(self):
        for name in FILES:
            for case in fixture_json("operations", f"{name}.json"):
                with self.subTest(fixture=name, case=case["name"]):
                    self.run_case(case)


class Rules(unittest.TestCase):
    def test_answers_a_rule_that_throws_instead_of_raising(self):
        def broken(_):
            raise RuntimeError("no")

        with tempfile.TemporaryDirectory() as root:
            methods = DataMethods([root], [Dataset("notes", 1, "device", "essential", broken)])
            methods.data_write(
                folder=root,
                key="notes",
                value={"version": 1, "revision": 1, "updatedAt": 0, "value": 1},
            )
            answer = methods.data_recover(
                folder=root, datasets=[{"id": "notes", "version": 1}], now=0
            )
            self.assertEqual(answer, {"ok": False, "code": "unavailable", "params": {}})


class Snapshots(unittest.TestCase):
    def test_keeps_a_snapshot_deflated_and_smaller_than_its_capture(self):
        with tempfile.TemporaryDirectory() as root:
            methods = DataMethods([root], CATALOG, counting_random())
            context = {
                "folder": root,
                "product": "app",
                "now": 1,
                "datasets": [{"id": "notes", "version": 1}],
            }
            for n in range(50):
                value = {"version": 1, "revision": 1, "updatedAt": 0, "value": {"text": "a" * 200}}
                methods.data_write(folder=root, key=f"notes:u1:{n}", value=value)
            info = methods.data_snapshot(kind="manual", **context)["snapshot"]["taken"]
            key = f"_snapshot:{info['id']}"
            stored = methods.data_read(folder=root, key=key)["value"]
            self.assertEqual(list(stored), ["deflated"])
            self.assertLess(methods.data_measure(folder=root)["sizes"][key], info["size"] / 10)
            read = methods.data_snapshot_read(id=info["id"], **context)
            self.assertEqual(held(key, stored), read["capture"])


class Accounts(unittest.TestCase):
    def test_keeps_history_written_with_no_account_as_unassigned(self):
        record = {
            "origin": {"device": "tablet", "epoch": 1},
            "period": "2026-03-02",
            "metric": "played",
            "kind": "count",
            "value": 4,
            "revision": 1,
            "at": 1000,
        }
        context = {"datasets": [{"id": "usage", "version": 1}], "now": 1000000000000}
        query = {"range": {"from": "2026-03-02", "to": "2026-03-03"}, "metrics": ["played"]}
        with tempfile.TemporaryDirectory() as root:
            methods = DataMethods([root], CATALOG, counting_random())
            parts = [{"id": "2026-03", "records": [record], "coverage": []}]
            methods.data_history_write(folder=root, dataset="usage", parts=parts, **context)
            got = methods.data_history_query(folder=root, dataset="usage", query=query, **context)
            self.assertEqual(got["results"][0]["value"], 4)


class Tombstones(unittest.TestCase):
    def test_keeps_one_per_series_and_range_with_the_latest_removal(self):
        stone = {
            "origin": {"device": "tablet", "epoch": 1},
            "metric": "played",
            "kind": "count",
            "range": {"from": "2026-03-01", "to": "2026-04-01"},
        }
        earlier = {"records": [], "coverage": [], "tombstones": [{**stone, "at": 1}]}
        later = {
            "records": [],
            "coverage": [],
            "tombstones": [{**stone, "at": 2}, {**stone, "at": 2}],
        }
        merged = merge_segments(earlier, later)
        self.assertEqual(merged["tombstones"], [{**stone, "at": 2}])
