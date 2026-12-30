import builtins
import errno
import json
import os
import shutil
import subprocess
import sys
import unittest
from contextlib import suppress
from itertools import count, product
from pathlib import Path
from unittest import mock

from shelveslabs_data import DataMethods, history_dataset, journal
from shelveslabs_data import files as records_files
from shelveslabs_data.files import Records
from shelveslabs_data.journal import commit

from .shared import InFolder, contents

LONG = "x" * 300
OLD = {"goes": LONG, "grows": "a", "shrinks": LONG}
NEW = {"comes": "b", "grows": LONG, "shrinks": "a"}
# Two keys change twice: the last change of each wins.
CHANGES = [
    {"key": "grows", "value": "first"},
    {"key": "goes", "value": "first"},
    *({"key": key, "value": value} for key, value in NEW.items()),
    {"key": "goes"},
]
FULL = OSError(errno.ENOSPC, "full")


class Stopped(BaseException):
    """The process gone: nothing after it runs."""


class Disk:
    """Every write, sync, rename and removal of the package, counted; `fails` says which stop."""

    def __init__(self, fails, error=FULL):
        self.calls = 0
        self._fails = fails
        self._error = error

    def _step(self, original):
        def run(*args, **named):
            self.calls += 1
            if self._fails(self.calls):
                raise self._error
            return original(*args, **named)

        return run

    def _open(self, path, mode):
        return self._writing(path, mode) if mode == "xb" else builtins.open(path, mode)

    def __enter__(self):
        self._writing = self._step(builtins.open)
        self._patches = [
            mock.patch.object(records_files, "open", self._open, create=True),
            mock.patch.object(os, "fsync", self._step(os.fsync)),
            mock.patch.object(os, "replace", self._step(os.replace)),
            mock.patch.object(Path, "unlink", self._step(Path.unlink)),
        ]
        for patch in self._patches:
            patch.start()
        return self

    def __exit__(self, *_):
        for patch in self._patches:
            patch.stop()


FAILING = {
    "one call": lambda at: lambda call: call == at,
    "two in a row": lambda at: lambda call: at <= call <= at + 1,
    "every one from there on": lambda at: lambda call: call >= at,
}


class Failures(InFolder):
    def setUp(self):
        super().setUp()
        self.methods = DataMethods([str(self.folder)], [history_dataset("plays")])
        self.context = {"folder": str(self.folder), "product": "app", "now": 1}

    def call(self, method, **args):
        return getattr(self.methods, method)(**self.context, **args)

    def seed(self):
        for path in self.folder.iterdir():
            path.unlink()
        for key, value in OLD.items():
            self.records.write(key, value)

    def read(self):
        keys = [key for key in self.call("data_list")["keys"] if not key.startswith("_")]
        sizes = self.call("data_measure")["sizes"]
        self.assertTrue(set(keys) <= set(sizes))
        return {key: self.call("data_read", key=key)["value"] for key in keys}

    def sweep(self, run):
        """Runs with each kind of failure at each call, until a run ends before its failure."""
        for name, failing in FAILING.items():
            at = calls = 1
            while calls >= at:
                with self.subTest(failing=name, at=at):
                    calls = run(failing(at))
                at += 1
            self.assertGreater(at, 10)

    def test_reads_whole_whichever_call_fails(self):
        def run(fails):
            self.seed()
            with Disk(fails) as disk:
                answer = self.call("data_commit", changes=CHANGES)
                expected = NEW if answer["ok"] else OLD
                calls = disk.calls
                self.assertEqual(self.read(), expected)
                self.assertTrue(self.call("data_open")["ok"])
                self.assertEqual(self.read(), expected)
            self.assertTrue(self.call("data_open")["ok"])
            self.assertEqual(contents(self.records), expected)
            return calls

        self.sweep(run)

    def test_reads_whole_after_a_stop_at_any_call_with_and_without_room(self):
        for undoing, room in product((None, 38), (True, False)):
            reached = next(at for at in count(1) if not self.stopped(at, undoing, room))
            self.assertGreater(reached, 30)

    def stopped(self, at, undoing, room):
        """Whether the commit got as far as the stop."""
        self.seed()

        def fails(call):
            if call == at:
                raise Stopped
            return call == undoing

        with Disk(fails) as disk, suppress(Stopped):
            self.call("data_commit", changes=CHANGES)
        with Disk(lambda _: not room):
            self.assertTrue(self.call("data_open")["ok"])
            self.assertIn(self.read(), (OLD, NEW), at)
        self.assertTrue(self.call("data_open")["ok"])
        self.assertIn(contents(self.records), (OLD, NEW), at)
        return disk.calls >= at

    def test_refuses_every_write_while_a_commit_cannot_be_undone(self):
        self.seed()
        with Disk(lambda call: call > 36):
            self.assertEqual(self.call("data_commit", changes=CHANGES)["code"], "no-space")
            self.assertEqual(self.call("data_write", key="grows", value="c")["code"], "no-space")
            self.assertEqual(self.call("data_remove", key="grows")["code"], "no-space")
            self.assertEqual(self.call("data_commit", changes=CHANGES)["code"], "no-space")
            self.assertEqual(self.read(), OLD)
            self.assertEqual(self.call("data_list")["keys"], sorted(OLD))
            self.assertIn("_journal", self.call("data_measure")["sizes"])
        self.assertTrue(self.call("data_write", key="grows", value="c")["ok"])
        self.assertEqual(contents(self.records), {**OLD, "grows": "c"})

    def test_opening_clears_what_cut_writes_left_and_nothing_newer(self):
        self.seed()
        cut, under_way = (self.folder / f".{'0' * 40}.record.{n}.tmp" for n in ("a1", "b2"))
        for path in (cut, under_way):
            path.write_bytes(b"half")
        os.utime(cut, (1, 1))
        self.assertTrue(self.call("data_open")["ok"])
        self.assertFalse(cut.exists())
        self.assertTrue(under_way.exists())

    def test_a_commit_refused_before_leaves_another_process_alone(self):
        with subprocess.Popen(
            [sys.executable, "-I", "-B", "-c", OTHER, str(Path(__file__).parents[1])],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        ) as other:
            at = next(at for at in count(1) if not self.beside(other, at))
            other.stdin.close()
        self.assertGreater(at, 40)

    def beside(self, other, at):
        """Opens the folder while another process's commit waits before a call; whether it got
        that far."""
        self.seed()
        # The staged value of a commit refused before its journal cannot go.
        with Disk(lambda call: call > 4):
            self.assertFalse(self.call("data_commit", changes=CHANGES)["ok"])
        print(json.dumps([str(self.folder), at, CHANGES]), file=other.stdin, flush=True)
        waiting = other.stdout.readline() == "waiting\n"
        if waiting:
            self.assertTrue(self.call("data_open")["ok"])
            self.assertIn(self.read(), (OLD, NEW), at)
            print(file=other.stdin, flush=True)
            self.assertEqual(other.stdout.readline(), "True\n", at)
        self.assertEqual(self.read(), NEW, at)
        return waiting

    def play(self, value):
        record = {
            "origin": {"device": "here", "epoch": 1},
            "metric": "launches",
            "entity": "g1",
            "period": "2026-03-10",
            "kind": "count",
            "value": value,
            "revision": 1,
            "at": 1,
        }
        parts = [{"id": "2026-03", "records": [record], "coverage": []}]
        return self.call("data_history_write", dataset="plays", parts=parts)["ok"]

    def test_a_write_tried_again_leaves_what_one_that_never_failed_leaves(self):
        self.seed()
        self.assertTrue(self.play(2) and self.play(3))
        whole = contents(self.records)

        def run(fails):
            self.seed()
            self.play(2)
            with Disk(fails) as disk:
                done = self.play(3)
                calls = disk.calls
                done = done or self.play(3)
            self.assertTrue(done or self.play(3))
            self.call("data_open")
            self.assertEqual(contents(self.records), whole)
            return calls

        self.sweep(run)

    def test_undoes_with_no_more_room_than_the_folder_had(self):
        self.seed()
        size = sum(path.stat().st_size for path in self.folder.iterdir())
        for free in range(0, 6000, 50):
            with self.subTest(free=free):
                self.seed()
                with limited(self.folder, size + free):
                    answer = self.call("data_commit", changes=CHANGES)
                    self.assertEqual(self.call("data_open")["outcome"], "none")
                self.assertEqual(contents(self.records), NEW if answer["ok"] else OLD)


# A process that commits what each line gives, and waits before the call of that number.
OTHER = """
import json, os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from shelveslabs_data import DataMethods
calls, stop = 0, 0
def waiting(original):
    def run(*args, **named):
        global calls
        calls += 1
        if calls == stop:
            print("waiting", flush=True)
            sys.stdin.readline()
        return original(*args, **named)
    return run
os.fsync, os.replace, Path.unlink = map(waiting, (os.fsync, os.replace, Path.unlink))
while line := sys.stdin.readline():
    folder, stop, changes = json.loads(line)
    calls = 0
    print(DataMethods([folder]).data_commit(folder=folder, changes=changes)["ok"], flush=True)
"""


def limited(folder, room):
    """A folder whose files take at most `room` bytes together."""
    write = records_files.write_atomic

    def guarded(path, data):
        used = sum(file.stat().st_size for file in folder.iterdir())
        if used + len(data) > room:
            raise FULL
        write(path, data)

    return mock.patch.object(records_files, "write_atomic", guarded)


class Closed(InFolder):
    def tearDown(self):
        self.folder.chmod(0o700)
        super().tearDown()

    @unittest.skipIf(os.name == "nt" or os.geteuid() == 0, "every folder opens")
    def test_a_folder_that_cannot_be_read_never_looks_empty(self):
        self.records.write("a", 1)
        methods = DataMethods([str(self.folder)])
        args = {"folder": str(self.folder), "key": "a"}
        for mode in (0o000, 0o600):
            self.folder.chmod(mode)
            for method in ("data_open", "data_read", "data_measure", "data_list"):
                with self.subTest(method=method, mode=oct(mode)):
                    self.assertEqual(getattr(methods, method)(**args).get("code"), "no-access")


class Lasting(InFolder):
    def test_a_commit_that_answered_lasts_through_a_power_cut(self):
        """Renames and removals since the folder's last sync may each be lost."""
        self.records.write("a", "old")
        self.records.write("b", "old")
        lost = Path(f"{self.folder}-synced")
        self.addCleanup(shutil.rmtree, lost, True)

        def synced(folder):
            shutil.rmtree(lost, ignore_errors=True)
            shutil.copytree(folder, lost)

        with mock.patch.object(records_files, "sync_folder", synced):
            commit(self.records, [{"key": "a", "value": "new"}, {"key": "b"}])
        after = {key: value for key, value in contents(Records(lost)).items() if key[0] != "_"}
        self.assertEqual(after, {"a": "new"})
        self.assertFalse(Records(lost).has("_journal"))

    def test_opening_syncs_what_a_stop_left_before_it_changes_a_key(self):
        done = []
        stopping = mock.patch.object(records_files, "sync_folder", side_effect=[None, Stopped])
        with stopping, self.assertRaises(Stopped):
            commit(self.records, [{"key": "a", "value": "new"}])
        with (
            mock.patch.object(journal, "sync_folder", lambda _: done.append("sync")),
            mock.patch.object(records_files, "write_atomic", lambda *_: done.append("write")),
        ):
            journal.recover(self.records)
        self.assertEqual(done[:2], ["sync", "write"])


if __name__ == "__main__":
    unittest.main()
