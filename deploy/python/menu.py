"""Console menu for the FCPLCn installer."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys


ACTIONS = {
    "1": ("Установить", "install"),
    "2": ("Обновить", "update"),
    "3": ("Удалить", "remove"),
}
ACTION_TITLES = {"install": "Установка", "update": "Обновление", "remove": "Удаление"}
ROLES = {
    "1": ("Облако (cloud) · VPS", "cloud"),
    "2": ("Хаб (hub) · локальная сеть", "hub"),
}
PRODUCT_FILE = Path(__file__).resolve().parents[2] / "config/product.json"


def heading(value):
    if sys.stdout.isatty() and os.environ.get("TERM") != "dumb" and "NO_COLOR" not in os.environ:
        return f"\033[1;36m{value}\033[0m"
    return value


def choose(title, choices, prompt, back):
    print(f"\n{heading(title)}")
    for number, (label, _) in choices.items():
        print(f"  {number} — {label}")
    print(f"  0 — {back}\n")
    while True:
        answer = input(f"{prompt} [0]: ").strip() or "0"
        if answer == "0":
            return None
        if answer in choices:
            return choices[answer][1]
        print("Введите номер пункта меню.", file=sys.stderr)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--action", choices=ACTION_TITLES)
    parser.add_argument("installer")
    parser.add_argument("options", nargs=argparse.REMAINDER)
    arguments = parser.parse_args(argv)

    try:
        product = json.loads(PRODUCT_FILE.read_text(encoding="utf-8"))
        title = f"{product['name']} · {product['fullName']}"
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f"Не удалось прочитать {PRODUCT_FILE.name}: {error}", file=sys.stderr)
        return 1

    rule = "─" * (len(title) + 2)
    print(f"\n{heading(f'╭{rule}╮')}\n{heading(f'│ {title} │')}\n{heading(f'╰{rule}╯')}")
    try:
        while True:
            action = arguments.action or choose("Действие", ACTIONS, "Выберите действие", "Выход")
            if action is None:
                return 0
            cancel = "Выход" if arguments.action else "Назад"
            role = choose(ACTION_TITLES[action], ROLES, "Выберите компонент", cancel)
            if role is not None:
                print(flush=True)
                os.execv("/bin/bash", ["bash", arguments.installer, action, role, *arguments.options])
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
