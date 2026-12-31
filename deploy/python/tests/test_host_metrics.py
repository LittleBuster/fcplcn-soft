## @file test_host_metrics.py
"""Host sampling is independent of Docker and never needs elevated permissions."""

import json
import os
from pathlib import Path
import plistlib
import sys
import tempfile
import threading
import unittest
from unittest.mock import DEFAULT, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib import host_metrics as metrics
from lib.web_mailbox import Mailbox


## @brief Exercise independent gauges, live sampling and monitor lifetime.
class HostMetricsTests(unittest.TestCase):
    ## @brief Allocate an isolated status area for host samples and request signals.
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name)
        proc = patch.object(metrics, "PROC", self.state)
        block = patch.object(metrics, "BLOCK", self.state / "block")
        for item in (proc, block):
            item.start()
            self.addCleanup(item.stop)

    def test_linux_cpu_deltas_memory_and_whole_disk_sectors(self):
        stat = self.state / "stat"
        stat.write_text("cpu 40 0 20 30 10 0 0 0 10 5\ncpu0 3 2 1 4 5\n")
        (self.state / "meminfo").write_text(
            "MemTotal: 1000 kB\nMemFree: 20 kB\nMemAvailable: 600 kB\n"
        )
        for name in ("sda", "nvme0n1", "dm-0", "loop1"):
            disk = metrics.BLOCK / name
            disk.mkdir(parents=True)
            if name in ("sda", "nvme0n1"):
                (disk / "device").mkdir()
            (disk / "stat").write_text("1 2 3 4 5 6 7 8 9 10 11\n")
        with patch.object(
            metrics.shutil, "disk_usage", return_value=Mock(total=2345, free=1987)
        ) as usage:
            first, previous = metrics.sample(self.state, "linux")
            usage.assert_called_once_with(self.state)
        self.assertNotIn("cpuPercent", first)
        self.assertEqual((first["diskTotal"], first["diskAvailable"]), (2345, 1987))
        self.assertEqual((first["diskReadBytes"], first["diskWrittenBytes"]), (6 * 512, 14 * 512))
        self.assertEqual((first["memoryTotal"], first["memoryAvailable"]), (1024000, 614400))
        stat.write_text("cpu 50 0 40 80 30 0 0 0 35 5\n")
        second, previous = metrics.sample(self.state, "linux", previous)
        self.assertEqual(second["cpuPercent"], 30)
        for line in ("cpu 50 0 40 80 30", "cpu 1 0 2 4 0"):
            stat.write_text(line)
            self.assertNotIn("cpuPercent", metrics.sample(self.state, "linux", previous)[0])

    def test_macos_cpu_available_pages_and_storage_drivers(self):
        drivers = [
            {"Statistics": {"Bytes (Read)": 7, "Bytes (Write)": 3}},
            {"Statistics": {"Bytes (Read)": 2, "Bytes (Write)": 10}},
        ]
        with (
            patch.object(metrics, "_mach_stats", side_effect=[[25, 16, 110, 9], [10, 30, 20, 40]]),
            patch.object(
                metrics.os, "sysconf", side_effect={"SC_PAGE_SIZE": 16384, "SC_PHYS_PAGES": 100}.get
            ),
            patch.object(
                metrics.subprocess, "run", return_value=Mock(stdout=plistlib.dumps(drivers))
            ),
        ):
            data, ticks = metrics.sample(self.state, "macos", (100, 80))
        self.assertEqual(ticks, (160, 110))
        self.assertEqual(data["cpuPercent"], 50)
        self.assertEqual((data["memoryTotal"], data["memoryAvailable"]), (100 * 16384, 30 * 16384))
        self.assertEqual((data["diskReadBytes"], data["diskWrittenBytes"]), (9, 13))

    def test_unavailable_counters_are_omitted_independently(self):
        (self.state / "stat").write_text("cpu invalid")
        (self.state / "meminfo").write_text("MemTotal: 1000 kB\n")
        data, previous = metrics.sample(self.state, "linux")
        self.assertIsNone(previous)
        self.assertIn("diskTotal", data)
        for key in (
            "cpuPercent",
            "memoryAvailable",
            "memoryTotal",
            "diskReadBytes",
            "diskWrittenBytes",
        ):
            self.assertNotIn(key, data)

    def test_worker_retries_write_and_publishes_only_latest_snapshot(self):
        box = Mailbox(self.state)
        box.publish({"status": "checking"})
        path = box.status.with_name("host-metrics.json")
        stop = Mock()
        stop.is_set.side_effect = [False, False, False, True]
        with (
            patch.object(metrics.sys, "platform", "linux"),
            patch.object(metrics.time, "time_ns", side_effect=[1000000, 2000000, 3000000]),
            patch.object(metrics.time, "monotonic", side_effect=[0, 0.25, 15, 15.25, 30, 30.25]),
            patch.object(metrics, "_linux_cpu", side_effect=[(20, 10), (40, 15), (60, 30)]),
            patch.object(
                metrics,
                "atomic_json",
                wraps=metrics.atomic_json,
                side_effect=[OSError(), DEFAULT, DEFAULT],
            ),
        ):
            metrics._monitor(self.state, stop)
        self.assertEqual(stop.wait.call_count, 3)
        stop.wait.assert_called_with(0.75)  # Poll signals once per second, including sampling time.
        self.assertEqual(path.stat().st_mode & 0o777, 0o644)
        self.assertEqual(set(path.parent.iterdir()), {path, box.status})
        data = json.loads(path.read_text())
        self.assertEqual((data["system"], data["at"], data["cpuPercent"]), ("linux", 3, 25))
        self.assertNotIn("nonce", data)

    def test_live_request_consumes_only_a_fresh_empty_directory(self):
        box = Mailbox(self.state)
        signal = box.requests / "metrics-live"
        install = box.requests / ("install-" + box.nonce)
        install.mkdir()
        with patch.object(metrics.time, "time", return_value=100):
            for created, remaining in ((94, 0), (104, 0), (99, 5), (101, 6)):
                signal.mkdir()
                os.utime(signal, (created, created))
                self.assertEqual(metrics._live_request(signal), remaining)
                self.assertFalse(signal.exists())
        signal.symlink_to(install)
        self.assertEqual(metrics._live_request(signal), 0)
        self.assertTrue(signal.is_symlink())
        self.assertTrue(install.is_dir())
        signal.unlink()
        signal.mkdir()
        (signal / "child").touch()
        self.assertEqual(metrics._live_request(signal), 0)
        self.assertTrue((signal / "child").exists())

    def test_live_refresh_preserves_history_and_stops_after_the_last_request(self):
        box = Mailbox(self.state)
        signal = box.requests / "metrics-live"
        path = box.status.with_name("host-metrics.json")
        live = box.status.with_name("host-metrics-live.json")
        live.write_text("stale")
        tick = 0
        regular_samples, live_samples, reads = {}, {}, []

        ## @brief Simulate a change in CPU load while recording the sample times.
        def cpu():
            reads.append(tick)
            # CPU changes from 40% to 90% at t=13.
            return tick * 100, min(tick, 13) * 60 + max(tick - 13, 0) * 10

        ## @brief Advance the simulated clock one monitor tick at a time.
        def wait(delay):
            nonlocal tick
            self.assertEqual(delay, 1)
            for file, samples in ((path, regular_samples), (live, live_samples)):
                if file.exists():
                    data = json.loads(file.read_text())
                    if data["at"] == tick * 1000:
                        samples[tick] = data.get("cpuPercent")
                        self.assertEqual(file.stat().st_mode & 0o777, 0o644)
            self.assertEqual(live.exists(), 1 <= tick < 21 or 25 <= tick < 31)
            tick += 1
            if tick in range(1, 16, 2) or tick == 25:
                signal.mkdir()
                os.utime(signal, (tick, tick))

        stop = Mock()
        stop.wait.side_effect = wait
        stop.is_set.side_effect = lambda: tick > 31
        with (
            patch.object(metrics.sys, "platform", "linux"),
            patch.object(metrics, "time") as clock,
            patch.object(metrics, "_linux_cpu", cpu),
        ):
            clock.monotonic.side_effect = clock.time.side_effect = lambda: tick
            clock.time_ns.side_effect = lambda: tick * 1_000_000_000
            metrics._monitor(self.state, stop)
        self.assertEqual(regular_samples, {0: None, 15: 46.67, 30: 90})
        self.assertEqual(list(live_samples), [*range(1, 21, 2), 25, 27, 29])
        self.assertEqual(live_samples[15], 90)
        self.assertIsNone(live_samples[25])
        self.assertEqual(reads, sorted(regular_samples.keys() | live_samples.keys()))
        self.assertEqual(list(path.parent.iterdir()), [path])

    def test_sampler_stops_with_updater(self):
        started = threading.Event()
        done = threading.Event()

        ## @brief Signal worker startup and wait for the context to request shutdown.
        def monitor(state, stop):
            started.set()
            if stop.wait(5):
                done.set()

        with patch.object(metrics, "_monitor", monitor), metrics.host_metrics(self.state):
            self.assertTrue(started.wait(2))
        self.assertTrue(done.is_set())
