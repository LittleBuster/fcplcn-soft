import contextlib
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import menu


class InstallerMenuTests(unittest.TestCase):
    installer = "/example path/install.sh"

    def run_menu(self, inputs, arguments=()):
        output = io.StringIO()
        errors = io.StringIO()
        with patch("builtins.input", side_effect=inputs) as read, \
             patch("menu.os.execv", side_effect=SystemExit(17)) as execute, \
             contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            try:
                result = menu.main(arguments)
            except SystemExit as error:
                result = error.code
        return result, output.getvalue(), errors.getvalue(), read, execute

    def test_action_and_role_selection_return_from_submenu(self):
        arguments = [self.installer, "--dir", "/path with spaces", "--dry-run"]
        result, output, errors, _, execute = self.run_menu(["invalid", "1", "0", "2", "2"], arguments)
        self.assertEqual(result, 17)
        self.assertIn("FCPLCn  /  Future City PLC Next", output)
        self.assertIn("1 — Установить", output)
        self.assertIn("2 — Обновить", output)
        self.assertIn("3 — Удалить", output)
        self.assertIn("0 — Назад", output)
        self.assertIn("Обновление", output)
        self.assertNotIn("\x1b", output)
        self.assertEqual(errors, "Введите номер пункта меню.\n")
        execute.assert_called_once_with("/bin/bash", ["bash", self.installer, "update", "hub",
                                                      "--dir", "/path with spaces", "--dry-run"])

    def test_explicit_action_opens_role_selection(self):
        result, output, _, read, execute = self.run_menu(["1"], ["--action", "remove", self.installer])
        self.assertEqual(result, 17)
        self.assertIn("Удаление", output)
        self.assertNotIn("Установить", output)
        read.assert_called_once_with("Выберите компонент [0]: ")
        execute.assert_called_once_with("/bin/bash", ["bash", self.installer, "remove", "cloud"])

    def test_firmware_submenu_dispatches_each_operation_and_can_go_back(self):
        for choice, operation in (("1", "tools"), ("2", "build"), ("3", "flash")):
            with self.subTest(operation=operation):
                result, output, _, _, execute = self.run_menu(
                    ["4", "0", "4", choice], [self.installer],
                )
                self.assertEqual(result, 17)
                self.assertIn("4 — Прошивка ПЛК", output)
                self.assertIn("1 — Установить инструменты ПЛК", output)
                self.assertIn("2 — Собрать прошивку", output)
                self.assertIn("3 — Прошить контроллер по USB", output)
                execute.assert_called_once_with("/bin/bash", ["bash", self.installer, "firmware", operation])

    def test_direct_firmware_menu_exits_without_opening_deployment(self):
        result, output, _, read, execute = self.run_menu(["0"], ["--action", "firmware", self.installer])
        self.assertEqual(result, 0)
        self.assertNotIn("Облако", output)
        read.assert_called_once_with("Выберите действие ПЛК [0]: ")
        execute.assert_not_called()

    def test_restore_zip_opens_only_the_hub(self):
        result, output, _, _, execute = self.run_menu(["5"], [self.installer, "--dir", "/hub"])
        self.assertEqual(result, 17)
        self.assertIn("5 — Восстановить хаб из ZIP", output)
        self.assertNotIn("Выберите компонент", output)
        execute.assert_called_once_with("/bin/bash", ["bash", self.installer, "restore-zip", "hub", "--dir", "/hub"])

    def test_exit_eof_and_interrupt_never_start_installer(self):
        for inputs, exit_code in (([""], 0), (["3", EOFError()], 0), ([KeyboardInterrupt()], 130)):
            with self.subTest(inputs=inputs):
                result, _, _, _, execute = self.run_menu(inputs, [self.installer])
                self.assertEqual(result, exit_code)
                execute.assert_not_called()


if __name__ == "__main__":
    unittest.main()
