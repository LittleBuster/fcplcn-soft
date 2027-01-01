## @file test_app_version.py
"""Version numbers shared by the hub and cloud images and their updater."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

PYTHON_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PYTHON_ROOT))
from lib.app_version import app_version


## @brief Exercise invalid version inputs and the release count across a Git merge.
class AppVersionTests(unittest.TestCase):
    def test_invalid_inputs_cannot_produce_a_release(self):
        for version, count in (("1.0", 5), ("1.0.0-rc", 5), ("1.0.0", 0)):
            with self.subTest(version=version, count=count), self.assertRaises(ValueError):
                app_version('{"version":"' + version + '"}', count)

    def test_merge_advances_both_images_and_retry_keeps_the_same_number(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            ## @brief Run a local Git command with a test identity and signing disabled.
            def git(*args):
                subprocess.run(
                    [
                        "git",
                        "-c",
                        "user.name=CI",
                        "-c",
                        "user.email=ci@example.org",
                        "-c",
                        "commit.gpgsign=false",
                        *args,
                    ],
                    cwd=root,
                    check=True,
                    capture_output=True,
                )

            ## @brief Read the role's release number through the same CLI used by CI.
            def version(role):
                return subprocess.check_output(
                    [sys.executable, PYTHON_ROOT / "lib/app_version.py", role], cwd=root, text=True
                ).strip()

            git("init", "--initial-branch=main")
            for role, base in (("hub", "0.1.0"), ("cloud", "1.2.7")):
                (root / role).mkdir()
                (root / role / "package.json").write_text('{"version":"' + base + '"}')
            git("add", "hub", "cloud")
            git("commit", "-m", "Base")
            self.assertEqual((version("hub"), version("cloud")), ("0.1.1", "1.2.1"))
            git("checkout", "-b", "develop")
            git("commit", "--allow-empty", "-m", "Change")
            git("checkout", "main")
            git("merge", "--no-ff", "-m", "Merge", "develop")
            for _ in range(2):
                self.assertEqual((version("hub"), version("cloud")), ("0.1.3", "1.2.3"))
