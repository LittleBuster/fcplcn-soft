## @file menu.py
"""Start and supervise interactive FCPLCn simulations from a terminal."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from pathlib import Path
import signal
import sys
import time

from runner import MODES, OUTPUT, PRODUCT, ROOT, Simulation

sys.path.insert(0, str(ROOT / "deploy/python"))
from lib.console_style import paint
from lib.progress import DeploymentProgress
from lib.terminal_menu import choose

PROGRESS = DeploymentProgress(1)


## @brief Keep the active simulation under terminal ownership until the menu exits.
@contextmanager
def session():
    running = {}

    ## @brief Convert an interrupt signal into a controlled shutdown of the current run.
    def interrupt(*_):
        raise KeyboardInterrupt

    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupt)
    try:
        yield running
    finally:
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, signal.SIG_IGN)
        if running:
            with PROGRESS.activity("Остановка симуляций"):
                for sim in reversed(running.values()):
                    sim.stop()


## @brief Start the selected workload and wait for its required services.
def start(running, mode, config, full):
    sim = Simulation(mode, config=config, full=full)
    running[mode] = sim
    sim.start(PROGRESS)
    PROGRESS.note(f"{sim.title}  ·  {sim.info}")
    PROGRESS.note(f"Журнал — {sim.log}")


## @brief Display the available simulation modes and handle the selected action.
def menu(running, config):
    results = {}

    ## @brief Build the choices appropriate for the current simulator state.
    def choices():
        for key, sim in list(running.items()):
            code = sim.poll()
            if code is not None:
                sim.stop()
                del running[key]
                if code:
                    results[key] = f"Ошибка · см. {sim.log.name}"
                elif key == "bench":
                    results[key] = "Готово · отчёт в tools/simulator/.artifacts"
        options = {}
        for index, (key, (name, detail)) in enumerate(MODES.items(), 1):
            if key in running:
                name, detail = f"● {name}  ·  Остановить", running[key].info
            elif key in results:
                name = f"{name}  ·  {results[key]}"
            options[str(index)] = (name, detail, key)
        return options

    while True:
        mode = choose(
            PRODUCT["name"] + "  /  Симулятор",
            choices,
            "Выберите стенд",
            "Остановить всё и выйти",
            "Завершить только запущенные из этого меню процессы",
        )
        if mode is None:
            return 0
        if mode in running:
            with PROGRESS.activity("Остановка · " + MODES[mode][0]):
                running[mode].stop()
                del running[mode]
            continue
        full = False
        if mode == "bench":
            full = choose(
                "Нагрузочный стенд",
                {
                    "1": ("Короткий прогон", "Проверка потоков и записи", False),
                    "2": ("Полный прогон", "Замер нагрузки с записью архива", True),
                },
                "Выберите режим",
                "Назад",
                "Вернуться к списку стендов",
            )
            if full is None:
                continue
        results.pop(mode, None)
        try:
            start(running, mode, config, full)
        except (RuntimeError, ValueError, OSError) as exc:
            if mode in running:
                running.pop(mode).stop()
            print(paint(str(exc), "error", sys.stderr), file=sys.stderr)


## @brief Start and supervise interactive FCPLCn simulations from a terminal.
def main():
    parser = argparse.ArgumentParser(
        prog="./simulate.sh", description="Без аргументов откроется меню симуляций."
    )
    parser.add_argument("mode", choices=MODES, nargs="?", help="запустить один стенд до Ctrl+C")
    parser.add_argument("--config", type=Path, help="конфигурация двух домов в JSON")
    parser.add_argument("--full", action="store_true", help="полный прогон нагрузочного стенда")
    args = parser.parse_args()
    if args.full and args.mode != "bench":
        parser.error("--full применяется с bench")
    if args.config and args.mode not in (None, "two-homes"):
        parser.error("--config применяется с two-homes")
    try:
        with session() as running:
            if not args.mode:
                return menu(running, args.config)
            start(running, args.mode, args.config, args.full)
            sim = running[args.mode]
            PROGRESS.note("Для остановки нажмите Ctrl+C.")
            while (code := sim.poll()) is None:
                time.sleep(0.3)
            if code:
                raise RuntimeError(f"Стенд завершился с ошибкой. См. {sim.log}")
            if args.mode == "bench":
                PROGRESS.note(f"Отчёт — {OUTPUT}")
            return 0
    except (KeyboardInterrupt, EOFError):
        return 0
    except (OSError, RuntimeError, ValueError) as exc:
        print(paint(str(exc), "error", sys.stderr), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
