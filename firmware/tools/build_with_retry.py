## @file build_with_retry.py
"""Run an ESP-IDF build in parallel, with one sequential retry if it fails."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

from web_sources import prepare_web_build


## @brief Determine how much build parallelism the host can supply.
def available_jobs():
    if hasattr(os, "sched_getaffinity"):
        try:
            count = len(os.sched_getaffinity(0))
            if count > 0:
                return count
        except OSError:
            pass
    if hasattr(os, "process_cpu_count"):
        count = os.process_cpu_count()
        if count:
            return count
    return os.cpu_count() or 1


## @brief Resolve the requested parallel build limit for ESP-IDF.
def build_jobs(environment):
    override = environment.get("IDF_PY_BUILD_JOBS")
    try:
        jobs = int(override) if override is not None else 0
    except ValueError:
        jobs = 0
    return jobs if 0 < jobs <= 2147483647 else available_jobs()


## @brief Run one build attempt with the requested concurrency and return its exit status.
def attempt(command, environment, jobs):
    build_environment = dict(
        environment, IDF_PY_BUILD_JOBS=str(jobs), CMAKE_BUILD_PARALLEL_LEVEL=str(jobs)
    )
    print(f"FCPLCn build jobs: {jobs}", flush=True)
    # Ninja and the compiler use both output streams. Forward them in order so
    # the flasher can reset diagnostics at the exact retry boundary.
    return subprocess.run(
        command, env=build_environment, stderr=subprocess.STDOUT, check=False
    ).returncode


## @brief Run an ESP-IDF build in parallel, with one sequential retry if it fails.
def main(argv=None):
    command = sys.argv[1:] if argv is None else argv
    if not command:
        print("FCPLCn: Missing ESP-IDF build command.", file=sys.stderr, flush=True)
        return 2
    environment = os.environ.copy()
    # Both Unix build-base and the Windows installer pass the project directory with -C.
    if "-C" in command[:-1]:
        prepare_web_build(Path(command[command.index("-C") + 1]), environment)
    jobs = build_jobs(environment)
    try:
        result = attempt(command, environment, jobs)
        # 125–127 indicate wrapper/setup/command-start failures and 128+ or
        # negative return codes represent interrupted or signalled commands.
        if jobs > 1 and 0 < result < 125:
            print("FCPLCn build retry: 1", flush=True)
            result = attempt(command, environment, 1)
    except KeyboardInterrupt:
        return 130
    except OSError as error:
        print(f"FCPLCn: Could not start ESP-IDF build: {error}", file=sys.stderr, flush=True)
        return 125
    return 128 - result if result < 0 else result


if __name__ == "__main__":
    raise SystemExit(main())
