## @file metrics.py
"""Small cgroup v2 probes for the hub, PostgreSQL and MQTT containers."""

import os
import select
import subprocess
import time
from typing import NamedTuple


# One persistent docker exec per service. Respond to each trigger with just one
# line, even on a busy hub. No process arguments or environment leave the guest.
_PROBE = r"""
set -eu
cd /sys/fs/cgroup
grep -qx '0::/' /proc/self/cgroup
while read -r trigger; do
    count=0
    if [ "$0" = hub ]; then
        for file in /proc/[0-9]*/comm; do
            if read -r name < "$file" && [ "$name" = ffmpeg ]; then
                count=$((count + 1))
            fi
        done
    fi
    awk -v count="$count" '
        FILENAME == "/proc/uptime" { up = $1 }
        FILENAME == "memory.current" { mem = $1 }
        $1 == "usage_usec" { cpu = $2 }
        $1 == "inactive_file" { inactive = $2 }
        $1 == "eth0:" { rx = $2; tx = $10 }
        END { print up, cpu, mem, inactive, rx, tx, count }
    ' /proc/uptime cpu.stat memory.current memory.stat /proc/net/dev
done
"""


## @brief Keep a single timestamped set of cumulative resource counters.
class _Counters(NamedTuple):
    uptime: float
    usage_usec: int
    current: int
    inactive_file: int
    rx: int
    tx: int
    ffmpeg: int


## @brief Read the next resource sample without exceeding the measurement deadline.
def _read(stream, deadline):
    line = b""
    while not line.endswith(b"\n"):
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([stream], [], [], remaining)[0]:
            raise TimeoutError("Docker не ответил вовремя")
        chunk = os.read(stream.fileno(), 512)
        if not chunk or len(line) + len(chunk) > 512:
            raise ValueError("Нет ответа измерителя")
        line += chunk
    fields = line.split()
    if len(fields) != 7:
        raise ValueError("Неполные счётчики")
    counters = _Counters(float(fields[0]), *map(int, fields[1:]))
    if min(counters) < 0 or counters.current <= 0:
        raise ValueError("Некорректные счётчики")
    return counters


## @brief Convert successive counter samples to interval rates.
def _row(previous, current):
    row = {"cpu": 0.0, "ws": 0.0, "mem": 0.0}
    for service, now in current.items():
        old = previous[service]
        dt = now.uptime - old.uptime
        if dt <= 0 or now.usage_usec < old.usage_usec or now.rx < old.rx or now.tx < old.tx:
            raise RuntimeError(f"Счётчики времени или нагрузки {service} сбросились")
        # A full logical CPU is 100%. Like Docker stats, exclude inactive
        # file cache only if the asynchronous counter is below memory.current.
        cpu = (now.usage_usec - old.usage_usec) / (dt * 10000)
        cache = now.inactive_file if now.inactive_file < now.current else 0
        ws = (now.current - cache) / 2**20
        row["cpu"] += cpu
        row["ws"] += ws
        row["mem"] += now.current / 2**20
        row[service + "cpu"] = cpu
        row[service + "ws"] = ws
        if service == "hub":
            row["rx"] = (now.rx - old.rx) * 8 / (dt * 1e6)
            row["tx"] = (now.tx - old.tx) * 8 / (dt * 1e6)
            row["nb"] = now.ffmpeg
    return {key: round(value, 5) for key, value in row.items()}


class Metrics:
    """Call sample() at regular intervals after entering the context."""

    def __init__(self, containers):
        if set(containers) != {"hub", "db", "broker"}:
            raise ValueError("Нужны три контейнера hub, db и broker")
        self.containers = containers
        self.probes = {}

    ## @brief Start collecting counters for the lifetime of the measurement context.
    def __enter__(self):
        try:
            for service, name in self.containers.items():
                self.probes[service] = subprocess.Popen(
                    ["docker", "exec", "-i", name, "sh", "-c", _PROBE, service],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    bufsize=0,
                )
            self.previous = self._snapshot()
            return self
        except BaseException:
            self.close()
            raise

    ## @brief Read current cgroup counters from the benchmark containers.
    def _snapshot(self):
        if not self.probes:
            raise RuntimeError("Измеритель не запущен")
        deadline = time.monotonic() + 10
        result = {}
        try:
            for service, process in self.probes.items():
                process.stdin.write(b"sample\n")
            for service, process in self.probes.items():
                result[service] = _read(process.stdout, deadline)
        except (OSError, ValueError) as error:
            raise RuntimeError(
                f"Не удалось измерить нагрузку {service}. Проверьте контейнер, "
                "доступность cgroup v2 с приватным пространством и интерфейса eth0."
            ) from error
        return result

    ## @brief Return a new interval measurement relative to the preceding sample.
    def sample(self):
        current = self._snapshot()
        row = _row(self.previous, current)
        self.previous = current
        return row

    ## @brief Release owned processes and streams after a run or failure.
    def close(self):
        for process in self.probes.values():
            process.stdin.close()
        for process in self.probes.values():
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            process.stdout.close()
        self.probes.clear()

    ## @brief Release the active measurement resources even if the run failed.
    def __exit__(self, *_):
        self.close()
