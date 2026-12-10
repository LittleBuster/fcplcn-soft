#!/usr/bin/env bash
# Shared shell interface for FCPLCn installation, update and maintenance.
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
Без аргументов откроется меню выбора действия и компонента.

  install   Установить FCPLCn или запустить сохранённую установку.
  update    Обновить выбранную установку с резервной копией.
  remove    Удалить контейнеры, сохранив настройки, базы и резервные копии.

  --repo URL --ref main  Версия исходников из GitHub.
  --dir PATH             Постоянный каталог установки.
  --image IMAGE          Явно указать образ приложения.
  --source-build         Собрать приложение из исходников.
  --yes                  Запуск без дополнительных вопросов.
  --dry-run              Показать план без изменений.
  --help                 Показать справку.

Параметры новой установки
  --domain NAME          Публичный домен облака.
  --ip ADDRESS           Публичный IPv4 или IPv6 облака вместо домена.
  --project NAME         Имя проекта Docker Compose.
  --http-port N          Внешний HTTP-порт новой установки (80).
  --https-port N         Внешний HTTPS-порт новой установки облака (443).
  --mqtt-port N          Внешний MQTT-порт (hub 1883, cloud 8883 с TLS).

Обслуживание: ./deploy/manage.sh --help
Документация: deploy/README.md
HELP
}

fcplcn_deployment_command() {
    local action= role= argument dry_run=0
    if fcplcn_wants_help "$@"; then
        fcplcn_deployment_usage
        return
    fi
    case "${1:-}" in
        install|update|remove) action=$1; shift ;;
    esac
    case "${1:-}" in
        1|cloud) role=cloud; shift ;;
        2|hub) role=hub; shift ;;
        0) return 0 ;;
    esac
    # Existing calls such as ./install.sh hub and ./install.sh hub install remain valid.
    if [ -n "$role" ] && [ -z "$action" ]; then
        case "${1:-}" in
            install|update|remove) action=$1; shift ;;
            *) action=install ;;
        esac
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
    local role=$1 action=$2 dry_run=0 argument prepare=0
    shift 2
    for argument in "$@"; do
        case "$argument" in --dry-run) dry_run=1 ;; esac
    done
    case "$action:$dry_run" in install:0|update:0) prepare=1 ;; esac
    if [ "$prepare" = 1 ]; then
        printf '\n[>] Подготовка системы · Python, Git и Docker Compose\n'
    fi
    if ! fcplcn_bootstrap "$role" "$action" "$dry_run"; then
        if [ "$prepare" = 1 ]; then printf '[!] Сбой подготовки системы\n' >&2; fi
        return 1
    fi
    if [ "$prepare" = 1 ]; then printf '[+] Система готова\n'; fi
    if [ -z "${FCPLCN_PYTHON:-}" ]; then
        [ "$dry_run" = 1 ] && return 0
        fcplcn_fail 'Требуется Python 3.10 или новее.'
        return 1
    fi
    exec "$FCPLCN_PYTHON" "$fcplcn_source_dir/deploy/python/fcplcn.py" "$role" "$action" "$@"
}
