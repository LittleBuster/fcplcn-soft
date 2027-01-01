## @file runner.py
"""Private, foreground-owned processes for the FCPLCn simulator menu."""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from urllib.request import build_opener, ProxyHandler

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PRODUCT = json.loads((ROOT / "config/product.json").read_text(encoding="utf-8"))
OUTPUT = HERE / ".artifacts"
HOST = "127.0.0.1"
MODES = {
    "home": (PRODUCT["name"] + " Home", "Загородный дом и квартира, выбор роли"),
    "hub": ("Хаб", "Веб-панель с виртуальными ПЛК"),
    "plc": ("ПЛК", "Сервисная веб-панель и виртуальные входы"),
    "stack": ("Облако + хаб + Home", "Локальные серверы, MQTT и виртуальные ПЛК · Docker"),
    "two-homes": ("Два дома по два ПЛК", "Home с устройствами каждого типа и быстрыми сценариями"),
    "bench": ("Нагрузочный стенд", "10 ПЛК и 32 видеопотока · Docker"),
}


## @brief Prefer the configured loopback port and fall back to an available one.
def local_port(preferred):
    with socket.socket() as sock:
        try:
            sock.bind((HOST, preferred))
        except OSError:
            sock.bind((HOST, 0))
        return sock.getsockname()[1]


def terminate(child, managed=False):
    """Let the stack and benchmark finish their own Docker cleanup."""
    if child.poll() is not None:
        return
    child.terminate()
    if managed:
        child.wait()
        return
    try:
        child.wait(timeout=12)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait()


## @brief Own the temporary profile and child processes of a single simulator session.
class Simulation:
    def __init__(self, mode, *, config=None, full=False):
        self.mode = mode
        self.title = MODES[mode][0]
        self.config = config
        self.full = full
        self.children = []
        self.info = ""
        OUTPUT.mkdir(exist_ok=True)
        self.log = OUTPUT / (mode + ".log")
        self.log.write_bytes(b"")
        self.temp = tempfile.TemporaryDirectory(prefix=PRODUCT["id"] + "-" + mode + "-")
        self.directory = Path(self.temp.name)
        self.ready = self.directory / "ready.json"
        # Never pass live PLC, cloud, broker or hub settings to a demo.
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("FCPLCN_")}
        self.env.update(FCPLCN_SIM_DIR=self.temp.name, FCPLCN_SIM_READY=str(self.ready))

    ## @brief Start a child process under the simulation's private environment.
    def spawn(self, *args):
        with self.log.open("ab") as output:
            child = subprocess.Popen(
                args,
                cwd=ROOT,
                env=self.env,
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        self.children.append(child)
        return child

    ## @brief Build the selected application before launching its virtual devices.
    def build(self, project, script):
        if not (ROOT / project / "node_modules").is_dir():
            raise RuntimeError(f"Установите зависимости командой npm --prefix {project} ci")
        child = self.spawn("npm", "--prefix", project, "run", script)
        try:
            if child.wait():
                raise RuntimeError(f"Ошибка сборки {project}. См. {self.log}")
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                child.wait()
            self.children.remove(child)

    ## @brief Detect a simulation process that exited before its owner.
    def poll(self):
        for child in self.children:
            code = child.poll()
            if code is not None:
                return code
        return None

    ## @brief Poll a readiness condition while checking for early child termination.
    def wait_for(self, check, timeout=40):
        deadline = time.monotonic() + timeout
        while self.poll() is None:
            if check():
                return
            if time.monotonic() >= deadline:
                raise RuntimeError(f"Истекло время запуска. См. {self.log}")
            time.sleep(0.15)
        raise RuntimeError(f"Процесс завершился при запуске. См. {self.log}")

    ## @brief Prepare a loopback browser session for the selected simulation.
    def web(self):
        hub = self.mode == "hub"
        port = local_port(3000 if hub else 4174)
        url = f"http://{HOST}:{port}"
        if hub:
            self.env.update(
                FCPLCN_HUB_PORT=str(port),
                FCPLCN_HUB_HOST=HOST,
                FCPLCN_HUB_DATA_DIR=self.temp.name,
                FCPLCN_HUB_ANNOUNCE="0",
            )
            self.spawn("node", "hub/dist/server/main.js", "--demo")
        else:
            self.env.update(
                FCPLCN_SIM_PORT=str(port), FCPLCN_SIM_STATE_PATH=str(self.directory / "plc.json")
            )
            self.spawn("tools/firmware/preview-base")

        http = build_opener(ProxyHandler({}))

        ## @brief Check whether the local web endpoint is ready to serve requests.
        def online():
            try:
                with http.open(url, timeout=1) as response:
                    return response.status == 200
            except OSError:
                return False

        self.wait_for(online)
        self.info = url + "  ·  admin без пароля"

    ## @brief Start the selected workload and wait for its required services.
    def start(self, progress):
        if self.mode in ("stack", "bench"):
            if not shutil.which("docker"):
                raise RuntimeError("Для этого стенда нужен локальный Docker.")
        if self.mode == "bench":
            self.spawn(
                sys.executable,
                "-u",
                "tools/hub-bench/run.py",
                "--output",
                OUTPUT,
                *([] if self.full else ["--quick"]),
            )
            self.info = "Полный прогон" if self.full else "Короткий прогон"
            return
        if not shutil.which("node"):
            raise RuntimeError("Для симулятора нужен Node.js 24.")
        if self.mode in ("stack", "two-homes") and not shutil.which("openssl"):
            raise RuntimeError("Установите OpenSSL для локального HTTPS.")
        if self.mode == "two-homes" and self.config:
            if not self.config.is_file():
                raise RuntimeError(f"Файл не найден — {self.config}")
            self.env["FCPLCN_SIM_CONFIG"] = str(self.config.resolve())
        if self.mode in ("hub", "two-homes", "stack"):
            with progress.activity("Сборка хаба"):
                self.build("hub", "build:server" if self.mode == "two-homes" else "build")
        if self.mode in ("hub", "plc"):
            with progress.activity("Запуск веб-панели"):
                self.web()
            return
        if self.mode == "stack":
            with progress.activity("Сборка облака"):
                self.build("cloud", "build")
        with progress.activity("Сборка интерфейса Home"):
            self.build("desktop", "build:tiles")
        if self.mode != "home":
            stack = self.mode == "stack"
            with progress.activity(
                "Подключение хаба к облаку" if stack else "Подготовка двух домов"
            ):
                self.spawn("node", HERE / ("stack.mts" if stack else "two-homes.cts"))
                self.wait_for(self.ready.exists, timeout=300 if stack else 45)
                if stack:
                    hub = json.loads(self.ready.read_text())["hub"]
                    self.info = f"Хаб {hub}  ·  admin без пароля"
        with progress.activity("Открываю Home"):
            self.spawn("node", HERE / "home.cts", *(["--preview"] if self.mode == "home" else []))
            self.wait_for((self.directory / "home.ready").exists)
            self.ready.unlink(missing_ok=True)
        if not self.info:
            self.info = "Окно Home открыто"

    ## @brief Stop the simulation and release only the resources created by this session.
    def stop(self):
        for child in reversed(self.children):
            terminate(child, managed=self.mode in ("stack", "bench") and child is self.children[0])
        self.children.clear()
        self.temp.cleanup()
