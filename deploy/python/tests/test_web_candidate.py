## @file test_web_candidate.py
"""Offline checks for main and registry discovery in the update service."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.common import DeploymentError, Runner
from lib.sources import prepare_source
from lib.web_candidate import _verify_history, find_candidate


OLD = "a" * 40
NEW = "b" * 40
REPO = "git@github.com:TestOrg/fcplcn-soft.git"
RECORD = {"repo": REPO, "commit": OLD}
IMAGE = "ghcr.io/testorg/fcplcn-hub:sha-" + NEW
INDEX = {
    "schemaVersion": 2,
    "manifests": [
        {"platform": {"os": "linux", "architecture": arch}, "digest": "sha256:" + digit * 64}
        for arch, digit in (("amd64", "a"), ("arm64", "b"), ("unknown", "c"))
    ],
}


## @brief Model binary stdout and stderr from a Git or Docker subprocess.
def result(data="", code=0, diagnostic=""):
    return subprocess.CompletedProcess([], code, data.encode(), diagnostic.encode())


## @brief Format a commit as a remote main branch listing.
def main_ref(commit):
    return result(commit + "\trefs/heads/main\n")


## @brief Exercise Git history and manifest requirements for an update offer.
class WebCandidateTests(unittest.TestCase):
    ## @brief Isolate the revision cache from other discovery scenarios.
    def setUp(self):
        _verify_history.cache_clear()
        self.addCleanup(_verify_history.cache_clear)

    @patch("lib.web_candidate.subprocess.run")
    def test_validate_local_metadata_before_any_network_calls(self, run):
        for record in ({}, {"repo": REPO, "commit": None}, {"repo": REPO, "commit": "abc"}):
            with self.assertRaisesRegex(DeploymentError, "install.sh"):
                find_candidate(record, "linux/amd64")
        for repo in (
            "https://user:token@github.com/org/test",
            "https://github.com.evil.test/x",
            "-flag",
        ):
            with self.assertRaises(DeploymentError):
                find_candidate(dict(RECORD, repo=repo), "linux/amd64")
        with self.assertRaises(DeploymentError):
            find_candidate(RECORD, "linux/arm/v7")
        with self.assertRaises(DeploymentError):
            find_candidate(RECORD, "linux/amd64", "../cloud")
        run.assert_not_called()

    @patch("lib.web_candidate.subprocess.run")
    def test_same_version_checks_only_main(self, run):
        run.return_value = main_ref(OLD)
        self.assertIsNone(find_candidate(RECORD, "linux/arm64"))
        self.assertEqual(run.call_count, 1)
        self.assertEqual(
            run.call_args.args[0], ["git", "ls-remote", "--refs", "--", REPO, "refs/heads/main"]
        )
        kwargs = run.call_args.kwargs
        self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
        self.assertEqual(kwargs["env"]["GIT_TERMINAL_PROMPT"], "0")
        self.assertIn("BatchMode=yes", kwargs["env"]["GIT_SSH_COMMAND"])
        self.assertGreater(kwargs["timeout"], 0)

    @patch("lib.web_candidate.subprocess.run")
    def test_requires_exact_main_ref(self, run):
        for head in (
            "",
            "b\trefs/heads/main\n",
            NEW + "\trefs/heads/test\n",
            NEW + "\trefs/heads/main\n" + OLD + "\trefs/heads/main\n",
        ):
            run.return_value = result(head)
            with self.assertRaisesRegex(DeploymentError, "main"):
                find_candidate(RECORD, "linux/amd64")

    @patch("lib.web_candidate.subprocess.run")
    def test_errors_are_non_interactive_and_redacted(self, run):
        for failure in (
            OSError("secret"),
            subprocess.TimeoutExpired(["secret"], 12),
            result("", 1, "secret"),
            result("secret"),
        ):
            for prefix in ([], [main_ref(NEW)]):
                run.side_effect = [*prefix, failure]
                with self.assertRaises(DeploymentError) as error:
                    find_candidate(RECORD, "linux/amd64")
                self.assertNotIn("secret", str(error.exception))

    @patch("lib.web_candidate.subprocess.run")
    def test_partial_or_pending_multiarch_build_is_not_offered(self, run):
        for failure in (
            result("", 1, "manifest unknown"),
            result("[]"),
            result('{"schemaVersion":2}'),
            result(json.dumps(dict(INDEX, manifests=INDEX["manifests"][:1]))),
            result(json.dumps(INDEX).replace("sha256:", "bad:")),
        ):
            run.side_effect = [main_ref(NEW), failure]
            with self.assertRaises(DeploymentError):
                find_candidate(RECORD, "linux/amd64")
            self.assertEqual(
                run.call_args.args[0][-5:], ["buildx", "imagetools", "inspect", "--raw", IMAGE]
            )

    @patch("lib.web_candidate.subprocess.run")
    def test_fallback_docker_manifest_and_cached_ancestry(self, run):
        run.side_effect = [
            main_ref(NEW),
            result("", 1, "unknown command buildx"),
            result(json.dumps(INDEX)),
            result(),
            result(NEW + "\n" + OLD),
            result('{"version":"0.2.0"}'),
            main_ref(NEW),
            result(json.dumps(INDEX)),
        ]
        for platform in ("linux/amd64", "linux/arm64"):
            self.assertEqual(find_candidate(RECORD, platform), (NEW, "0.2.2"))
        self.assertEqual(run.call_args_list[2].args[0][-3:], ["manifest", "inspect", IMAGE])
        self.assertIn("--filter=tree:0", run.call_args_list[3].args[0])
        self.assertEqual(run.call_count, 8)

    @patch("lib.web_candidate.subprocess.run")
    def test_rejects_rewinds_diverged_commits_and_main_moving_during_check(self, run):
        for history in (NEW, NEW + "\n" + "c" * 40, "c" * 40 + "\n" + NEW + "\n" + OLD):
            run.side_effect = [main_ref(NEW), result(json.dumps(INDEX)), result(), result(history)]
            with self.assertRaisesRegex(DeploymentError, "main"):
                find_candidate(RECORD, "linux/arm64")

    @patch("lib.web_candidate._published")
    def test_real_git_main_without_worktree_or_network(self, published):
        with tempfile.TemporaryDirectory() as repo:
            ## @brief Read Git output from the temporary history fixture.
            def git(*args):
                return (
                    subprocess.check_output(["git", "-C", repo, *args], stderr=subprocess.PIPE)
                    .decode()
                    .strip()
                )

            git("init", "--quiet")
            git("symbolic-ref", "HEAD", "refs/heads/main")
            git("config", "uploadpack.allowFilter", "true")
            (Path(repo) / "hub").mkdir()
            (Path(repo) / "hub/package.json").write_text('{"version":"0.1.0"}')
            (Path(repo) / "cloud").mkdir()
            (Path(repo) / "cloud/package.json").write_text('{"version":"1.3.0"}')
            (Path(repo) / "config").mkdir()
            (Path(repo) / "config/product.json").write_text("{}")
            (Path(repo) / "hub/deploy").mkdir()
            (Path(repo) / "hub/deploy/compose.yaml").write_text("services: {}")
            git("add", "hub", "cloud", "config")
            for name in ("old", "new"):
                git(
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.test",
                    "-c",
                    "commit.gpgSign=false",
                    "commit",
                    "--allow-empty",
                    "-m",
                    name,
                )
            first, tip = git("rev-parse", "HEAD^"), git("rev-parse", "HEAD")
            remote = "https://github.com/Org/repo.git"
            env = {
                "GIT_CONFIG_COUNT": "1",
                "GIT_CONFIG_KEY_0": f"url.{Path(repo).as_uri()}.insteadOf",
                "GIT_CONFIG_VALUE_0": remote,
                "GIT_ALLOW_PROTOCOL": "file",
            }
            with patch.dict(os.environ, env):
                release = {"repo": remote, "commit": first}
                self.assertEqual(find_candidate(release, "linux/arm64"), (tip, "0.1.2"))
                published.assert_called_once_with("ghcr.io/org/fcplcn-hub:sha-" + tip)
                self.assertEqual(find_candidate(release, "linux/amd64", "cloud"), (tip, "1.3.2"))
                published.assert_called_with("ghcr.io/org/fcplcn-cloud:sha-" + tip)
                with tempfile.TemporaryDirectory() as state:
                    for commit, number in ((first, "0.1.1"), (tip, "0.1.2"), (tip, "0.1.2")):
                        record = prepare_source(
                            Runner(), state, repo, role="hub", repo=remote, ref=commit, fetch=True
                        )
                        self.assertEqual(record["hubVersion"], number)
                    record = prepare_source(
                        Runner(), state, repo, role="cloud", repo=remote, ref=tip, fetch=True
                    )
                    self.assertEqual(record["cloudVersion"], "1.3.2")
                    self.assertNotIn("hubVersion", record)
            self.assertEqual(git("status", "--porcelain"), "")


if __name__ == "__main__":
    unittest.main()
