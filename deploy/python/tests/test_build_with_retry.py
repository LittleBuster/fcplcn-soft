## @file test_build_with_retry.py
# @brief Exercise the firmware build wrapper using a subprocess that records each attempt.
import json
import os
import shutil
import signal
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[3]
HELPER = SOURCE / "firmware/tools/build_with_retry.py"
with patch.object(sys, "path", [str(HELPER.parent), *sys.path]):
    import build_with_retry as retry
    import web_sources


## @brief Distinguish parallel build failures from interruptions and process startup errors.
class BuildRetryTests(unittest.TestCase):
    ## @brief Create a compiler substitute with configurable outcomes and a JSON Lines log.
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.log = self.directory / "calls.jsonl"
        self.environment = dict(
            os.environ,
            IDF_PY_BUILD_JOBS="4",
            CMAKE_BUILD_PARALLEL_LEVEL="99",
            FCPLCN_TEST_CALLS=str(self.log),
            FCPLCN_PYTHON=sys.executable,
        )
        self.fake = self.directory / "fake.py"
        self.fake.write_text(
            """import json, os, signal, sys
jobs = os.environ.get("IDF_PY_BUILD_JOBS")
with open(os.environ["FCPLCN_TEST_CALLS"], "a") as log:
    print(json.dumps({"jobs": jobs, "nested": os.environ.get("CMAKE_BUILD_PARALLEL_LEVEL"),
                      "args": sys.argv[1:]}), file=log)
print("compiler stdout", flush=True)
print("compiler stderr", file=sys.stderr, flush=True)
mode = sys.argv[1]
if mode == "signal":
    os.kill(os.getpid(), signal.SIGTERM)
if mode == "startup":
    sys.exit(125)
if mode == "interrupt":
    sys.exit(130)
if mode == "fail" or (mode != "parallel-success" and jobs != "1"):
    sys.exit(1)
""",
            encoding="utf-8",
        )

    ## @brief Recover command arguments and parallelism settings in execution order.
    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    ## @brief Run a bounded build against the selected fake compiler behavior.
    def run_helper(self, mode, jobs="4"):
        return subprocess.run(
            [sys.executable, HELPER, sys.executable, self.fake, mode, "argument with spaces"],
            env=dict(self.environment, IDF_PY_BUILD_JOBS=jobs),
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )

    def test_available_count_and_override(self):
        with patch.object(retry, "available_jobs", return_value=6):
            for override in (None, "0", "-1", "bad", "999999999999999999999999"):
                self.assertEqual(
                    retry.build_jobs({} if override is None else {"IDF_PY_BUILD_JOBS": override}), 6
                )
            self.assertEqual(retry.build_jobs({"IDF_PY_BUILD_JOBS": "3"}), 3)
        with patch.object(os, "sched_getaffinity", return_value={0, 3}, create=True):
            self.assertEqual(retry.available_jobs(), 2)
        with (
            patch.object(os, "sched_getaffinity", side_effect=OSError, create=True),
            patch.object(os, "process_cpu_count", return_value=5, create=True),
        ):
            self.assertEqual(retry.available_jobs(), 5)

    def test_source_build_checks_node_before_the_first_idf_attempt(self):
        project = self.directory / "firmware"
        web = project / "web"
        web.mkdir(parents=True)
        (web / "app.ts").touch()
        with (
            patch.dict(os.environ, {"FCPLCN_WEB_ROOT": ""}),
            patch.object(web_sources.shutil, "which", return_value=None),
            patch.object(retry, "attempt") as attempt,
            self.assertRaisesRegex(SystemExit, "Node.js 24"),
        ):
            retry.main(["idf", "-C", project, "build"])
        attempt.assert_not_called()

    def test_old_node_does_not_hide_homebrew_node_24(self):
        project = self.directory / "firmware"
        setup = project / "setup_web"
        setup.mkdir(parents=True)
        (setup / "setup.ts").touch()
        old = "/usr/local/bin/node"
        current = "/opt/homebrew/opt/node@24/bin/node"
        env = {}
        with (
            patch.object(web_sources.platform, "system", return_value="Darwin"),
            patch.dict(os.environ, {"HOMEBREW_PREFIX": "/opt/homebrew"}),
            patch.object(
                web_sources.shutil,
                "which",
                side_effect=lambda _, path=None: (
                    old
                    if path is None
                    else (current if Path(path) == Path(current).parent else None)
                ),
            ),
            patch.object(
                subprocess,
                "run",
                side_effect=[
                    subprocess.CompletedProcess([old], 0, stdout="v20.19.0\n"),
                    subprocess.CompletedProcess([current], 0, stdout="v24.22.0\n"),
                ],
            ) as run,
        ):
            web_sources.prepare_web_build(project, env)
        self.assertEqual(env["FCPLCN_WEB_NODE"], str(Path(current).absolute()))
        self.assertEqual([call.args[0][0] for call in run.call_args_list], [old, current])

    def test_old_node_alone_is_rejected(self):
        with (
            patch.object(web_sources.platform, "system", return_value="Linux"),
            patch.object(web_sources.shutil, "which", return_value="/usr/bin/node"),
            patch.object(
                subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout="v20.0.0")
            ),
            self.assertRaisesRegex(SystemExit, "Node.js 24"),
        ):
            web_sources.web_node()

    def test_packaged_and_ci_assets_do_not_require_node(self):
        source = self.directory / "firmware"
        staged = self.directory / "compiled"
        for root, suffix in ((source, "ts"), (staged, "js")):
            for entry in ("web/app", "setup_web/setup"):
                path = root / f"{entry}.{suffix}"
                path.parent.mkdir(parents=True)
                path.touch()
        with patch.object(web_sources, "web_node") as compiler:
            web_sources.prepare_web_build(staged, {})
            web_sources.prepare_web_build(source, {"FCPLCN_WEB_ROOT": str(staged)})
            for directory in (staged / "web", staged / "setup_web"):
                with web_sources.browser_assets(directory) as assets:
                    self.assertEqual(assets, directory)
        compiler.assert_not_called()

    def test_parallel_failure_retries_once_sequentially_in_order_and_succeeds(self):
        result = self.run_helper("success")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            result.stdout.splitlines(),
            [
                "FCPLCn build jobs: 4",
                "compiler stdout",
                "compiler stderr",
                "FCPLCn build retry: 1",
                "FCPLCn build jobs: 1",
                "compiler stdout",
                "compiler stderr",
            ],
        )
        self.assertEqual(result.stderr, "")
        self.assertEqual(
            self.calls(),
            [
                {"jobs": count, "nested": count, "args": ["success", "argument with spaces"]}
                for count in ("4", "1")
            ],
        )

    def test_successful_parallel_build_does_not_retry(self):
        result = self.run_helper("parallel-success")
        self.assertEqual(result.returncode, 0)
        self.assertNotIn("build retry:", result.stdout)
        self.assertEqual([call["jobs"] for call in self.calls()], ["4"])

    def test_sequential_retry_failure_is_returned(self):
        result = self.run_helper("fail")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout.count("FCPLCn build retry: 1"), 1)
        self.assertEqual([call["jobs"] for call in self.calls()], ["4", "1"])

    def test_already_sequential_build_does_not_retry(self):
        result = self.run_helper("fail", jobs="1")
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("build retry:", result.stdout)
        self.assertEqual(len(self.calls()), 1)

    def test_interrupt_and_setup_failure_codes_do_not_retry(self):
        for mode, code in (("interrupt", 130), ("startup", 125)):
            with self.subTest(mode=mode):
                result = self.run_helper(mode)
                self.assertEqual(result.returncode, code)
                self.assertNotIn("build retry:", result.stdout)
        self.assertEqual(len(self.calls()), 2)

    @unittest.skipIf(os.name == "nt", "POSIX process signal")
    def test_signal_does_not_retry(self):
        result = self.run_helper("signal")
        self.assertEqual(result.returncode, 128 + signal.SIGTERM)
        self.assertNotIn("build retry:", result.stdout)
        self.assertEqual(len(self.calls()), 1)

    def test_program_start_failure_does_not_retry(self):
        result = subprocess.run(
            [sys.executable, HELPER, self.directory / "missing"],
            env=self.environment,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(result.returncode, 125)
        self.assertNotIn("build retry:", result.stdout)
        self.assertIn("Could not start ESP-IDF build", result.stderr)
        self.assertFalse(self.log.exists())

    @unittest.skipIf(os.name == "nt", "Unix build wrapper")
    def test_sdk_missing_or_activation_failure_does_not_retry(self):
        environment = dict(self.environment, ESP_IDF_SDK_DIR=str(self.directory))
        for contents in (None, "false\n"):
            if contents is not None:
                (self.directory / "export.sh").write_text(contents, encoding="utf-8")
            result = subprocess.run(
                [sys.executable, HELPER, SOURCE / "tools/firmware/idf", "build"],
                env=environment,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            self.assertEqual(result.returncode, 125)
            self.assertNotIn("build retry:", result.stdout)
            self.assertIn("ESP-IDF", result.stdout)

    @unittest.skipIf(os.name == "nt", "Unix build wrapper")
    def test_wrapper_reuses_build_path_and_packages_only_after_success(self):
        tools = self.directory / "tools/firmware"
        firmware = self.directory / "firmware/tools"
        tools.mkdir(parents=True)
        firmware.mkdir(parents=True)
        shutil.copy2(SOURCE / "tools/firmware/build-base", tools)
        shutil.copy2(HELPER, firmware)
        shutil.copy2(HELPER.with_name("web_sources.py"), firmware)
        idf = tools / "idf"
        idf.write_text(
            """#!/bin/sh
printf '%s|%s\\n' "$IDF_PY_BUILD_JOBS" "$*" >> "$FCPLCN_TEST_CALLS"
case "$*" in
    *' build') [ "$IDF_PY_BUILD_JOBS" = 1 ] && [ "$FCPLCN_TEST_FAIL" != yes ];;
    *' merge-bin '*) exit 0;;
esac
""",
            encoding="utf-8",
        )
        idf.chmod(0o700)
        (firmware / "package.py").write_text(
            """import os, sys
with open(os.environ["FCPLCN_TEST_CALLS"], "a") as log:
    print("package|" + " ".join(sys.argv[1:]), file=log)
""",
            encoding="utf-8",
        )
        build = self.directory / "build"
        dist = self.directory / "dist"
        environment = dict(
            self.environment,
            FCPLCN_BASE_BUILD_DIR=str(build),
            FCPLCN_BASE_DIST_DIR=str(dist),
            FCPLCN_BOARD_PROFILE="waveshare-lcd-4",
        )
        for fail in ("no", "yes"):
            self.log.unlink(missing_ok=True)
            result = subprocess.run(
                [tools / "build-base"],
                env=dict(environment, FCPLCN_TEST_FAIL=fail),
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            calls = self.log.read_text().splitlines()
            self.assertEqual(calls[0], "4|" + calls[1].split("|", 1)[1])
            self.assertTrue(calls[1].startswith("1|"))
            self.assertIn(f"-B {build}", calls[1])
            self.assertIn("-DFCPLCN_BOOT_BOARD_ID=waveshare-lcd-4", calls[1])
            if fail == "no":
                self.assertEqual(result.returncode, 0)
                self.assertEqual(len(calls), 4)
                self.assertIn("merge-bin -o FCPLCn-full.bin", calls[2])
                self.assertEqual(calls[3], f"package|{build} {dist} --board-id waveshare-lcd-4")
            else:
                self.assertEqual(result.returncode, 1)
                self.assertEqual(len(calls), 2)


if __name__ == "__main__":
    unittest.main()
