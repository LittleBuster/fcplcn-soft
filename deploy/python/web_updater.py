#!/usr/bin/env python3
## @file web_updater.py
"""One local worker per managed hub or cloud. All deployment inputs come from host state."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import fcntl
import os
from pathlib import Path
import re
import sys
import threading
import time

from fcplcn import parser
from lib.common import DeploymentError, Runner, deployment_lock, docker_prefix, read_json
from lib.docker import installed_stack
from lib.host_metrics import host_metrics
from lib.hub_announcement import announce, hub_lan_address
from lib.lifecycle import deploy
from lib.recovery import require_recovered
from lib.sources import github_repository
from lib.web_candidate import find_candidate
from lib.web_mailbox import Mailbox
from lib.web_service import installation_role, worker_command

CHECK_INTERVAL = 300

# Keep the installer stage title for diagnostics and shorten only known web labels.
STAGE_LABELS = {
    "Проверка параметров и текущей установки": "Проверяем настройки {app_genitive}…",
    "Подготовка исходников FCPLCn": "Получаем файлы с GitHub…",
    "Подготовка Docker-образов и проверка совместимости": "Скачиваем обновление…",
    "Резервная копия перед обновлением": "Создаём резервную копию…",
    "Запуск контейнеров и проверка готовности": "Перезапускаем {app}…",
    "Сохранение активного релиза": "Завершаем обновление…",
}


## @brief Format a UTC update timestamp to whole seconds.
def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class ServiceRunner(Runner):
    """Bound unattended downloads. Never time out the backup or a database operation."""

    ## @brief Limit Git and image downloads while allowing local operations to finish.
    def run(self, arguments, **options):
        if arguments[0] == "git":
            options["timeout"] = 300
        elif arguments[: len(docker_prefix()) + 1] == docker_prefix() + ["pull"]:
            options["timeout"] = 900
        return super().run(arguments, **options)


## @brief Coordinate update offers, approval and progress for one local installation.
class WebUpdater:
    ## @brief Validate the installed role and select its status labels and mailbox.
    def __init__(self, state, runner, role=None):
        self.state = state
        self.runner = runner
        self.role = installation_role(state, role)
        self.version_key = self.role + "Version"
        self.done = "Хаб обновлён" if self.role == "hub" else "Облако обновлено"
        self.labels = {
            title: label.format(
                app="хаб" if self.role == "hub" else "облако",
                app_genitive="хаба" if self.role == "hub" else "облака",
            )
            for title, label in STAGE_LABELS.items()
        }
        self.box = Mailbox(state)
        self.view = {}
        self.next_check = 0

    ## @brief Reject a release whose role differs from the running worker.
    def installed(self):
        stack = installed_stack(self.runner, self.state)
        if stack.role != self.role:
            raise DeploymentError("Тип установки изменился. Проверьте каталог службы обновлений.")
        return stack

    ## @brief Merge status fields into the view exposed to the application.
    def publish(self, status, **fields):
        self.view = {**self.view, "status": status, **fields, "role": self.role}
        self.box.publish(self.view)

    ## @brief Discard stale approvals and offer the latest deployable revision.
    def check(self):
        stack = self.installed()
        record = stack.record
        # A request queued against the previous offer must not approve a later commit.
        self.box.invalidate()
        self.view = {
            "current": record.get("commit") or record["revision"],
            "currentVersion": record.get(self.version_key),
        }
        self.publish("checking")
        try:
            require_recovered(self.state)
            if record.get("repo"):
                owner, name = github_repository(record["repo"])
                self.view["repository"] = f"{owner}/{name}"
            candidate = find_candidate(record, stack.metadata["platform"], self.role)
            if candidate:
                commit, number = candidate
                self.publish(
                    "available", version=commit, availableVersion=number, checkedAt=timestamp()
                )
            else:
                self.publish("current", checkedAt=timestamp())
        except DeploymentError as error:
            self.publish("error", message=str(error), checkedAt=timestamp())
        self.next_check = time.monotonic() + CHECK_INTERVAL

    ## @brief Report a deployment step without letting mailbox errors interrupt the update.
    def stage(self, step, total, title):
        self.stage_title = title
        # The web page may be temporarily offline after the backup starts.
        # Progress failures must never interrupt a stopped deployment.
        try:
            self.publish(
                "updating", progress=5 + step * 93 // total, message=self.labels.get(title, title)
            )
        except OSError:
            pass

    ## @brief Revalidate the offered revision under lock and verify the resulting deployment.
    def install(self, job):
        version = self.view["version"]
        self.stage_title = "Проверяю выбранную версию на GitHub"
        self.publish("updating", job=job, message="Проверяем версию…", progress=1)
        try:
            with deployment_lock(self.state):
                require_recovered(self.state)
                old = self.installed()
                if (
                    old.record.get("commit") != self.view["current"]
                    or not re.fullmatch("[a-f0-9]{40}", version)
                    or find_candidate(old.record, old.metadata["platform"], self.role)
                    != (version, self.view["availableVersion"])
                ):
                    raise DeploymentError("Версия изменилась. Проверьте обновления ещё раз.")
                # Never deploy an arbitrary ref, repository, directory or image supplied by a browser.
                args = parser().parse_args([self.role, "update", "--ref", version, "--yes"])
                deploy(
                    args,
                    self.runner,
                    self.state,
                    old.source,
                    web_commit=version,
                    on_stage=self.stage,
                )
                if self.installed().record.get("commit") != version:
                    raise DeploymentError("Не удалось подтвердить запуск выбранной версии.")
        except (DeploymentError, OSError, KeyError, ValueError) as error:
            detail = (
                str(error)
                if isinstance(error, DeploymentError)
                else "Проверьте журнал установщика."
            )
            self.publish("error", message=f"{self.stage_title}. {detail}", checkedAt=timestamp())
            self.next_check = time.monotonic() + CHECK_INTERVAL
            return False
        self.publish(
            "done",
            current=version,
            currentVersion=self.view["availableVersion"],
            progress=100,
            message=self.done,
            checkedAt=timestamp(),
        )
        return True

    ## @brief Reconcile the previous job with the active release without replaying it.
    def resume(self):
        # An interrupted install is never replayed, even if an old request directory remains.
        try:
            last = read_json(self.box.status)
        except DeploymentError:
            return
        # Older hub workers did not write the role. Never accept their jobs in the cloud.
        if (
            not isinstance(last, dict)
            or last.get("role", "hub") != self.role
            or last.get("status") not in ("updating", "done")
        ):
            return
        stack = self.installed()
        current = stack.record.get("commit")
        if not current:
            return
        self.view = {
            **last,
            "current": current,
            "currentVersion": stack.record.get(self.version_key),
        }
        self.view.pop("nonce", None)
        try:
            require_recovered(self.state)
        except DeploymentError as error:
            self.publish("error", message=str(error), checkedAt=timestamp())
            self.next_check = time.monotonic() + 60
            return
        if last.get("version") == current:
            self.publish("done", progress=100, message=self.done)
        elif last["status"] == "updating":
            self.publish("error", message="Обновление прервано. Проверьте состояние установки.")
        else:
            return
        self.next_check = time.monotonic() + 60

    ## @brief Handle one pending request or scheduled check and signal a worker restart.
    def tick(self):
        if self.view.get("status") == "available":
            job = self.box.accept("install")
            if job:
                return self.install(job)
        if self.box.accept("check") or time.monotonic() >= self.next_check:
            self.check()
        return False

    ## @brief Refresh worker liveness and advertise the local hub address when applicable.
    def heartbeat(self):
        while True:
            if self.role == "hub":
                self.box.publish_hub_lan(hub_lan_address())
            time.sleep(10)
            self.box.heartbeat()


## @brief Run one worker per installation and reload its code after a successful update.
def main(argv=None, *, hub_only=False):
    arguments = argparse.ArgumentParser(description="Служба веб-обновлений FCPLCn")
    arguments.add_argument(
        "--dir", required=True, type=Path, help="Каталог установленного хаба или облака"
    )
    if not hub_only:
        arguments.add_argument(
            "--role", choices=("hub", "cloud"), help="Проверить тип установки при запуске"
        )
    args = arguments.parse_args(argv)
    state = args.dir.expanduser().resolve()
    os.umask(0o077)
    os.environ.update(
        GIT_TERMINAL_PROMPT="0",
        GCM_INTERACTIVE="never",
        GIT_ASKPASS="/usr/bin/false",
        SSH_ASKPASS_REQUIRE="never",
        GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=15",
    )
    try:
        worker = WebUpdater(state, ServiceRunner(), "hub" if hub_only else args.role)
    except DeploymentError as error:
        arguments.error(str(error))
    with (state / ".web-update.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        worker.resume()
        threading.Thread(target=worker.heartbeat, daemon=True).start()
        if worker.role == "hub" and os.environ.get("FCPLCN_HUB_ANNOUNCE") != "0":
            threading.Thread(target=announce, args=(state,), daemon=True).start()
        with host_metrics(state):
            while True:
                try:
                    if worker.tick():
                        # Pick up the new installer code as well as the new application.
                        command = worker_command(state, worker.role)
                        if not command:
                            raise DeploymentError("В новой версии отсутствует служба обновлений.")
                        os.execv(command[0], command)
                except (OSError, DeploymentError, ValueError, KeyError):
                    worker.publish(
                        "error", message="Не удалось проверить установку. Проверьте журнал службы."
                    )
                    worker.next_check = time.monotonic() + CHECK_INTERVAL
                time.sleep(1)


if __name__ == "__main__":
    main()
