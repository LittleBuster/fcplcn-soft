#!/usr/bin/env python3
## @file run.py
"""Measure a disposable hub, its real camera monitor and 100 MQTT devices."""

import argparse
import datetime
from pathlib import Path
import signal
import sys
import tempfile
import time

from hub import PROBE, archive_rows, healthy, valid_archive
from metrics import Metrics
from stack import PRODUCT, docker, machine, prepare, sandbox

DEFAULT_MAX_DROP_PCT = 5.0


## @brief Display one progress message in the foreground terminal.
def say(text):
    print("\n" + text, flush=True)


## @brief Read the current browser and camera measurements into the run record.
def read_browser(stack, result):
    events = stack.events()
    for event in events:
        if event["event"] == "fatal":
            raise RuntimeError("Ошибка Chromium на этапе " + event["stage"])
        if event["event"] == "browser":
            result["meta"]["chromium"] = event["version"]
    result["browser"] = [
        dict(
            t=round(e["ts"] / 1000 - result["meta"]["epoch"], 3),
            **{k: v for k, v in e.items() if k not in ("event", "ts")},
        )
        for e in events
        if e["event"] == "sample"
    ]
    return any(e["event"] == "monitor-ready" for e in events)


## @brief Collect samples across the configured idle, playback and recording phases.
def measure(stack, result, args):
    hub = stack.hub
    for _ in range(40):
        if healthy(hub.status(), 0):
            break
        time.sleep(1)
    else:
        raise RuntimeError("Не все 100 устройств передают данные")
    services = {key: stack.names[key] for key in ("hub", "db", "broker")}
    with Metrics(services) as metrics:
        result["meta"]["epoch"] = time.time()
        begin = time.monotonic()

        ## @brief Return the monotonic duration since measurement began.
        def elapsed():
            return round(time.monotonic() - begin, 3)

        ## @brief Record a named transition in the benchmark timeline.
        def mark(label):
            result["events"][label] = elapsed()

        ## @brief Run a bounded measurement phase after any required readiness check.
        def stage(name, seconds, wait=None):
            mark(name)
            start = time.monotonic()
            for step in range(1, seconds // 3 + 1):
                time.sleep(max(0, start + step * 3 - time.monotonic()))
                row = dict(t=elapsed(), phase=name, **metrics.sample())
                result["hub"].append(row)
                if wait or step % 2 == 1 or step * 3 == seconds:
                    status = dict(t=elapsed(), phase=name, **hub.status())
                    result["status"].append(status)
                if step % 10 == 0:
                    stack.check_disk(6)
                    if not stack.running("publisher"):
                        raise RuntimeError("Остановился генератор камер")
                    if name == "joint":
                        read_browser(stack, result)
                if step % 5 == 0 or step == 1 or step * 3 == seconds:
                    progress = int(20 * step * 3 / seconds)
                    print(
                        "  "
                        + "█" * progress
                        + "░" * (20 - progress)
                        + f"  {step * 3:3d}/{seconds} с   CPU {row['cpu']:.1f}%   "
                        + f"RAM {row['ws']:.0f} МиБ   Запись {status['recording']}/16",
                        flush=True,
                    )
                if wait and wait():
                    return
            if wait:
                raise RuntimeError("Не удалось запустить все потоки на этапе " + name)

        say("②  10 ПЛК и 100 устройств без записи")
        stage("devices", 9 if args.quick else 30)
        say("③  Включаю 16 камер 4K по 12 Мбит/с")
        mark("record_start")
        hub.recording(True)
        stage("startup", 60, lambda: healthy(result["status"][-1], 16))
        stage("recording", 12 if args.quick else 132)
        say("④  Открываю монитор 3×3 в Chromium и жду загрузки миниатюр")
        stack.monitor(args.host_browser)
        stage("opening", 75, lambda: read_browser(stack, result))
        stage("warmup", 30)
        say("⑤  Запись 4K и просмотр девяти HD-потоков")
        # Leave time for the last camera's second five-minute segment to close.
        remaining = 615 - (elapsed() - result["events"]["record_start"])
        duration = 24 if args.quick else max(375, 3 * (int(remaining / 3) + 1))
        stage("joint", duration)
        mark("end")
        read_browser(stack, result)

    say("⑥  Закрываю файлы и проверяю каждый фрагмент через FFprobe")
    hub.recording(False)
    output = docker("exec", "-i", stack.names["hub"], "node", "-", stdin=PROBE, timeout=600)
    result["clips"] = archive_rows(output, hub.ids)


## @brief Reject results that lack the required phases or reliable source data.
def check_run(result):
    issues = []
    quick = result["meta"]["quick"]
    if not valid_archive(result["clips"], quick):
        issues.append("Не все камеры сохранили ожидаемые фрагменты 4K")
    if any(
        not healthy(s, 0 if s["phase"] == "devices" else 16)
        for s in result["status"]
        if s["phase"] != "startup"
    ):
        issues.append("Были ошибки записи или устаревшие состояния ПЛК")
    rows = [r for r in result["hub"] if r["phase"] == "joint"]
    if not rows or any(r["nb"] != 25 for r in rows):
        issues.append("Число процессов FFmpeg отличалось от 25")
    browser = joint_samples(result)
    duration = result["events"]["end"] - result["events"]["joint"]
    if not browser or sum(r["dt"] for r in browser) < duration - 11:
        issues.append("Недостаточно замеров браузера")
    if any(
        r["playing"] != 9
        or r["hd"] != 9
        or r["advancing"] != 9
        or not r["fullscreen"]
        or r["failedRequests"]
        or r["streamStarts"] != 9
        for r in browser
    ):
        issues.append("Проверьте воспроизведение HD и ошибки запросов монитора")
    limit = result["meta"].get("max_drop_pct", DEFAULT_MAX_DROP_PCT)
    if any(
        not 0 <= r["dropped"] < r["frames"] or 100 * r["dropped"] > limit * r["frames"]
        for r in browser
    ):
        issues.append(f"Есть интервалы без показанных кадров или с потерями выше {limit:g}%")
    return issues


## @brief Match browser observations with the corresponding service measurements.
def joint_samples(result):
    begin = result["events"].get("joint", float("inf"))
    end = result["events"].get("end", float("inf"))
    return [r for r in result["browser"] if begin <= r["t"] - r["dt"] and r["t"] <= end]


## @brief Execute one isolated benchmark and collect the report before teardown.
def run(args):
    from report import export

    args.output.mkdir(parents=True, exist_ok=True)
    # Fail before a long recording run if the destination isn't writable.
    with tempfile.TemporaryFile(dir=args.output):
        pass
    tag = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    result = dict(
        meta=dict(
            format=1,
            product=PRODUCT["name"],
            utc=tag,
            quick=args.quick,
            max_drop_pct=args.max_drop_pct,
            disk="bind" if args.disk else "docker",
            browser="host" if args.host_browser else "docker",
        ),
        events={},
        hub=[],
        browser=[],
        status=[],
        clips=[],
        issues=[],
    )
    say(
        "①  "
        + PRODUCT["name"]
        + " · Подготовка изолированного теста "
        + ("(короткая проверка)" if args.quick else "(два фрагмента на камеру)")
    )
    image = prepare(args)
    result["meta"].update(machine(), hub_image=image)
    print(
        f"  › {result['meta']['processor']} · Docker {result['meta']['docker_cpus']} CPU"
        f" · {result['meta']['docker_ram_mib']} МиБ",
        flush=True,
    )
    print("  › 100% CPU соответствует одному логическому ядру", flush=True)
    with sandbox(args.disk) as stack:
        try:
            result["meta"]["bitrates_bps"] = stack.boot(image, args)
            measure(stack, result, args)
            result["issues"] = check_run(result)
        except (KeyboardInterrupt, Exception):
            result["issues"].append("Запуск прерван. Замеры неполные")
            raise
        finally:
            if result["hub"]:
                archive = export(result, args.output, joint_samples(result))
                summary = result["summary"]
                for name, title, memory in (("joint", "Хаб", "ws"), ("browser", "Chromium", "rss")):
                    if name in summary:
                        stats = summary[name]
                        print(
                            f"  {title} в среднем   CPU {stats['cpu']:.1f}% одного ядра"
                            f"   RAM {stats[memory]:.0f} МиБ"
                        )
                say("  Графики → " + str(archive.with_suffix(".html")))
                say("  ZIP с замерами → " + str(archive))
    if result["issues"]:
        say("⚠  " + "\n   ".join(result["issues"]))
        return 1
    say(
        "✓  Проверка пройдена"
        + (". Для проверки пятиминутных файлов запустите без --quick" if args.quick else "")
    )
    return 0


## @brief Measure a disposable hub, its real camera monitor and 100 MQTT devices.
def main():
    parser = argparse.ArgumentParser(
        description="Нагрузочный тест хаба. Нужен локальный Docker с Linux-контейнерами."
    )
    parser.add_argument(
        "--quick", action="store_true", help="короткая проверка без смены фрагментов"
    )
    parser.add_argument(
        "--max-drop-pct",
        type=float,
        default=DEFAULT_MAX_DROP_PCT,
        help="допустимая доля пропущенных кадров за интервал в процентах (по умолчанию 5)",
    )
    parser.add_argument(
        "--disk", type=Path, help="родительская папка на диске для временных записей"
    )
    parser.add_argument("--output", type=Path, default=Path.cwd(), help="куда положить ZIP и HTML")
    parser.add_argument(
        "--host-browser", action="store_true", help="локальный Chromium Playwright вместо Docker"
    )
    parser.add_argument("--hub-image", help="готовый образ хаба вместо сборки из репозитория")
    args = parser.parse_args()
    if not 0 <= args.max_drop_pct < 100:
        parser.error("--max-drop-pct должен быть от 0 до 100, не включая 100")
    args.output = args.output.resolve()
    if args.disk:
        args.disk = args.disk.resolve()
        if not args.disk.is_dir() or "," in str(args.disk):
            parser.error("--disk должен указывать на существующий каталог без запятых")

    ## @brief Convert an interrupt signal into a controlled shutdown of the current run.
    def interrupt(*_):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    try:
        return run(args)
    except KeyboardInterrupt:
        print("Тест остановлен", file=sys.stderr)
        return 130
    except (RuntimeError, OSError, ValueError, KeyError) as error:
        print(f"Ошибка теста — {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
