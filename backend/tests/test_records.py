import errno
import unittest
from unittest import mock

from shelveslabs_data.answers import Refused

from .shared import InFolder


class Records(InFolder):
    def test_keeps_each_key_in_a_file_of_its_own(self):
        self.records.write("notes:U1:a", {"text": "é"})
        self.records.write("notes:u1:a", {"text": "other"})
        self.assertEqual(self.records.read("notes:U1:a"), (True, {"text": "é"}))
        self.assertEqual(self.records.read("missing"), (False, None))
        self.assertEqual(self.records.sizes(), {"notes:U1:a": 13, "notes:u1:a": 16})
        self.records.remove("notes:U1:a")
        self.records.remove("notes:U1:a")
        self.assertEqual(list(self.records.sizes()), ["notes:u1:a"])

    def test_reports_a_damaged_file_as_corrupt(self):
        self.records.write("settings", {"theme": "dark"})
        (path,) = self.folder.glob("*.record")
        path.write_text(path.read_text(encoding="utf-8") + " ", encoding="utf-8")
        with self.assertRaises(Refused) as refused:
            self.records.read("settings")
        self.assertEqual(refused.exception.code, "corrupt")
        path.write_text("not a record", encoding="utf-8")
        self.assertEqual(self.records.sizes(), {})

    def test_refuses_a_key_outside_the_pattern(self):
        for key in ("", "a/b", "x" * 201, 3):
            with self.subTest(key=key), self.assertRaises(Refused) as refused:
                self.records.write(key, 1)
            self.assertEqual(refused.exception.code, "invalid-key")

    def test_leaves_the_earlier_file_when_the_rename_fails(self):
        self.records.write("settings", {"theme": "dark"})
        full = OSError(errno.ENOSPC, "full")
        with mock.patch("os.replace", side_effect=full), self.assertRaises(OSError):
            self.records.write("settings", {"theme": "light"})
        self.assertEqual(self.records.read("settings"), (True, {"theme": "dark"}))
        self.assertEqual([path.suffix for path in self.folder.iterdir()], [".record"])


if __name__ == "__main__":
    unittest.main()
