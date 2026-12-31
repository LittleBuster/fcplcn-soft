## @file firmware.py
"""Prepare the FCPLCn firmware tools, build a board profile or flash it over USB."""

from __future__ import annotations

import argparse
from pathlib import Path
import sys

from lib.common import DeploymentError


SOURCE = Path(__file__).resolve().parents[2]


## @brief Dispatch tool setup, profile builds and USB writes with CLI exit codes.
def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("tools", help="Установить ESP-IDF и инструменты прошивки.")
    build = commands.add_parser("build", help="Собрать прошивку ПЛК.")
    build.add_argument("--profile", metavar="МОДЕЛЬ", help="Идентификатор платы или universal.")
    flash = commands.add_parser("flash", help="Записать готовый образ по USB.")
    flash.add_argument("--profile", metavar="МОДЕЛЬ", help="Идентификатор платы или universal.")
    flash.add_argument("--port", metavar="ПОРТ", help="Явно выбрать последовательный порт.")
    flash.add_argument(
        "--baud", type=int, metavar="БОД", help="Скорость прошивки (115200–2000000)."
    )
    flash.add_argument(
        "--yes", action="store_true", help="Разрешить запись на указанный контроллер."
    )
    arguments = parser.parse_args(argv)

    try:
        if arguments.action == "tools":
            from lib.firmware_tools import install_tools

            install_tools(SOURCE)
        else:
            from lib.firmware_operations import build_firmware, flash_firmware

            if arguments.action == "build":
                build_firmware(SOURCE, arguments.profile)
            else:
                flash_firmware(
                    SOURCE, arguments.profile, arguments.port, arguments.yes, arguments.baud
                )
    except EOFError:
        print("\nОперация отменена.", file=sys.stderr)
        return 130
    except KeyboardInterrupt:
        print("\nОперация прервана.", file=sys.stderr)
        return 130
    except DeploymentError as error:
        print(f"FCPLCn: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
