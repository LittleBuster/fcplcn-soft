## @file app_version.py
"""Numeric release labels shared by the installer, web updater and GitHub Actions."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess


## @brief Combine the package major and minor version with the Git commit count.
def app_version(package, count):
    version = json.loads(package)["version"]
    match = re.fullmatch(r"([0-9]+\.[0-9]+)\.[0-9]+", version)
    if not match or count < 1:
        raise ValueError("Не удалось определить номер версии приложения.")
    return f"{match[1]}.{count}"


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("app", choices=("hub", "cloud"))
    app = parser.parse_args().app
    if subprocess.check_output(["git", "rev-parse", "--is-shallow-repository"]).strip() != b"false":
        raise SystemExit("Для нумерации сборок нужна полная история Git.")
    print(
        app_version(
            (Path(app) / "package.json").read_bytes(),
            int(subprocess.check_output(["git", "rev-list", "--count", "HEAD"])),
        )
    )
