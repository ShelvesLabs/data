"""The fixtures the TypeScript tests read too: both sides give the same outcome on each."""

import os
import unittest

from shelveslabs_data.answers import Refused
from shelveslabs_data.envelope import read_backup, write_backup
from shelveslabs_data.journal import recover
from shelveslabs_data.session import Session
from shelveslabs_data.snapshots import _rotated, read_snapshot
from shelveslabs_data.text import canonical

from .shared import InFolder, contents, fixture_bytes, fixture_json


class Envelope(unittest.TestCase):
    def test_writes_the_same_bytes_in_both_containers(self):
        capture = fixture_json("envelope", "capture.json")
        for container in ("archive", "text"):
            with self.subTest(container=container):
                expected = fixture_bytes("envelope", f"{container}.slvault")
                self.assertEqual(write_backup(capture, container), expected)
                self.assertEqual(read_backup(expected, ["app"]), capture)

    def test_refuses_each_hostile_file_with_its_code(self):
        for case in fixture_json("hostile", "cases.json"):
            with self.subTest(file=case["file"]):
                accept = case.get("accept", {})
                data = fixture_bytes("hostile", case["file"])
                with self.assertRaises(Refused) as refused:
                    read_backup(
                        data, ["app"], accept.get("scope"), accept.get("maxBytes", 16 << 20)
                    )
                self.assertEqual(refused.exception.code, case["code"])


class Journal(InFolder):
    def test_recovers_a_commit_cut_at_each_step(self):
        for cut in fixture_json("journal", "cuts.json")["cuts"]:
            with self.subTest(cut=cut["cut"]):
                for key in list(self.records.sizes()):
                    self.records.remove(key)
                for key, value in cut["stored"].items():
                    self.records.write(key, value)
                self.assertEqual(recover(self.records), cut["recovery"])
                self.assertEqual(contents(self.records), cut["after"])


def _outcome(read):
    try:
        return {"value": read()[1]}
    except Refused as refused:
        return {"code": refused.code}


class Records(InFolder):
    def test_writes_each_record_as_the_same_file(self):
        for case in fixture_json("records", "cases.json"):
            with self.subTest(key=case["key"]):
                self.records.write(case["key"], case["value"])
                written = (self.folder / case["name"]).read_bytes()
                self.assertEqual(written, case["file"].encode("utf-8"))
                self.assertEqual(self.records.read(case["key"]), (True, case["value"]))

    def test_reads_each_file_as_the_other_side_does(self):
        reads = fixture_json("records", "reads.json")
        for case in reads["files"]:
            with self.subTest(key=case["key"]):
                (self.folder / case["name"]).write_bytes(case["file"].encode("utf-8"))
                read = _outcome(lambda key=case["key"]: self.records.read(key))
                self.assertEqual(read, case["read"])
        self.assertEqual(self.records.sizes(), reads["sizes"])


class Snapshots(InFolder):
    def _read(self, stored):
        self.records.write("_snapshot:s1", stored)
        session = Session(self.records, [], "app", "", 0, 0, os.urandom)
        try:
            return {"capture": canonical(read_snapshot(session, "s1"))}
        except Refused as refused:
            return {"code": refused.code, "params": refused.params}

    def test_reads_each_stored_snapshot_as_the_other_sides_do(self):
        capture = canonical(fixture_json("envelope", "capture.json"))
        for case in fixture_json("snapshots", "stored.json"):
            with self.subTest(name=case["name"]):
                expected = {"capture": capture} if "capture" in case["read"] else case["read"]
                self.assertEqual(self._read(case["stored"]), expected)

    def test_rotates_the_same_snapshots_out(self):
        for case in fixture_json("snapshots", "rotation.json"):
            kept, dropped = _rotated(case["index"])
            ids = ([info["id"] for info in kept], [info["id"] for info in dropped])
            self.assertEqual(ids, (case["kept"], case["dropped"]))


if __name__ == "__main__":
    unittest.main()
