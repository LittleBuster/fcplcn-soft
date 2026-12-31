#!/usr/bin/env bash
## @file arch.sh
# @brief Install host prerequisites from the configured Arch repositories.

fcplcn_arch_install_packages() {
    command -v pacman >/dev/null 2>&1 ||
        { fcplcn_fail 'Для установки зависимостей на Arch требуется pacman.'; return 1; }
    if [ "$(id -u)" != 0 ] && ! command -v sudo >/dev/null 2>&1; then
        fcplcn_fail 'Запустите install.sh от root или установите sudo.'
        return 1
    fi
    fcplcn_note "Устанавливаю пакеты Arch через pacman: $*."
    # A database refresh requires a full distribution upgrade on Arch.
    # Use the host's synchronized package database without upgrading the OS.
    if ! fcplcn_root_cmd pacman -S --needed --noconfirm "$@"; then
        fcplcn_fail 'Pacman не установил зависимости. Проверьте базы пакетов, зеркала и подписи для вашего образа Arch / Orange Pi OS (Arch).'
        return 1
    fi
}

fcplcn_arch_dependencies() {
    local dependency missing=0
    for dependency in curl git openssl tar; do
        command -v "$dependency" >/dev/null 2>&1 || missing=1
    done
    fcplcn_find_python || missing=1

    if ! command -v docker >/dev/null 2>&1; then
        set -- ca-certificates curl git openssl python tar docker docker-compose docker-buildx
    else
        set --
        if [ "$missing" = 1 ]; then
            set -- ca-certificates curl git openssl python tar
        fi
        if ! fcplcn_check_compose >/dev/null 2>&1; then
            set -- "$@" docker-compose docker-buildx
        fi
    fi

    if [ "$#" -ne 0 ]; then
        fcplcn_arch_install_packages "$@" || return 1
    fi

    if ! docker info >/dev/null 2>&1 && ! fcplcn_root_cmd docker info >/dev/null 2>&1; then
        fcplcn_linux_start_docker
    fi
}
