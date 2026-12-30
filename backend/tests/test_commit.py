import unittest
from contextlib import suppress
from unittest import mock

from shelveslabs_data import files
from shelveslabs_data.answers import Refused
from shelveslabs_data.files import Records
from shelveslabs_data.journal import commit, recover

from .shared import InFolder, contents

BEFORE = {"settings": {"theme": "dark"}, "notes:a": {"text": "a"}}
CHANGES = [
    {"key": "settings", "value": {"theme": "light"}},
    {"key": "notes:b", "value": {"text": "b"}},
    {"key": "notes:a"},
]
AFTER = {"settings": {"theme": "light"}, "notes:b": {"text": "b"}}


def cut_after(count: int):
    """Lets `count` writes and removes through, then fails every one."""
    budget = {"left": count}
    write, remove = Records.write, Records.remove

    def guarded(original):
        def run(self, *args, **named):
            if budget["left"] <= 0:
                raise OSError("cut")
            budget["left"] -= 1
            return original(self, *args, **named)

        return run

    return mock.patch.multiple(Records, write=guarded(write), remove=guarded(remove))


class Commit(InFolder):
    def seed(self):
        for key in list(self.records.sizes()):
            self.records.remove(key)
        for key, value in BEFORE.items():
            self.records.write(key, value)

    def test_applies_every_change_and_leaves_nothing_behind(self):
        self.seed()
        commit(self.records, CHANGES)
        self.assertEqual(contents(self.records), AFTER)
        self.assertEqual(recover(self.records), "none")

    def test_ends_whole_or_not_at_all_when_cut_at_any_step(self):
        for count in range(9):
            with self.subTest(cut=count):
                self.seed()
                with cut_after(count), suppress(OSError):
                    commit(self.records, CHANGES)
                recover(self.records)
                # The journal goes at the seventh: the commit answered, whatever is left behind.
                self.assertEqual(contents(self.records), AFTER if count > 6 else BEFORE)

    def test_undoes_the_applied_part_of_a_cut_commit_whose_staged_value_changed(self):
        for count in (4, 5):
            with self.subTest(cut=count):
                self.seed()
                with cut_after(count), self.assertRaises(OSError):
                    commit(self.records, CHANGES)
                self.records.write("_staged:1", {"text": "changed"})
                self.assertEqual(recover(self.records), "rolled-back")
                self.assertEqual(contents(self.records), BEFORE)

    def test_writes_over_a_corrupt_value_and_removes_it_when_undone(self):
        self.seed()
        (path,) = [p for p in self.folder.glob("*.record") if "notes:a" in p.read_text("utf-8")]
        path.write_text(path.read_text(encoding="utf-8") + " ", encoding="utf-8")
        with cut_after(4), self.assertRaises(OSError):
            commit(self.records, CHANGES)
        self.records.write("_staged:1", {"text": "changed"})
        self.assertEqual(recover(self.records), "rolled-back")
        self.assertEqual(contents(self.records), {"settings": {"theme": "dark"}})

    def test_rolls_back_a_journal_that_does_not_read(self):
        self.seed()
        self.records.write("_journal", {"step": "apply", "entries": "nothing"})
        self.records.write("_staged:0", 1)
        self.assertEqual(recover(self.records), "rolled-back")
        self.assertEqual(contents(self.records), BEFORE)

    def test_refuses_whole_a_commit_whose_journal_would_not_read_back(self):
        self.seed()
        # Every staged value fits; the journal, with what each key held, does not.
        with mock.patch.object(files, "RECORD", 200), self.assertRaises(Refused) as refused:
            commit(self.records, CHANGES)
        self.assertEqual(refused.exception.code, "too-large")
        self.assertEqual(refused.exception.params["key"], "_journal")
        self.assertEqual(contents(self.records), BEFORE)

    def test_refuses_a_change_without_a_key(self):
        with self.assertRaises(Refused) as refused:
            commit(self.records, [{"value": 1}])
        self.assertEqual(refused.exception.code, "invalid-value")


if __name__ == "__main__":
    unittest.main()
