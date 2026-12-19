"""Console menu for the FCPLCn installer."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

from lib.terminal_menu import choose

ACTIONS = {
    "1": ("Установить", "Подготовить систему и запустить FCPLCn", "install"),
    "2": ("Обновить", "Новая версия с резервной копией настроек и данных", "update"),
    "3": ("Удалить", "Убрать контейнеры, сохранив настройки и базы", "remove"),
    "4": ("Прошивка ПЛК", "Инструменты ESP-IDF, сборка и запись по USB", "firmware"),
    "5": ("Восстановить хаб из ZIP", "Проверить копию и перенести данные на установленный хаб", "restore-zip"),
}
ACTION_TITLES = {"install": "Установка", "update": "Обновление", "remove": "Удаление", "firmware": "Прошивка ПЛК"}
ROLES = {
    "1": ("Облако (cloud)", "Удалённое управление домом через VPS", "cloud"),
    "2": ("Хаб (hub)", "Управление ПЛК в домашней сети", "hub"),
}
FIRMWARE_ACTIONS = {
    "1": ("Установить инструменты ПЛК", "ESP-IDF, компилятор и средства записи по USB", "tools"),
    "2": ("Собрать прошивку", "Универсальная сборка или выбранная модель платы", "build"),
    "3": ("Прошить контроллер по USB", "Готовый образ и автоматический поиск порта", "flash"),
}
PRODUCT_FILE = Path(__file__).resolve().parents[2] / "config/product.json"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--action", choices=ACTION_TITLES)
    parser.add_argument("installer")
    parser.add_argument("options", nargs=argparse.REMAINDER)
    arguments = parser.parse_args(argv)

    try:
        product = json.loads(PRODUCT_FILE.read_text(encoding="utf-8"))
        title = f"{product['name']}  /  {product['fullName']}"
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f"Не удалось прочитать {PRODUCT_FILE.name}: {error}", file=sys.stderr)
        return 1

    try:
        while True:
            action = arguments.action or choose(title, ACTIONS, "Выберите действие", "Выход", "Завершить работу")
            if action is None:
                return 0
            if action == "restore-zip":
                print(flush=True)
                os.execv("/bin/bash", ["bash", arguments.installer, action, "hub", *arguments.options])
            back = ("Выход", "Завершить работу") if arguments.action else ("Назад", "Вернуться к выбору действия")
            choices, prompt = (
                (FIRMWARE_ACTIONS, "Выберите действие ПЛК")
                if action == "firmware" else (ROLES, "Выберите компонент")
            )
            selection = choose(f"{ACTION_TITLES[action]}  /  {product['name']}", choices, prompt, *back)
            if selection is not None:
                print(flush=True)
                os.execv("/bin/bash", ["bash", arguments.installer, action, selection, *arguments.options])
            if arguments.action:
                return 0
    except EOFError:
        print("\nОперация отменена.")
        return 0
    except KeyboardInterrupt:
        print("\nОперация прервана.")
        return 130
    except OSError as error:
        print(f"Не удалось открыть установщик: {error.strerror}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
