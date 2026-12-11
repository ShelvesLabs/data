import os
import tempfile
import unittest

from shelveslabs_data import DataMethods, Dataset

from .catalog import CATALOG, counting_random
from .shared import FIXTURES, fixture_json

FILES = sorted(path.stem for path in (FIXTURES / "operations").glob("*.json"))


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
            after = {key: methods.data_read(folder=folder, key=key).get("value") for key in keys}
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
