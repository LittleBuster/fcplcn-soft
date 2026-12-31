## @file test_bench.py
# @brief Validate report generation and lifecycle handling with synthetic metrics.
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from hub import TYPES, archive_rows, healthy, valid_archive
from report import export
from run import check_run, joint_samples
from stack import sandbox


## @brief Create a minimal benchmark record for report assertions.
def fixture(quick=False):
    sample = dict(cpu=39, ws=700, mem=4000, tx=20, rx=223, nb=25, phase="joint", t=12)
    status = dict(
        phase="joint",
        t=12,
        online=10,
        mqtt=True,
        errors=0,
        recording=16,
        api_ms=5,
        **dict.fromkeys(TYPES, 10),
    )
    clips = [
        dict(
            camera=c,
            start_ms=i * 300000,
            end_ms=(i + 1) * 300000,
            duration=300,
            full=True,
            bytes=450000000,
            codec="hevc",
            width=3840,
            height=2160,
            fps="15/1",
            packets=4500,
        )
        for c in range(1, 17)
        for i in range(2)
    ]
    if quick:
        clips = [
            dict(c, full=False, duration=60, end_ms=60000, packets=900, bytes=90000000)
            for c in clips
            if not c["start_ms"]
        ]
    browser = [
        dict(
            t=t,
            dt=5,
            frames=675,
            dropped=9,
            playing=9,
            advancing=9,
            hd=9,
            streamStarts=9,
            failedRequests=0,
            fullscreen=True,
            cpuPct=14,
            rssMiB=592,
        )
        for t in (6, 11, 16, 21, 26, 31)
    ]
    return dict(
        meta=dict(utc="test", quick=quick, product="FCPLCn", epoch=0),
        events=dict(joint=10, end=32),
        clips=clips,
        hub=[sample],
        browser=browser,
        status=[status],
        issues=[],
    )


## @brief Validate report generation and lifecycle handling with synthetic metrics.
class BenchTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "requires Node.js")
    def test_one_of_nine_tiles_drops_every_frame(self):
        subprocess.run(
            [
                "node",
                "-e",
                """
            const assert = require('node:assert/strict');
            const { advancingTiles } = require('./monitor.cts');
            const before = Array(9).fill({ time: 1, frames: 15, dropped: 1 });
            const after = Array(9).fill({ time: 6, frames: 90, dropped: 2 });
            assert.equal(advancingTiles(after, before), 9);
            after[6] = { time: 6, frames: 90, dropped: 76 };
            assert.equal(advancingTiles(after, before), 8);
            after[6] = { time: 6, frames: 90, dropped: 0 };
            assert.equal(advancingTiles(after, before), 8);
        """,
            ],
            cwd=Path(__file__).parent,
            check=True,
        )

    def test_dropped_frames_in_exported_samples(self):
        data = fixture()
        for sample in data["browser"]:
            sample["dropped"] = sample["frames"]
        self.assertTrue(check_run(data))
        sample = fixture()
        sample["browser"][-1].update(frames=100, dropped=6)
        self.assertTrue(check_run(sample))
        sample["meta"]["max_drop_pct"] = 6
        self.assertFalse(check_run(sample))
        sample["browser"][-1].update(frames=0, dropped=0)
        self.assertTrue(check_run(sample))

    def test_exact_profiles_and_intervals(self):
        full, quick = fixture(), fixture(True)
        self.assertEqual(check_run(full), [])
        self.assertEqual(check_run(quick), [])
        self.assertFalse(valid_archive(quick["clips"], False))
        self.assertEqual([x["t"] for x in joint_samples(full)], [16, 21, 26, 31])
        # Do not silently accept a gap or count a short tail as a full file.
        full["clips"][1]["start_ms"] += 5000
        self.assertTrue(check_run(full))

    def test_failed_checks(self):
        for section, key, value in (
            ("hub", "nb", 24),
            ("status", "online", 9),
            ("status", "meteo", 0),
            ("status", "errors", 1),
            ("browser", "advancing", 8),
            ("browser", "hd", 8),
            ("browser", "failedRequests", 1),
            ("clips", "packets", 4499),
            ("clips", "codec", "h264"),
            ("clips", "width", 1280),
        ):
            with self.subTest(section=section, key=key):
                run = fixture()
                run[section][-1][key] = value
                self.assertTrue(check_run(run))
        run = fixture()
        run["browser"] = []
        self.assertTrue(check_run(run))
        self.assertFalse(healthy(dict(run["status"][0], mqtt=False), 16))

    def test_only_statistics_leave_the_sandbox(self):
        data = fixture()
        data["meta"]["processor"] = "</script>test"
        raw = json.dumps(dict(camera="private-id", start_ms=100, duration=300))
        self.assertEqual(archive_rows(raw, {"private-id": 2})[0]["camera"], 2)
        with tempfile.TemporaryDirectory() as output:
            private = Path(output, "cookie.env")
            private.write_text("test-private-token")
            report = export(data, Path(output), joint_samples(data))
            with zipfile.ZipFile(report) as z:
                self.assertEqual(
                    set(z.namelist()),
                    {
                        "hub.csv",
                        "browser.csv",
                        "status.csv",
                        "clips.csv",
                        "results.json",
                        "report.html",
                    },
                )
                page = z.read("report.html")
                self.assertNotIn(b"test-private-token", page)
                self.assertNotIn(b"</script>test", page)
                self.assertNotIn(b"__RESULTS__", page)
                stats = json.loads(z.read("results.json"))["summary"]
                self.assertEqual(stats["joint"]["cpu"], 39)
                self.assertEqual(stats["browser"]["fps"], 14.8)
                self.assertEqual(stats["archive"]["MB_s"], 24)
            # Even an aborted run with no video samples can be shared.
            data["meta"]["quick"] = True
            data.update(browser=[], status=[], clips=[], events={}, issues=["Прерван"])
            interrupted = export(data, Path(output), [])
            self.assertTrue(zipfile.is_zipfile(interrupted))

    def test_cleanup_is_scoped_on_cancel(self):
        with tempfile.TemporaryDirectory() as directory:
            existing = Path(directory, "camera")
            existing.mkdir()
            existing.joinpath("clip.ts").write_text("keep")
            with patch("stack.docker", return_value="") as docker:
                with self.assertRaises(KeyboardInterrupt):
                    with sandbox(directory) as stack:
                        stack.work.joinpath("generated.ts").write_text("test")
                        raise KeyboardInterrupt
            self.assertEqual(list(Path(directory).iterdir()), [existing])
            self.assertEqual(existing.joinpath("clip.ts").read_text(), "keep")
            docker.assert_any_call("network", "rm", stack.prefix, check=False)
            docker.assert_any_call("ps", "-aq", "--filter", "label=bench=" + stack.prefix)


if __name__ == "__main__":
    unittest.main()
