#!/usr/bin/env bash
## @file platform.sh
# @brief Shared platform checks. Sourcing this file never installs or starts anything.

fcplcn_platform_dir=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$fcplcn_platform_dir/platform/linux.sh"
. "$fcplcn_platform_dir/platform/arch.sh"
. "$fcplcn_platform_dir/platform/macos.sh"

fcplcn_note() { printf '%s\n' "$*"; }
fcplcn_fail() { printf 'FCPLCn: %s\n' "$*" >&2; return 1; }

fcplcn_clear_terminal() {
    if [ -t 0 ] && [ -t 1 ] && [ -n "${TERM:-}" ] && [ "$TERM" != dumb ]; then
        # Clear the visible screen and, where supported, its scrollback.
        printf '\033[H\033[2J\033[3J'
    fi
}

fcplcn_os_value() {
    # Parse os-release as data; do not execute a derivative's shell contents.
    awk -v key="$1" 'index($0,key "=")==1 {
        value=substr($0,length(key)+2); gsub(/^"|"$/, "", value);
        gsub(/^\047|\047$/, "", value); print value; exit
    }' "${FCPLCN_OS_RELEASE_FILE:-/etc/os-release}"
}

fcplcn_detect_linux_base() {
    [ -r "${FCPLCN_OS_RELEASE_FILE:-/etc/os-release}" ] ||
        { fcplcn_fail 'Не найден /etc/os-release.'; return 1; }
    local identity related
    identity=$(fcplcn_os_value ID)
    related=" $(fcplcn_os_value ID_LIKE) "
    case "$identity:$related" in
        arch:*|archarm:*|archlinux:*|*:*' arch '*|*:*' archarm '*|*:*' archlinux '*)
            fcplcn_os_base=arch
            return 0 ;;
        ubuntu:*|*:*' ubuntu '*) fcplcn_os_base=ubuntu ;;
        debian:*|*:*' debian '*) fcplcn_os_base=debian ;;
        opios:*|orangepi:*|orangepios:*|orangepi-os:*)
            if command -v pacman >/dev/null 2>&1; then
                fcplcn_os_base=arch
                return 0
            fi ;;
    esac
    [ -n "$fcplcn_os_base" ] ||
        { fcplcn_fail 'Автоустановка поддерживает Debian, Ubuntu, Armbian на их базе и Arch Linux / Orange Pi OS (Arch).'; return 1; }
    fcplcn_os_codename=$(fcplcn_os_value VERSION_CODENAME)
    if [ "$fcplcn_os_base" = ubuntu ]; then
        local ubuntu_codename
        ubuntu_codename=$(fcplcn_os_value UBUNTU_CODENAME)
        [ -z "$ubuntu_codename" ] || fcplcn_os_codename=$ubuntu_codename
    fi
    case "$fcplcn_os_base:$fcplcn_os_codename" in
        debian:bookworm|debian:trixie|ubuntu:jammy|ubuntu:noble|ubuntu:resolute|ubuntu:stonking) ;;
        *) fcplcn_fail "Неподдерживаемая база ОС: $fcplcn_os_base / $fcplcn_os_codename. Используйте поддерживаемый стабильный образ Armbian."; return 1 ;;
    esac
}

fcplcn_detect_platform() {
    fcplcn_system=$(uname -s)
    fcplcn_arch=$(uname -m)
    fcplcn_os_base=
    fcplcn_os_codename=
    case "$fcplcn_system" in
        Linux)
            fcplcn_detect_linux_base || return 1
            if [ "$fcplcn_os_base" = arch ]; then
                [ "$(getconf LONG_BIT)" = 64 ] ||
                    { fcplcn_fail 'Для Arch требуется 64-битная пользовательская система.'; return 1; }
            elif command -v dpkg >/dev/null 2>&1; then
                fcplcn_arch=$(dpkg --print-architecture)
            fi ;;
        Darwin)
            # A terminal launched through Rosetta still needs native arm64 images.
            if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || :)" = 1 ]; then
                fcplcn_arch=arm64
            fi ;;
        *) fcplcn_fail "Неподдерживаемая ОС: $fcplcn_system"; return 1 ;;
    esac
    case "$fcplcn_arch" in
        x86_64|amd64) FCPLCN_PLATFORM=linux/amd64 ;;
        arm64|aarch64) FCPLCN_PLATFORM=linux/arm64 ;;
        *) fcplcn_fail "Неподдерживаемая архитектура: $fcplcn_arch. Нужны 64-битные ОС и процессор (amd64/arm64)."; return 1 ;;
    esac
    export FCPLCN_PLATFORM
}

fcplcn_docker_cmd() {
    if [ "${FCPLCN_DOCKER_SUDO:-0}" = 1 ]; then
        command sudo --preserve-env=DOCKER_HOST,DOCKER_CONTEXT,DOCKER_CONFIG docker "$@"
    else
        command docker "$@"
    fi
}

fcplcn_require_local_docker() {
    local endpoint
    # Docker gives DOCKER_CONTEXT precedence over DOCKER_HOST.
    if [ -n "${DOCKER_CONTEXT:-}" ]; then
        endpoint=$(fcplcn_docker_cmd context inspect "$DOCKER_CONTEXT" --format '{{.Endpoints.docker.Host}}') || return 1
    else
        endpoint=${DOCKER_HOST:-}
    fi
    if [ -z "${endpoint:-}" ]; then
        endpoint=$(fcplcn_docker_cmd context inspect --format '{{.Endpoints.docker.Host}}') || return 1
    fi
    case "$endpoint" in
        unix://*) ;;
        *) fcplcn_fail 'Выбран удалённый Docker context. Запускайте установщик на самом сервере с локальным Docker (unix://).'; return 1 ;;
    esac
}

fcplcn_check_compose() {
    local version
    version=$(fcplcn_docker_cmd compose version --short) ||
        { fcplcn_fail 'Требуется Docker Compose plugin (docker compose).'; return 1; }
    fcplcn_validate_compose_version "$version"
}

fcplcn_validate_compose_version() {
    local version=$1 major minor patch
    version=${version#v}
    major=${version%%.*}
    version=${version#*.}
    minor=${version%%.*}
    patch=${version#*.}
    patch=${patch%%[-+]*}
    case "$major:$minor:$patch" in *[!0-9:]*|::*|*:|*::*)
        fcplcn_fail 'Не удалось определить версию Docker Compose.'; return 1 ;;
    esac
    if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] &&
        { [ "$minor" -lt 24 ] || { [ "$minor" -eq 24 ] && [ "$patch" -lt 4 ]; }; }; }; then
        fcplcn_fail 'Требуется Docker Compose >= 2.24.4. Обновите Docker Compose plugin / Docker Desktop.'
        return 1
    fi
}

fcplcn_find_python() {
    FCPLCN_PYTHON=
    local candidate
    for candidate in python3 /opt/homebrew/opt/python@3.12/bin/python3.12 \
        /usr/local/opt/python@3.12/bin/python3.12 /usr/local/bin/python3 /usr/bin/python3; do
        if command -v "$candidate" >/dev/null 2>&1 &&
            "$candidate" -c 'import ssl, sys, zlib; sys.exit(sys.version_info < (3, 10))' >/dev/null 2>&1; then
            FCPLCN_PYTHON=$(command -v "$candidate")
            export FCPLCN_PYTHON
            return 0
        fi
    done
    return 1
}

fcplcn_prepare_platform() {
    PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
    export PATH
    fcplcn_detect_platform
}

fcplcn_prepare_host() {
    fcplcn_prepare_platform || return 1
    PATH="$PATH:$HOME/.docker/bin:/Applications/Docker.app/Contents/Resources/bin"
    export PATH
    # Bind mounts and the private state directory must belong to this machine.
    FCPLCN_DOCKER_SUDO=0
    export FCPLCN_DOCKER_SUDO
    if [ -n "${DOCKER_CONTEXT:-}${DOCKER_HOST:-}" ] || command -v docker >/dev/null 2>&1; then
        fcplcn_require_local_docker || return 1
    fi
}

fcplcn_require_python() {
    local dry_run=$1 action=${2:-} python_package missing_python=0 missing_git=0
    fcplcn_find_python || missing_python=1
    if [ "$action" = update ] && ! git --version >/dev/null 2>&1; then
        missing_git=1
    fi
    [ "$missing_python:$missing_git" != 0:0 ] || return 0
    if [ "$dry_run" = 1 ]; then
        fcplcn_fail 'Для меню требуется Python 3.10+ с поддержкой TLS и gzip. Переустановите Python или запустите пробный режим с указанием действия и компонента.'
        return 1
    fi

    case "$fcplcn_system:$fcplcn_os_base" in
        Linux:arch) python_package=python ;;
        Linux:*) python_package=python3 ;;
        Darwin:*) python_package=python@3.12 ;;
    esac
    set --
    if [ "$missing_python" = 1 ]; then set -- "$@" "$python_package"; fi
    if [ "$missing_git" = 1 ]; then set -- "$@" git; fi
    case "$fcplcn_system:$fcplcn_os_base" in
        Linux:arch) fcplcn_arch_install_packages ca-certificates "$@" || return 1 ;;
        Linux:*) fcplcn_linux_install_packages ca-certificates "$@" || return 1 ;;
        Darwin:*)
            fcplcn_macos_brew || return 1
            brew install "$@" || return 1 ;;
    esac
    fcplcn_find_python || { fcplcn_fail 'Требуется Python 3.10+ с поддержкой TLS и gzip.'; return 1; }
    if [ "$missing_git" = 1 ] && ! git --version >/dev/null 2>&1; then
        fcplcn_fail 'Для обновления требуется Git.'
        return 1
    fi
}

fcplcn_prepare_python() {
    fcplcn_prepare_platform || return 1
    fcplcn_require_python "${1:-0}"
}

fcplcn_select_docker_access() {
    FCPLCN_DOCKER_SUDO=0
    if docker info >/dev/null 2>&1; then
        export FCPLCN_DOCKER_SUDO
        return 0
    fi
    if [ "$fcplcn_system" = Linux ] && command -v sudo >/dev/null 2>&1 &&
        sudo --preserve-env=DOCKER_HOST,DOCKER_CONTEXT,DOCKER_CONFIG docker info >/dev/null 2>&1; then
        FCPLCN_DOCKER_SUDO=1
        export FCPLCN_DOCKER_SUDO
        return 0
    fi
    fcplcn_fail 'Docker недоступен. На Linux проверьте службу Docker, cgroups и поддержку контейнеров ядром. На Mac завершите первый запуск Docker Desktop.'
}

fcplcn_bootstrap() {
    local role action dry_run
    role=$1; action=$2; dry_run=$3
    fcplcn_prepare_host || return 1
    FCPLCN_LOW_MEMORY=0
    if [ "$fcplcn_system" = Linux ] && [ -r /proc/meminfo ]; then
        local memory_mb
        memory_mb=$(awk '/^MemTotal:/ { print int($2 / 1024); exit }' /proc/meminfo)
        if [ -n "$memory_mb" ] && [ "$memory_mb" -lt 1536 ]; then
            FCPLCN_LOW_MEMORY=1
            fcplcn_note "Оперативная память: $memory_mb МБ. Используйте готовый образ из GitHub; локальная сборка требует явного --source-build."
        fi
    fi
    export FCPLCN_LOW_MEMORY
    fcplcn_note "FCPLCn: $role · $fcplcn_system $fcplcn_os_base $fcplcn_os_codename · $FCPLCN_PLATFORM"
    if [ "$dry_run" = 1 ]; then
        case "$action:$fcplcn_system:$fcplcn_os_base" in
            install:Linux:arch) fcplcn_note 'План: проверить Python 3.10+, Git, Docker Engine и Compose. Недостающие зависимости установить через pacman.' ;;
            install:Linux:*) fcplcn_note 'План: проверить Python 3.10+, Git, Docker Engine и Compose; отсутствующие зависимости установить из apt и официального репозитория Docker.' ;;
            install:Darwin:*) fcplcn_note 'План: проверить Python, Git и Docker; при необходимости установить Homebrew и Docker Desktop. Первый запуск Desktop подтверждается в его окне.' ;;
            update:*) fcplcn_note 'План: получить образы выбранного компонента и создать копию перед перезапуском контейнеров.' ;;
            change-address:*) fcplcn_note 'План: проверить адрес, создать резервную копию, сменить адрес облака и проверить сертификаты. При сбое вернуть прежние настройки.' ;;
            remove:*) fcplcn_note 'План: удалить контейнеры выбранного компонента с сохранением настроек, хранилищ и резервных копий.' ;;
        esac
        fcplcn_find_python || :
        return 0
    fi
    if [ "$action" = install ]; then
        case "$fcplcn_system:$fcplcn_os_base" in
            Linux:arch) fcplcn_arch_dependencies || return 1 ;;
            Linux:*) fcplcn_linux_dependencies || return 1 ;;
            Darwin:*) fcplcn_macos_dependencies || return 1 ;;
        esac
    elif [ "$action" = update ] || [ "$action" = remove ]; then
        fcplcn_require_python 0 "$action" || return 1
    fi
    fcplcn_find_python || { fcplcn_fail 'Требуется Python 3.10+. Для установки зависимостей используйте ./install.sh.'; return 1; }
    command -v docker >/dev/null 2>&1 || { fcplcn_fail 'Требуется Docker. Для установки зависимостей используйте ./install.sh.'; return 1; }
    # doctor never triggers a sudo password prompt or starts a service.
    if [ "$action" = doctor ]; then
        docker info >/dev/null 2>&1 || { fcplcn_fail 'Docker недоступен текущему пользователю; проверьте службу или запустите doctor через sudo на Linux.'; return 1; }
        FCPLCN_DOCKER_SUDO=0; export FCPLCN_DOCKER_SUDO
    else
        fcplcn_select_docker_access || return 1
    fi
    fcplcn_require_local_docker || return 1
    fcplcn_check_compose || return 1
}
