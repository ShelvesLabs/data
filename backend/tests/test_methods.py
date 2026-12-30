import errno
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from shelveslabs_data import PROTOCOL, DataMethods, __version__
from shelveslabs_data.archive import FILE

from .shared import fixture_json


class Methods(unittest.TestCase):
    def setUp(self) -> None:
        self._root = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._root.name)
        self.folder = os.path.join(self.root, "notes")
        self.methods = DataMethods([self.root])
        self.capture = fixture_json("envelope", "capture.json")

    def tearDown(self) -> None:
        self._root.cleanup()

    def export(self, name, capture=None, container="text"):
        return self.methods.data_export(
            folder=self.folder, name=name, capture=capture or self.capture, container=container
        )

    def read(self, name, **more):
        return self.methods.data_backup_read(
            folder=self.folder, name=name, products=["app"], **more
        )

    def test_answers_its_protocol_and_version(self):
        answer = self.methods.data_protocol()
        self.assertEqual(answer, {"ok": True, "protocol": PROTOCOL, "version": __version__})

    def test_states_the_npm_package_version(self):
        package = Path(__file__).resolve().parents[2] / "package.json"
        self.assertEqual(__version__, json.loads(package.read_text(encoding="utf-8"))["version"])

    def test_keeps_records_in_a_folder_it_was_given(self):
        m, folder = self.methods, self.folder
        self.assertEqual(m.data_open(folder=folder), {"ok": True, "outcome": "none"})
        self.assertEqual(m.data_write(folder=folder, key="a", value=[1], extra=True), {"ok": True})
        self.assertEqual(m.data_read(folder=folder, key="a"), {"ok": True, "value": [1]})
        self.assertEqual(m.data_read(folder=folder, key="b"), {"ok": True})
        changes = [{"key": "b", "value": 2}, {"key": "a"}]
        self.assertEqual(m.data_commit(folder=folder, changes=changes), {"ok": True})
        self.assertEqual(m.data_list(folder=folder), {"ok": True, "keys": ["b"]})
        self.assertEqual(m.data_measure(folder=folder), {"ok": True, "sizes": {"b": 1}})
        self.assertEqual(m.data_remove(folder=folder, key="b"), {"ok": True})

    def test_writes_nothing_outside_its_folders(self):
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        link = os.path.join(self.root, "link")
        os.symlink(outside.name, link)
        for folder in ("/", os.path.join(self.root, ".."), link, "", None):
            with self.subTest(folder=folder):
                answer = self.methods.data_write(folder=folder, key="a", value=1)
                self.assertEqual(answer["code"], "no-access")
        answer = self.methods.data_write(folder=self.folder, key="../a", value=1)
        self.assertEqual(answer["code"], "invalid-key")

    def test_exports_in_both_containers_and_reads_the_file_back(self):
        for container in ("archive", "text"):
            with self.subTest(container=container):
                name = f"notes-{container}.slvault"
                file = {"folder": self.folder, "name": name}
                written = self.methods.data_export(
                    **file, capture=self.capture, container=container
                )
                self.assertTrue(written["ok"])
                self.assertEqual(written["size"], (Path(self.folder) / name).stat().st_size)
                read = self.methods.data_backup_read(**file, products=["app"])
                self.assertEqual(read, {"ok": True, "capture": self.capture})

    def test_never_writes_over_a_name_that_exists(self):
        folder = Path(self.folder)
        self.export("notes.slvault")
        before = (folder / "notes.slvault").read_bytes()
        (folder / "folder.slvault").mkdir()
        (folder / "link.slvault").symlink_to(folder / "nowhere")
        for name in ("notes.slvault", "folder.slvault", "link.slvault"):
            with self.subTest(name=name):
                params = {"path": name, "reason": "exists"}
                refused = {"ok": False, "code": "bad-path", "params": params}
                self.assertEqual(self.export(name, container="archive"), refused)
        self.assertEqual((folder / "notes.slvault").read_bytes(), before)
        self.assertFalse((folder / "nowhere").exists())

    def test_leaves_nothing_under_the_name_when_an_export_fails(self):
        full = OSError(errno.ENOSPC, "full")
        with mock.patch("os.replace", side_effect=full):
            answer = self.export("notes.slvault")
        self.assertEqual(answer, {"ok": False, "code": "no-space", "params": {}})
        entries = {path: text + " " for path, text in self.capture["entries"].items()}
        answer = self.export("notes.slvault", {**self.capture, "entries": entries})
        self.assertEqual(answer["code"], "checksum")
        self.assertEqual(list(Path(self.folder).iterdir()), [])
        self.assertTrue(self.export("notes.slvault")["ok"])

    def test_reads_a_regular_file_only_and_follows_no_link(self):
        folder = Path(self.folder)
        self.export("notes.slvault")
        (folder / "link.slvault").symlink_to(folder / "notes.slvault")
        (folder / "folder.slvault").mkdir()
        reasons = {"link.slvault": "link", "folder.slvault": "not-a-file"}
        for name, reason in reasons.items():
            with self.subTest(name=name):
                params = {"path": name, "reason": reason}
                refused = {"ok": False, "code": "bad-path", "params": params}
                self.assertEqual(self.read(name), refused)
        self.assertTrue(self.read("notes.slvault")["ok"])

    @unittest.skipUnless(hasattr(os, "mkfifo"), "the system has no named pipes")
    def test_refuses_a_named_pipe_at_once(self):
        self.export("notes.slvault")
        os.mkfifo(os.path.join(self.folder, "pipe.slvault"))
        params = {"path": "pipe.slvault", "reason": "not-a-file"}
        refused = {"ok": False, "code": "bad-path", "params": params}
        self.assertEqual(self.read("pipe.slvault"), refused)

    def test_reads_up_to_its_own_limit_whatever_the_caller_asks(self):
        self.export("notes.slvault")
        with open(os.path.join(self.folder, "long.slvault"), "wb") as file:
            file.truncate(2 * FILE)
        answer = self.read("long.slvault", maxBytes=4 * FILE)
        self.assertEqual(answer, {"ok": False, "code": "too-large", "params": {"size": FILE + 1}})
        self.assertTrue(self.read("notes.slvault", maxBytes=4 * FILE)["ok"])

    def test_refuses_bad_names_captures_and_files(self):
        m, folder = self.methods, self.folder
        for name in ("../x.slvault", ".hidden.slvault", "x.zip", 3):
            with self.subTest(name=name):
                answer = m.data_export(folder=folder, name=name, capture=self.capture)
                self.assertEqual(answer["code"], "bad-path")
        answer = m.data_export(folder=folder, name="x.slvault", capture=[], container="text")
        self.assertEqual(answer["code"], "invalid-value")
        file = {"folder": folder, "name": "x.slvault"}
        m.data_export(**file, capture=self.capture, container="text")
        self.assertEqual(m.data_backup_read(**file, products=["other"])["code"], "wrong-product")
        small = m.data_backup_read(**file, products=["app"], maxBytes=10)
        self.assertEqual(small["code"], "too-large")
        missing = m.data_backup_read(folder=folder, name="gone.slvault", products=["app"])
        self.assertEqual(missing["code"], "unavailable")


if __name__ == "__main__":
    unittest.main()
