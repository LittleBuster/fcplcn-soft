## @file stack.py
"""One private set of disposable Docker services for the benchmark."""

import ipaddress
import json
import os
from pathlib import Path
import platform
import secrets
import shutil
import subprocess
import tempfile
import time
from contextlib import contextmanager

from hub import ARCHIVE, Hub

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PRODUCT = json.loads((ROOT / "config/product.json").read_text())
BROKER = "eclipse-mosquitto:2.0.23"
DATABASE = "postgres:18.7-alpine"
MEDIA = "bluenviron/mediamtx:1.22.1"
BROWSER = PRODUCT["id"] + "-bench-browser:local"
HUB = PRODUCT["id"] + "-bench-hub:local"


## @brief Execute a Docker command for this temporary benchmark environment.
def docker(*args, timeout=60, check=True, stdin=None):
    try:
        ret = subprocess.run(
            ["docker", *args], input=stdin, capture_output=True, text=True, timeout=timeout
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"Docker не ответил вовремя ({args[0]})") from None
    if check and ret.returncode:
        # Never pass the command line or environment to the exporter.
        raise RuntimeError(f"Docker ({args[0]}) — {ret.stderr.strip()[:500]}")
    return ret.stdout.strip()


## @brief Prepare the images and local files needed by the disposable stack.
def prepare(args):
    if not shutil.which("docker"):
        raise RuntimeError("Установите и запустите Docker")
    host = os.getenv("DOCKER_HOST")
    if not host or os.getenv("DOCKER_CONTEXT"):
        host = docker("context", "inspect", "-f", "{{.Endpoints.docker.Host}}")
    if not host.startswith("unix://"):
        raise RuntimeError("Запустите тест с локальным Docker на компьютере хаба")
    if docker("info", "-f", "{{.CgroupVersion}}") != "2":
        raise RuntimeError("Для замеров нужен Docker с cgroup v2")
    if args.host_browser and not shutil.which("node"):
        raise RuntimeError("Для --host-browser нужен Node.js с Playwright")
    if not args.hub_image:
        print(f"  › Собираю {HUB}", flush=True)
        if subprocess.call(
            ["docker", "build", "-q", "-t", HUB, "-f", ROOT / "hub/deploy/Dockerfile", ROOT]
        ):
            raise RuntimeError(f"Не собран образ {HUB}")
    if not args.host_browser:
        print(f"  › Собираю {BROWSER}", flush=True)
        with (HERE / "Browser.Dockerfile").open("rb") as recipe:
            if subprocess.call(["docker", "build", "-q", "-t", BROWSER, "-"], stdin=recipe):
                raise RuntimeError("Не собран образ Chromium")
    for image in [BROKER, DATABASE, MEDIA] + ([args.hub_image] if args.hub_image else []):
        if not docker("image", "inspect", "-f", "{{.Id}}", image, check=False):
            print(f"  › Загружаю {image}", flush=True)
            docker("pull", image, timeout=1200)
    return docker("image", "inspect", "-f", "{{.Id}}", args.hub_image or HUB)


## @brief Collect host characteristics that affect benchmark interpretation.
def machine():
    cpu = platform.machine()
    if platform.system() == "Darwin":
        cpu = subprocess.check_output(
            ["sysctl", "-n", "machdep.cpu.brand_string"], text=True
        ).strip()
    elif Path("/proc/cpuinfo").exists():
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                cpu = line.partition(":")[2].strip()
                break
    cores, memory = docker("info", "-f", "{{.NCPU}} {{.MemTotal}}").split()
    return dict(
        os=platform.system(),
        arch=platform.machine(),
        processor=cpu,
        logical_cpus=os.cpu_count(),
        docker_cpus=int(cores),
        docker_ram_mib=round(int(memory) / 2**20),
    )


## @brief Own the resources allocated for a single disposable benchmark run.
class Stack:
    def __init__(self, work):
        self.work = work
        self.prefix = PRODUCT["id"] + "-bench-" + secrets.token_hex(6)
        self.names = {}
        self.browser = None

    ## @brief Start the selected workload and wait for its required services.
    def start(self, key, image, flags=(), command=(), env=None):
        name = self.prefix + "-" + key
        self.names[key] = name
        # A killed SSH client or parent process must not leave the recorder
        # writing indefinitely. Normal exits stop everything immediately.
        if key in ("hub", "publisher", "plc", "monitor"):
            command = ("timeout", "-k", "10s", "30m", *command)
        variables = [item for k, v in (env or {}).items() for item in ("-e", f"{k}={v}")]
        docker(
            "run",
            "-d",
            "--init",
            "--rm",
            "--name",
            name,
            "--network",
            self.prefix,
            "--network-alias",
            key,
            "--label",
            "bench=" + self.prefix,
            "--cgroupns=private",
            "--log-driver=json-file",
            "--log-opt",
            "max-size=2m",
            "--log-opt",
            "max-file=1",
            *flags,
            *variables,
            image,
            *command,
        )

    ## @brief Check whether the named test service is still alive.
    def running(self, key):
        return docker("inspect", "-f", "{{.State.Running}}", self.names[key], check=False) == "true"

    ## @brief Launch the benchmark services and wait for application readiness.
    def boot(self, image, args):
        # Bind only generated configuration and helper scripts, never a project
        # directory, a production configuration file or an existing archive.
        scripts = self.work / "inputs"
        scripts.mkdir()
        scripts.chmod(0o755)
        for file in ("monitor.cts", "plc.cts", "publish.sh"):
            shutil.copyfile(HERE / file, scripts / file)
        (scripts / "product.json").write_text(json.dumps(PRODUCT))
        (scripts / "broker.conf").write_text("listener 1883 0.0.0.0\nallow_anonymous true\n")
        for file in scripts.iterdir():
            file.chmod(0o644)
        self.mount = ("--mount", f"type=bind,src={scripts},dst=/bench,readonly")
        password = secrets.token_hex(24)
        self.start("db", DATABASE, env=dict(POSTGRES_PASSWORD=password, POSTGRES_DB="hub"))
        self.start("broker", BROKER, self.mount, ("mosquitto", "-c", "/bench/broker.conf"))
        self.start(
            "media",
            MEDIA,
            env=dict(
                MTX_RTSPTRANSPORTS="tcp", MTX_HLS="no", MTX_WEBRTC="no", MTX_RTMP="no", MTX_SRT="no"
            ),
        )
        media = docker(
            "inspect",
            "-f",
            "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
            self.names["media"],
        )
        if not ipaddress.IPv4Address(media).is_private:
            raise RuntimeError("Для имитатора камер требуется частная сеть Docker")
        self.start("publisher", image, self.mount, ("sh", "/bench/publish.sh"))
        for _ in range(60):
            if "accepting connections" in docker(
                "exec",
                self.names["db"],
                "pg_isready",
                "-h",
                "127.0.0.1",
                "-U",
                "postgres",
                check=False,
            ):
                break
            time.sleep(1)
        else:
            raise RuntimeError("PostgreSQL не запустился")
        extra = []
        if args.disk:
            # Owned by this invocation, below a private TemporaryDirectory.
            archive = self.work / "recordings"
            archive.mkdir()
            if os.getuid() == 0:
                os.chown(archive, 1000, 1000)
            elif platform.system() == "Linux":
                extra += ["--user", f"{os.getuid()}:{os.getgid()}"]
            extra += ["--mount", f"type=bind,src={archive},dst={ARCHIVE}"]
        self.start(
            "hub",
            image,
            ["-p", "127.0.0.1::3000", *extra],
            ("node", "dist/server/main.js"),
            env=dict(
                FCPLCN_HUB_MODE="mqtt",
                FCPLCN_HUB_ANNOUNCE="0",
                FCPLCN_HUB_DATA_DIR="/tmp/bench-data",
                FCPLCN_HUB_DATABASE_URL=f"postgresql://postgres:{password}@db:5432/hub",
                FCPLCN_HUB_MQTT_URL="mqtt://broker:1883",
                FCPLCN_HUB_RECORDINGS_DIR=ARCHIVE,
            ),
        )
        address = docker("port", self.names["hub"], "3000/tcp")
        if not address.startswith("127.0.0.1:"):
            raise RuntimeError("Тестовый порт должен быть доступен только локально")
        self.hub = Hub(int(address.split(":")[1]), media)
        self.check_disk(9 if args.quick else 24)
        self.hub.initialize()
        self.start(
            "plc",
            image,
            self.mount,
            ("node", "/bench/plc.cts"),
            dict(NODE_PATH="/app/hub/node_modules"),
        )
        print("  › Готовлю 4K и HD, жду подключения ПЛК и потоков RTSP", flush=True)
        deadline = time.monotonic() + 300
        bitrates = {}
        while time.monotonic() < deadline:
            for key in ("publisher", "plc", "media", "broker"):
                if not self.running(key):
                    raise RuntimeError(f"Остановился генератор или сервис {key}")
            logs = docker("logs", self.names["publisher"])
            for line in logs.splitlines():
                if not line.startswith(("main ", "sub ")):
                    continue
                key, codec, resolution, rate, *_ = line.split()
                if key not in bitrates:
                    bitrates[key] = int(rate)
                    print(
                        f"  › {codec.upper()} {resolution} · {int(rate) / 1e6:.2f} Мбит/с",
                        flush=True,
                    )
            if "PUBLISHERS_READY" in logs:
                return bitrates
            time.sleep(1)
        raise RuntimeError("Камеры не запустились за 5 минут")

    ## @brief Confirm sufficient space for the requested recording interval.
    def check_disk(self, needed):
        free = docker("exec", self.names["hub"], "df", "-Pk", ARCHIVE)
        if int(free.splitlines()[-1].split()[3]) * 1024 < needed * 2**30:
            raise RuntimeError(f"В хранилище теста требуется {needed} ГиБ свободного места")

    ## @brief Start the selected browser monitor for the camera workload.
    def monitor(self, native):
        if native:
            env = dict(os.environ, NODE_PATH=str(ROOT / "hub/node_modules"))
            with (self.work / "browser.log").open("w") as log:
                self.browser = subprocess.Popen(
                    ["node", HERE / "monitor.cts", f"http://127.0.0.1:{self.hub.port}"],
                    stdout=log,
                    env=env,
                )
        else:
            self.start(
                "monitor",
                BROWSER,
                [*self.mount, "--shm-size=512m"],
                ("node", "/bench/monitor.cts", "http://hub:3000"),
            )

    ## @brief Read the service events associated with the active measurement.
    def events(self):
        if self.browser:
            raw = (self.work / "browser.log").read_text()
            if self.browser.poll() is not None and '"fatal"' not in raw:
                raise RuntimeError("Остановился локальный Chromium. Проверьте установку Playwright")
        else:
            if not self.running("monitor"):
                raise RuntimeError(
                    "Остановился контейнер Chromium. Проверьте доступную память Docker"
                )
            raw = docker("logs", self.names["monitor"])
        return [
            json.loads(line)
            for line in raw.splitlines()
            if line.endswith("}") and line.startswith("{")
        ]

    ## @brief Release owned processes and streams after a run or failure.
    def close(self):
        if self.browser and self.browser.poll() is None:
            self.browser.terminate()
            try:
                self.browser.wait(timeout=7)
            except subprocess.TimeoutExpired:
                self.browser.kill()
                self.browser.wait()
        # Restrict cleanup to the unguessable run identifier, even on Ctrl+C.
        ids = docker("ps", "-aq", "--filter", "label=bench=" + self.prefix).split()
        if ids:
            docker("stop", "-t", "5", *ids, check=False)
        docker("network", "rm", self.prefix, check=False)
        if docker("ps", "-aq", "--filter", "label=bench=" + self.prefix):
            raise RuntimeError("Проверьте остановку тестовых контейнеров " + self.prefix)


## @brief Allocate a temporary working directory and clean it up after the run.
@contextmanager
def sandbox(disk):
    with tempfile.TemporaryDirectory(prefix="fcplcn-test-", dir=disk) as work:
        stack = Stack(Path(work).resolve())
        docker("network", "create", stack.prefix)
        try:
            yield stack
        finally:
            stack.close()
