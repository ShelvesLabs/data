import errno
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from shelveslabs_data import PROTOCOL, DataMethods, __version__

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

    def test_keeps_the_earlier_export_when_the_rename_fails(self):
        file = {"folder": self.folder, "name": "notes.slvault"}
        self.methods.data_export(**file, capture=self.capture, container="text")
        before = (Path(self.folder) / "notes.slvault").read_bytes()
        full = OSError(errno.ENOSPC, "full")
        with mock.patch("os.replace", side_effect=full):
            answer = self.methods.data_export(**file, capture=self.capture, container="archive")
        self.assertEqual(answer, {"ok": False, "code": "no-space", "params": {}})
        self.assertEqual((Path(self.folder) / "notes.slvault").read_bytes(), before)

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
