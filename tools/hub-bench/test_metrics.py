## @file test_metrics.py
# @brief Exercise counter deltas, gaps and invalid readings without a running Docker daemon.
import os
import subprocess
import time
import unittest
from unittest.mock import patch

from metrics import Metrics, _Counters, _read, _row


## @brief Exercise counter deltas, gaps and invalid readings without a running Docker daemon.
class MetricsTest(unittest.TestCase):
    def test_cpu_uses_one_core_and_network_uses_hub_only(self):
        mib = 2**20
        old = _Counters(100, 8_000_000, 6 * mib, mib, 11_000_000_000, 0, 0)
        hub = _Counters(103, 12_500_000, 20 * mib, 8 * mib, 11_075_000_000, 7_500_000, 25)
        db = old._replace(uptime=104, usage_usec=8_400_000, tx=9_000_000)
        broker = old._replace(uptime=103, usage_usec=8_030_000, rx=11_999_999_999)
        after = dict(hub=hub, db=db, broker=broker)
        self.assertEqual(
            _row(dict.fromkeys(after, old), after),
            {
                "cpu": 161,
                "hubcpu": 150,
                "dbcpu": 10,
                "brokercpu": 1,
                "mem": 32,
                "ws": 22,
                "hubws": 12,
                "dbws": 5,
                "brokerws": 5,
                "rx": 200,
                "tx": 20,
                "nb": 25,
            },
        )

    def test_refuses_stale_or_reset_counters(self):
        old = _Counters(10, 100, 5000, 5, 600, 800, 1)
        for changes in ({"uptime": 10}, {"usage_usec": 90}, {"rx": 0}, {"tx": 0}):
            with self.subTest(changes), self.assertRaises(RuntimeError):
                _row({"hub": old}, {"hub": old._replace(uptime=13)._replace(**changes)})

    def test_timeout_and_incomplete_data(self):
        reader, writer = os.pipe()
        with os.fdopen(reader, "rb") as stream, os.fdopen(writer, "wb", buffering=0) as out:
            out.write(b"12.4 1000 5000 40 112 800")
            with self.assertRaises(TimeoutError):
                _read(stream, time.monotonic() + 0.05)
            out.write(b"12.4 1000 5000 40 112 800\n")
            with self.assertRaises(ValueError):
                _read(stream, time.monotonic() + 1)

    def test_baseline_and_cleanup(self):
        # Exercise stdin, stdout and child reaping with a substitute for docker exec.
        launch = subprocess.Popen
        processes = []

        ## @brief Start the selected workload and wait for its required services.
        def start(_, **kwargs):
            script = 'i=0; while read -r request; do i=$((i+1)); echo "$i 100 22 10 5 5 1"; done'
            process = launch(["sh", "-c", script], **kwargs)
            processes.append(process)
            return process

        names = {"hub": "a", "db": "b", "broker": "c"}
        with patch("metrics.subprocess.Popen", side_effect=start):
            with Metrics(names) as metrics:
                self.assertEqual(metrics.sample()["nb"], 1)
                self.assertEqual(metrics.previous["hub"].uptime, 2)
                metrics.sample()
        self.assertEqual(len(processes), 3)
        self.assertTrue(all(child.returncode == 0 for child in processes))


if __name__ == "__main__":
    unittest.main()
