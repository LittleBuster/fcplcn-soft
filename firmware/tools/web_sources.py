## @file web_sources.py
"""Resolve browser assets in source checkouts and in standalone Flasher packages."""

import os
import platform
import shutil
import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path


## @brief Locate a TypeScript-capable Node even when Homebrew keeps node@24 off PATH.
def web_node():
    candidates = [shutil.which("node")]
    macos = platform.system() == "Darwin"
    if macos:
        for prefix in (os.environ.get("HOMEBREW_PREFIX"), "/opt/homebrew", "/usr/local"):
            if prefix:
                for directory in ("opt/node@24/bin", "bin"):
                    candidates.append(shutil.which("node", path=str(Path(prefix) / directory)))

    for node in dict.fromkeys(candidates):
        if not node:
            continue
        try:
            version = subprocess.run(
                [node, "--version"], capture_output=True, text=True, timeout=5, check=True
            ).stdout.strip()
            if int(version.removeprefix("v").split(".", 1)[0]) >= 24:
                return str(Path(node).absolute())
        except (OSError, ValueError, subprocess.SubprocessError):
            continue

    hint = "Выполните brew install node@24." if macos else "Добавьте node в PATH."
    raise SystemExit(
        "FCPLCn: для сборки веб-интерфейса ПЛК из исходников нужен Node.js 24 или новее. " + hint
    )


## @brief Resolve the compiler before starting ESP-IDF, except for precompiled JS bundles.
def prepare_web_build(root: Path, environment):
    assets = Path(environment.get("FCPLCN_WEB_ROOT") or root)
    if (assets / "web/app.ts").is_file() or (assets / "setup_web/setup.ts").is_file():
        # ESP-IDF activation may prepend another Node installation to PATH.
        environment["FCPLCN_WEB_NODE"] = web_node()


@contextmanager
def browser_assets(source: Path):
    """Compile only in a checkout. Extracted Flasher projects have ready-to-embed JS."""
    entry = "app.ts" if source.name == "web" else "setup.ts"
    if not (source / entry).is_file():
        yield source
        return
    node = os.environ.get("FCPLCN_WEB_NODE") or web_node()
    with tempfile.TemporaryDirectory(prefix="fcplcn-web-") as target:
        subprocess.run([node, source.parent / "web/build.mts", target], check=True)
        yield Path(target) / source.name
