## @file host_metrics.py
"""Publish host snapshots through the updater's read-only status mount."""

from __future__ import annotations

from contextlib import contextmanager, suppress
from functools import cache
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import threading
import time
from xml.parsers.expat import ExpatError

from .common import atomic_json

INTERVAL = 15
LIVE_INTERVAL = 2
LIVE_LEASE = 6
PROC = Path("/proc")
BLOCK = Path("/sys/block")


## @brief Return total and idle CPU ticks from the aggregate Linux counter.
def _linux_cpu():
    # The first line aggregates all CPUs. Guest ticks are already included in user/nice.
    with (PROC / "stat").open() as stream:
        ticks = [int(value) for value in stream.readline().split()[1:9]]
    return sum(ticks), ticks[3] + ticks[4]  # idle + iowait


## @brief Read total and available physical memory from procfs.
def _linux_memory():
    fields = {}
    for line in (PROC / "meminfo").read_text().splitlines():
        name, _, value = line.partition(":")
        if name in ("MemTotal", "MemAvailable"):
            fields[name] = int(value.split()[0]) * 1024
    return fields["MemTotal"], fields["MemAvailable"]


## @brief Read cumulative byte counters for whole Linux block devices.
def _linux_io():
    # Whole backing devices only. Summing partitions, md and dm again double counts I/O.
    counters = []
    for disk in BLOCK.iterdir():
        if (disk / "device").exists():
            fields = (disk / "stat").read_text().split()
            counters.append((int(fields[2]) * 512, int(fields[6]) * 512))
    return counters


## @brief Cache the host port used to query macOS kernel statistics.
@cache
def _mach():
    # Acquire just one Mach host port for the lifetime of the worker.
    import ctypes

    lib = ctypes.CDLL(None)
    return lib, lib.mach_host_self()


## @brief Request a fixed number of Mach counters and check the kernel response.
def _mach_stats(flavor, length):
    import ctypes

    lib, host = _mach()
    values = (ctypes.c_uint * length)()
    count = ctypes.c_uint(length)
    if lib.host_statistics(host, flavor, values, ctypes.byref(count)) != 0:
        raise OSError("host_statistics")
    return values[: count.value]


## @brief Return total and idle CPU ticks from the Mach load counters.
def _mac_cpu():
    ticks = _mach_stats(3, 4)  # HOST_CPU_LOAD_INFO: user, system, idle, nice
    return sum(ticks), ticks[2]


## @brief Estimate available physical memory from free and inactive pages.
def _mac_memory():
    pages = _mach_stats(2, 15)  # HOST_VM_INFO: free includes speculative pages.
    size = os.sysconf("SC_PAGE_SIZE")
    # Estimate available memory as free + inactive, not just completely unused pages.
    return os.sysconf("SC_PHYS_PAGES") * size, (pages[0] + pages[2]) * size


## @brief Read cumulative byte counters from macOS block storage drivers.
def _mac_io():
    result = subprocess.run(
        ["/usr/sbin/ioreg", "-a", "-r", "-c", "IOBlockStorageDriver", "-d", "1"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=2,
        check=True,
    )
    stats = (
        driver["Statistics"] for driver in plistlib.loads(result.stdout) if "Statistics" in driver
    )
    return [(int(s["Bytes (Read)"]), int(s["Bytes (Write)"])) for s in stats]


## @brief Include utilization only when two samples provide a valid interval.
def _with_cpu(data, current, previous):
    if current is not None and previous is not None:
        total, idle = current[0] - previous[0], current[1] - previous[1]
        if total > 0 and 0 <= idle <= total:
            return {**data, "cpuPercent": round(100 * (total - idle) / total, 2)}
    return data


def sample(state: Path, system: str, previous=None):
    """Keep independent gauges usable when an OS counter is unavailable."""
    data = {"system": system, "at": time.time_ns() // 1_000_000}
    if cores := os.cpu_count():
        data["cores"] = cores
    if system == "linux":
        cpu, memory, io = _linux_cpu, _linux_memory, _linux_io
    else:
        cpu, memory, io = _mac_cpu, _mac_memory, _mac_io
    unavailable = (OSError, ValueError, LookupError, ImportError, AttributeError)
    current = None
    with suppress(*unavailable):
        current = cpu()
    with suppress(*unavailable):
        total, available = memory()
        if total > 0 and 0 <= available <= total:
            data.update(memoryTotal=total, memoryAvailable=available)
    with suppress(OSError):
        usage = shutil.disk_usage(state)
        data.update(diskTotal=usage.total, diskAvailable=usage.free)
    with suppress(
        *unavailable,
        TypeError,
        subprocess.SubprocessError,
        plistlib.InvalidFileException,
        ExpatError,
    ):
        if counters := io():
            read, written = zip(*counters)
            data.update(diskReadBytes=sum(read), diskWrittenBytes=sum(written))
    return _with_cpu(data, current, previous), current


## @brief Consume a live sampling signal and return its remaining lifetime.
def _live_request(signal: Path):
    # Never open files or follow links in the container's writable request mount.
    try:
        age = time.time() - signal.lstat().st_mtime
        signal.rmdir()
    except OSError:
        return 0
    return LIVE_LEASE - max(0, age) if -3 <= age < LIVE_LEASE else 0


## @brief Publish a readable metrics snapshot atomically without changing the worker umask.
def _publish(path, data):
    # Match Mailbox.publish permissions without ever changing the worker's umask.
    pending = path.with_suffix(".pending")
    with suppress(OSError):
        atomic_json(pending, data)
        pending.chmod(0o644)
        os.replace(pending, path)


## @brief Maintain independent sampling intervals for history and live views.
def _monitor(state: Path, stop: threading.Event):
    system = {"linux": "linux", "darwin": "macos"}.get(sys.platform)
    if not system:
        return
    path = state / "web-update/status/host-metrics.json"
    live = path.with_name("host-metrics-live.json")
    signal = state / "web-update/requests/metrics-live"
    previous = live_previous = None
    next_sample = next_live = live_until = 0
    with suppress(OSError):
        live.unlink()
    while not stop.is_set():
        now = time.monotonic()
        if live_until and now >= live_until:
            live_previous = None
            live_until = 0
            with suppress(OSError):
                live.unlink()
        if remaining := _live_request(signal):
            live_until = now + remaining
        regular_due = now >= next_sample
        live_due = now < live_until and now >= next_live
        if regular_due or live_due:
            # Share one OS read on coincident ticks, with separate CPU baselines.
            data, current = sample(state, system)
            if regular_due:
                _publish(path, _with_cpu(data, current, previous))
                previous = current
                next_sample = now + INTERVAL
            if live_due:
                _publish(live, _with_cpu(data, current, live_previous))
                live_previous = current
                next_live = now + LIVE_INTERVAL
        stop.wait(max(0, now + 1 - time.monotonic()))


## @brief Limit the background sampler's lifetime to the updater context.
@contextmanager
def host_metrics(state: Path):
    stop = threading.Event()
    thread = threading.Thread(target=_monitor, args=(state, stop), daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=3)
