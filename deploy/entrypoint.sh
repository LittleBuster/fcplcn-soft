#!/usr/bin/env bash
## @file entrypoint.sh
# @brief Shared shell interface for FCPLCn installation, update and maintenance.
. "$fcplcn_source_dir/deploy/platform.sh"

fcplcn_wants_help() {
    local argument
    for argument in "$@"; do
        case "$argument" in --help|-h) return 0 ;; esac
    done
    return 1
}

fcplcn_cli_error() {
    printf 'FCPLCn: %s\n' "$*" >&2
    return 2
}

fcplcn_deployment_usage() {
    cat <<'HELP'
FCPLCn — Future City PLC Next

Использование: ./install.sh [install|update|remove] [cloud|hub] [ОПЦИИ]
               ./install.sh change-address [cloud] [--domain NAME | --ip ADDRESS] [--dir PATH] [--yes] [--dry-run]
               ./install.sh restore-zip hub [--dir PATH] [--backup FILE.zip]
               ./install.sh firmware [tools|build|flash] [ОПЦИИ]
Без аргументов откроется меню выбора действия, компонента и ветки.

  install         Установить FCPLCn или запустить сохранённую установку.
  update          Обновить выбранную установку с резервной копией.
  remove          Удалить контейнеры, сохранив настройки, базы и резервные копии.
  restore-zip     Проверить ZIP и восстановить установленный хаб с подтверждением.
  firmware        Подготовить сборку ПЛК, собрать прошивку или записать её по USB.
  change-address  Изменить домен или публичный IP облака с резервной копией.

  --branch main|develop  Ветка установки или обновления (по умолчанию main).
  --repo URL             Репозиторий на GitHub.
  --ref REF              Другой Git ref (ветка, тег или коммит) вместо --branch.
  --dir PATH             Постоянный каталог установки.
  --image IMAGE          Явно указать образ приложения.
  --source-build         Собрать приложение из исходников.
  --yes                  Запуск без дополнительных вопросов.
  --dry-run              Показать план без изменений.
  --help                 Показать справку.

Адрес облака при установке или смене адреса
  --domain NAME          Публичный домен облака.
  --ip ADDRESS           Публичный IPv4 или IPv6 облака вместо домена.

Параметры новой установки
  --project NAME         Имя проекта Docker Compose.
  --http-port N          Внешний HTTP-порт новой установки (80).
  --https-port N         Внешний HTTPS-порт новой установки облака (443).
  --mqtt-port N          Внешний MQTT-порт (hub 1883, cloud 8883 с TLS).

Обслуживание: ./deploy/manage.sh --help
Прошивка ПЛК: ./install.sh firmware --help
Документация: deploy/README.md
HELP
}

fcplcn_firmware_usage() {
    cat <<'HELP'
FCPLCn — Прошивка ПЛК

  ./install.sh firmware
      Меню подготовки, сборки и прошивки ПЛК.
  ./install.sh firmware tools
      Установить ESP-IDF и инструменты сборки и прошивки.
  ./install.sh firmware build [--profile МОДЕЛЬ]
      Собрать образ в firmware/dist. Для универсального образа укажите universal.
  ./install.sh firmware flash [--profile МОДЕЛЬ] [--port ПОРТ] [--baud БОД] [--yes]
      Выбрать готовый образ и записать его на ESP32-S3 по USB.
      При одном подходящем устройстве порт определяется автоматически.
      --baud задаёт скорость прошивки (115200–2000000).
      --yes подтверждает запись для запуска из скрипта.

Подробности: tools/firmware/README.md
HELP
}

fcplcn_firmware_command() {
    if fcplcn_wants_help "$@"; then
        fcplcn_firmware_usage
        return
    fi
    case "${1:-}" in
        '')
            if [ ! -t 0 ]; then
                fcplcn_cli_error 'Откройте меню в терминале или задайте команду firmware tools, build или flash.'
                return 2
            fi
            fcplcn_prepare_python 0 || return 1
            exec "$FCPLCN_PYTHON" "$fcplcn_source_dir/deploy/python/menu.py" --action firmware "$fcplcn_source_dir/install.sh"
            ;;
        tools)
            if [ "$#" -ne 1 ]; then
                fcplcn_cli_error 'Для установки инструментов запустите ./install.sh firmware tools без дополнительных аргументов.'
                return 2
            fi
            if [ "$(id -u)" = 0 ]; then
                fcplcn_fail 'Запустите установку инструментов ПЛК от обычного пользователя.'
                return 1
            fi
            fcplcn_prepare_python 0 || return 1
            exec "$FCPLCN_PYTHON" "$fcplcn_source_dir/deploy/python/firmware.py" "$@"
            ;;
        build|flash)
            fcplcn_prepare_platform || return 1
            fcplcn_find_python || { fcplcn_fail 'Требуется Python 3.10+. Запустите ./install.sh firmware tools.'; return 1; }
            exec "$FCPLCN_PYTHON" "$fcplcn_source_dir/deploy/python/firmware.py" "$@"
            ;;
        *) fcplcn_cli_error "Неизвестная команда прошивки: $1. Справка: ./install.sh firmware --help." ;;
    esac
}

fcplcn_deployment_command() {
    local action= role= argument dry_run=0
    if [ "${1:-}" = firmware ]; then
        shift
        fcplcn_firmware_command "$@"
        return
    fi
    if fcplcn_wants_help "$@"; then
        fcplcn_deployment_usage
        return
    fi
    case "${1:-}" in
        install|update|remove|restore-zip|change-address) action=$1; shift ;;
    esac
    case "${1:-}" in
        1|cloud) role=cloud; shift ;;
        2|hub) role=hub; shift ;;
        0) return 0 ;;
    esac
    # Existing calls such as ./install.sh hub and ./install.sh hub install remain valid.
    if [ -n "$role" ] && [ -z "$action" ]; then
        case "${1:-}" in
            install|update|remove|restore-zip|change-address) action=$1; shift ;;
            *) action=install ;;
        esac
    fi
    if [ "$action" = restore-zip ]; then
        if [ "$role" = cloud ]; then
            fcplcn_cli_error 'Восстановление из ZIP поддерживается только для хаба.'
            return 2
        fi
        role=hub
    elif [ "$action" = change-address ]; then
        if [ "$role" = hub ]; then
            fcplcn_cli_error 'Смена адреса поддерживается только для облака.'
            return 2
        fi
        role=cloud
    fi
    case "${1:-}" in
        ''|--*) ;;
        status|logs|backup|rollback|restore|doctor|plc|certificates)
            fcplcn_cli_error "Для обслуживания используйте ./deploy/manage.sh ${role:-hub} $1."
            return 2 ;;
        *) fcplcn_cli_error "Неизвестный аргумент: $1. Справка: ./install.sh --help."
            return 2 ;;
    esac
    if [ -n "$role" ]; then
        fcplcn_dispatch "$role" "$action" "$@"
        return
    fi
    if [ ! -t 0 ]; then
        fcplcn_cli_error 'Откройте меню в терминале или укажите действие и компонент, например ./install.sh update hub.'
        return 2
    fi
    for argument in "$@"; do
        case "$argument" in --dry-run) dry_run=1 ;; esac
    done
    fcplcn_prepare_python "$dry_run" || return 1
    if [ -n "$action" ]; then
        set -- --action "$action" "$fcplcn_source_dir/install.sh" "$@"
    else
        set -- "$fcplcn_source_dir/install.sh" "$@"
    fi
    exec "$FCPLCN_PYTHON" "$fcplcn_source_dir/deploy/python/menu.py" "$@"
}

fcplcn_dispatch() {
    local role=$1 action=$2 dry_run=0 argument prepare=0 terminal=0
    local accent= success= error= reset=
    shift 2
    for argument in "$@"; do
        case "$argument" in --dry-run) dry_run=1 ;; esac
    done
    case "$action:$dry_run" in install:0|update:0) prepare=1 ;; esac
    if [ "$prepare" = 1 ] && [ -t 0 ] && [ -t 1 ] && [ "${TERM:-dumb}" != dumb ]; then
        terminal=1
        if [ -z "${NO_COLOR+x}" ]; then
            accent='\033[38;5;122m'; success='\033[38;5;115m'; reset='\033[0m'
            case "${COLORTERM:-}" in
                truecolor|24bit) accent='\033[38;2;131;229;193m'; success='\033[38;2;166;239;215m' ;;
            esac
            if [ -t 2 ]; then error='\033[91m'; fi
        fi
    fi
    if [ "$prepare" = 1 ]; then
        if [ "$terminal" = 1 ]; then
            printf '\n  %b━━ Подготовка системы%b\n    Python, Git и Docker Compose\n' "$accent" "$reset"
        else
            printf '\n[>] Подготовка системы · Python, Git и Docker Compose\n'
        fi
    fi
    if ! fcplcn_bootstrap "$role" "$action" "$dry_run"; then
        if [ "$terminal" = 1 ] && [ -t 2 ]; then
            printf '  %b✕%b Сбой подготовки системы\n' "$error" "$reset" >&2
        elif [ "$prepare" = 1 ]; then
            printf '[!] Сбой подготовки системы\n' >&2
        fi
        return 1
    fi
    if [ "$terminal" = 1 ]; then
        printf '  %b✓%b Система готова\n' "$success" "$reset"
    elif [ "$prepare" = 1 ]; then
        printf '[+] Система готова\n'
    fi
    if [ -z "${FCPLCN_PYTHON:-}" ]; then
        [ "$dry_run" = 1 ] && return 0
        fcplcn_fail 'Требуется Python 3.10 или новее.'
        return 1
    fi
    exec "$FCPLCN_PYTHON" "$fcplcn_source_dir/deploy/python/fcplcn.py" "$role" "$action" "$@"
}
