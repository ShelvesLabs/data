"""The fixtures the TypeScript tests read too: both sides give the same outcome on each."""

import unittest

from shelveslabs_data.answers import Refused
from shelveslabs_data.envelope import read_backup, write_backup
from shelveslabs_data.journal import recover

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


if __name__ == "__main__":
    unittest.main()
