#!/usr/bin/env python3
## @file usb-cli.py
"""FCPLCn USB CLI maintenance utility. Requires pyserial and a free serial port."""

import argparse
import base64
import getpass
import hashlib
import json
import os
from pathlib import Path
import sys
import time
import warnings
import zlib

try:
    import serial
except ImportError:
    sys.exit("Установите pyserial командой python3 -m pip install pyserial")

PROMPT = b"FCPLCn# "
BACKUP_LIMIT = 32768
WARNINGS = {
    "backup": "Копия содержит открытые пароли сетей и данные для проверки пароля ПЛК.",
    "restore": "Копия заменит настройки и может изменить учётную запись. ПЛК перезагрузится.",
    "ota": "ПЛК запишет приложение в резервный раздел и перезагрузится.",
    "factory-reset": "Все настройки, включая сеть и учётную запись ПЛК, будут сброшены.",
    "reboot": "ПЛК перезагрузится. Выходы могут временно отключиться.",
}


class Console:
    """Never include raw serial input, passwords or backup data in exceptions."""

    def __init__(self, port):
        self.port = port

    ## @brief Write one command line to the active serial connection.
    def send(self, line):
        self.port.write(line + b"\r")

    ## @brief Collect the serial response until the expected prompt or timeout.
    def read(self, marker, timeout=15):
        deadline = time.monotonic() + timeout
        line = bytearray()
        while time.monotonic() < deadline:
            byte = self.port.read(1)
            if not byte:
                continue
            if byte == b"\n":
                text = bytes(line).rstrip(b"\r")
                if text.startswith(b"ERR "):
                    raise RuntimeError(text[4:].decode("utf-8", "replace"))
                if text == marker or text.startswith(marker + b" "):
                    return text
                line.clear()
            else:
                line += byte
                if len(line) > 2048:
                    raise RuntimeError("Слишком длинная строка от ПЛК")
                if (
                    line.endswith(PROMPT)
                    or line.endswith(b"login: ")
                    or line.endswith(b"Password: ")
                ):
                    if line.endswith(marker):
                        return marker
                    raise RuntimeError(
                        "ПЛК отклонил вход или команду. Проверьте сеанс и версию прошивки."
                    )
        raise RuntimeError("ПЛК не ответил вовремя. Проверьте USB-порт и состояние ПЛК.")

    ## @brief Complete the console login dialogue with the provided account.
    def login(self, username, password):
        # Clear any stale, partially typed input before sending the first Enter.
        self.send(b"\x04")
        self.read(b"login: ")
        self.send(username)
        self.read(b"Password: ")
        self.send(password)
        self.read(PROMPT)

    ## @brief Handle the confirmation step for a maintenance operation.
    def confirm(self, action, command):
        self.send(command.encode("ascii"))
        word = action.upper().encode("ascii")
        if self.read(b"CONFIRM") != b"CONFIRM " + word:
            raise RuntimeError("Команда подтверждения не совпала")
        self.send(word)

    ## @brief Receive a portable PLC backup and write it to the supplied path.
    def backup(self, path):
        self.confirm("backup", "backup")
        _, total, crc = self.read(b"BACKUP").split()
        size = int(total)
        if not 0 < size <= BACKUP_LIMIT:
            raise RuntimeError("Недопустимый размер копии")
        data = bytearray()
        while len(data) < size:
            block = base64.b64decode(self.read(b"DATA")[5:], validate=True)
            if not block or len(data) + len(block) > size:
                raise RuntimeError("Неверная длина фрагмента копии")
            data.extend(block)
        if self.read(b"OK") != b"OK backup" or zlib.crc32(data) != int(crc):
            raise RuntimeError("Ошибка проверки копии. Файл не создан.")
        check_document(data)
        # Never replace an existing file or follow a pre-existing symlink.
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
        except BaseException:
            path.unlink(missing_ok=True)
            raise

    ## @brief Transfer a payload in bounded chunks for the requested maintenance action.
    def upload(self, action, data):
        digest = hashlib.sha256(data).hexdigest() if action == "ota" else zlib.crc32(data)
        self.confirm(action, f"{action} {len(data)} {digest}")
        chunk = int(self.read(b"READY").split()[1])
        if not 288 <= chunk <= 750:
            raise RuntimeError("ПЛК запросил неподдерживаемый размер фрагмента")
        progress = -1
        for offset in range(0, len(data), chunk):
            end = min(offset + chunk, len(data))
            self.send(base64.b64encode(data[offset:end]))
            if end == len(data):
                self.expect_restart()
            elif self.read(b"ACK") != f"ACK {end}".encode("ascii"):
                raise RuntimeError("ПЛК подтвердил другой объём данных")
            percent = end * 100 // len(data)
            if percent != progress:
                print(f"\rПередано {percent:3} %", end="", flush=True, file=sys.stderr)
                progress = percent
        print(file=sys.stderr)

    ## @brief Wait for the restart indication following a successful maintenance operation.
    def expect_restart(self):
        if self.read(b"OK", timeout=60) != b"OK reboot":
            raise RuntimeError("ПЛК не подтвердил перезагрузку")


## @brief Verify that the command reference describes the available USB CLI operations.
def check_document(data):
    if not isinstance(json.loads(data.decode("utf-8")), dict):
        raise RuntimeError("Ожидается резервная копия ПЛК в формате JSON")


## @brief Read the CLI account information without including secrets in console diagnostics.
def credentials(args):
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        password = getpass.getpass("Пароль ПЛК (как в веб-интерфейсе) — ").encode("utf-8")
    username = args.user.encode("utf-8")
    if not 1 <= len(username) <= 64 or len(password) > 128:
        raise RuntimeError("Проверьте длину логина и пароля")
    if any(b < 32 or b == 127 for b in username + password):
        raise RuntimeError("USB-консоль не принимает управляющие символы в логине и пароле")
    return username, password


## @brief FCPLCn USB CLI maintenance utility. Requires pyserial and a free serial port.
def main():
    parser = argparse.ArgumentParser(description="Сервисные команды FCPLCn через USB")
    parser.add_argument("--port", required=True, help="например /dev/cu.usbmodem11101 или COM4")
    parser.add_argument("--user", default="admin", help="логин веб-интерфейса ПЛК")
    commands = parser.add_subparsers(dest="action", required=True)
    for action, description in WARNINGS.items():
        cmd = commands.add_parser(action, help=description)
        if action in ("restore", "backup", "ota"):
            cmd.add_argument(
                "file",
                type=Path,
                help="FCPLCn.bin (приложение)" if action == "ota" else "Копия JSON",
            )
    commands.add_parser("sync-time", help="Установить время ПЛК по часам компьютера")
    args = parser.parse_args()
    action = args.action
    if action == "backup" and args.file.exists():
        raise RuntimeError("Файл уже существует. Выберите новое имя.")
    if action in ("ota", "restore"):
        limit = 0x600000 if action == "ota" else BACKUP_LIMIT
        with args.file.open("rb") as source:
            data = source.read(limit + 1)
        if not 0 < len(data) <= limit:
            raise RuntimeError("Недопустимый размер файла")
        if action == "restore":
            check_document(data)
        elif args.file.name.lower().endswith("-full.bin"):
            raise RuntimeError(
                "Для OTA нужен бинарник приложения. Полный образ записывают флешером."
            )
    if action in WARNINGS:
        print(WARNINGS[action])
        if input(f"Введите {action.upper()} для подтверждения — ") != action.upper():
            raise RuntimeError("Отменено")
    username, password = credentials(args)
    with serial.Serial(
        port=None, baudrate=115200, timeout=0.1, write_timeout=5, exclusive=True
    ) as port:
        # On macOS, lowering DTR before RTS can reset the built-in ESP32-S3 USB
        # bridge on open. Leave both lines at the callout driver's initial levels.
        if sys.platform != "darwin":
            port.dtr = port.rts = False
        port.port = args.port
        port.open()
        port.reset_input_buffer()
        cli = Console(port)
        try:
            cli.login(username, password)
            del password
            if action == "sync-time":
                cli.send(f"clock set unix {int(time.time())}".encode("ascii"))
                if cli.read(b"OK") != b"OK clock":
                    raise RuntimeError("ПЛК не подтвердил время")
            elif action == "backup":
                cli.backup(args.file)
            elif action in ("ota", "restore"):
                cli.upload(action, data)
            else:
                cli.confirm(action, action)
                cli.expect_restart()
            if action in ("backup", "sync-time"):
                cli.read(PROMPT)
                cli.send(b"logout")
                cli.read("Сеанс завершён.".encode("utf-8"))
        except BaseException:
            # Ctrl+D cancels partial input and logs out, including during an upload.
            try:
                port.write(b"\x04")
            except serial.SerialException:
                pass
            raise
    if action == "backup":
        print(f"Копия сохранена в {args.file}")
    elif action == "sync-time":
        print("Время синхронизировано")
    else:
        print("Команда принята. ПЛК перезагружается.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, IndexError, RecursionError):
        sys.exit("Некорректный файл или ответ ПЛК")
    except (KeyboardInterrupt, EOFError):
        sys.exit("Отменено")
    except getpass.GetPassWarning:
        sys.exit("Для скрытого ввода пароля нужен интерактивный терминал")
    except (OSError, RuntimeError) as error:
        sys.exit(str(error))
