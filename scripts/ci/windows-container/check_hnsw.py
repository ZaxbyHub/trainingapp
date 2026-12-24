"""Exercise the staging boundary with the actual published Windows wheel."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import hnsw


class Staging(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.target = Path(tmp.name) / "stage"
        hnsw.stage("3.11", cls.target)
        cls.wheel = next(cls.target.glob("*.whl"))

    def test_manifest(self):
        self.assertEqual(
            (self.target / "hnsw.txt").read_text(),
            f"chroma-hnswlib==0.7.3 --hash=sha256:{hnsw.PUBLISHED}\n",
        )

    def test_wrong_abi(self):
        with self.assertRaises(ValueError):
            hnsw.inspect_wheel(self.wheel, "312")

    def test_relabelled_cp311_rejected_before_manifest(self):
        target = self.target.parent / "relabelled"

        def relabel(directory):
            renamed = directory / self.wheel.name.replace("cp311", "cp312")
            renamed.write_bytes(self.wheel.read_bytes())

        with patch.object(hnsw, "build", relabel), self.assertRaises(ValueError):
            hnsw.stage("3.12", target)
        self.assertFalse((target / "hnsw.txt").exists())

    def test_missing_or_extra_build_outputs(self):
        for count in (0, 2):
            target = self.target.parent / str(count)
            with patch.object(hnsw, "build") as build:
                build.side_effect = lambda directory: [
                    (directory / str(i)).touch() for i in range(count)
                ]
                with self.assertRaises(ValueError):
                    hnsw.stage("3.12", target)
            self.assertFalse((target / "hnsw.txt").exists())

    def test_dirty_target(self):
        with self.assertRaises(FileExistsError):
            hnsw.stage("3.11", self.target)

    def test_bad_digest(self):
        with self.assertRaises(ValueError):
            hnsw.verify(self.wheel, hnsw.SOURCE)

    def test_wrong_platform(self):
        with (
            patch.object(hnsw.sys, "platform", "linux"),
            self.assertRaises(RuntimeError),
        ):
            hnsw.check_toolchain()


if __name__ == "__main__":
    unittest.main()
