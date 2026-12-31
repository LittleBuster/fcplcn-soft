#!/bin/sh
## @file install.sh
# @brief Detached updater for the installed macOS bundle or Linux AppImage.
set -u
product=$FCPLCN_HOME_UPDATE_PRODUCT
unset FCPLCN_HOME_UPDATE_PRODUCT
platform=$1
app_pid=$2
target=$3
replacement=$4
backup=$5
staging=$6
workspace=$7
identity=$8
launch_mode=${9:-normal}
ready="$workspace/helper-ready"
ack="$workspace/relaunch-ready"
log="$workspace/install-error.txt"

exec >>"$log" 2>&1

notify_failure() {
    message="Не удалось установить обновление $product. $1 Журнал: $log"
    printf '%s\n' "$message"
    if [ "$platform" = darwin ] && [ -x /usr/bin/osascript ]; then
        /usr/bin/osascript -e 'on run argv' -e 'display alert (item 2 of argv) message (item 1 of argv) as critical' -e 'end run' "$message" "$product" || :
    elif command -v zenity >/dev/null 2>&1; then
        zenity --error --title="$product" --text="$message" || :
    elif command -v notify-send >/dev/null 2>&1; then
        notify-send "$product" "$message" || :
    fi
}

file_identity() {
    if [ "$platform" = darwin ]; then
        stat -f '%d:%i' "$1"
    else
        stat -c '%d:%i' "$1"
    fi
}

target_matches() {
    [ ! -L "$target" ] && [ "$(file_identity "$target")" = "$identity" ]
}

launch_target() {
    application=$target
    if [ "$platform" = darwin ]; then
        application="$target/Contents/MacOS/$product"
    fi
    (
        cd "$(dirname "$target")" || exit 1
        set -- "$application"
        if [ "$launch_mode" = extract ]; then set -- "$@" --appimage-extract-and-run; fi
        if [ "$platform" = linux ] && command -v setsid >/dev/null 2>&1; then
            exec setsid --wait "$@"
        fi
        exec "$@"
    ) >>"$workspace/relaunch.log" 2>&1 &
    launched_pid=$!
}

stop_new_application() {
    # On Linux launch through setsid so the exact new process group can be
    # stopped without signalling the updater or an unrelated desktop app.
    if [ "$platform" = linux ]; then
        group=$(ps -o pgid= -p "$launched_pid" 2>/dev/null | tr -d ' ')
        [ "$group" = "$launched_pid" ] || return 1
        kill -TERM "-$launched_pid" 2>/dev/null || :
        wait_target="-$launched_pid"
    else
        kill -TERM "$launched_pid" 2>/dev/null || :
        wait_target=$launched_pid
    fi
    count=0
    while kill -0 "$wait_target" 2>/dev/null; do
        [ "$count" -lt 5 ] || return 1
        sleep 1
        count=$((count + 1))
    done
    return 0
}

relaunch_previous() {
    unset FCPLCN_HOME_UPDATE_RELAUNCH_READY FCPLCN_HOME_UPDATE_VERSION
    FCPLCN_HOME_UPDATE_ERROR="Не удалось установить обновление $product. Предыдущая версия восстановлена. Журнал: $log"
    export FCPLCN_HOME_UPDATE_ERROR
    printf '%s\n' "$FCPLCN_HOME_UPDATE_ERROR"
    launch_target
    sleep 2
    if ! kill -0 "$launched_pid" 2>/dev/null; then
        notify_failure 'Предыдущая версия восстановлена, но её не удалось запустить.'
    fi
}

rollback() {
    printf 'Replacement failed: %s\n' "$1"
    if [ -e "$target" ] || [ -L "$target" ]; then
        if [ -L "$target" ] || [ "$(file_identity "$target")" != "$replacement_identity" ]; then
            # The original target may still be in place after a failed regular
            # file rename. Never overwrite an unexpected different inode.
            if target_matches; then
                relaunch_previous
                exit 1
            fi
            notify_failure "Путь установленного приложения изменился. Резервная копия: $backup"
            exit 1
        fi
    fi
    if [ "$platform" = darwin ] && [ -e "$target" ]; then
        if ! mv "$target" "$staging/rejected.app"; then
            notify_failure "Не удалось восстановить приложение. Резервная копия: $backup"
            exit 1
        fi
    fi
    if mv -f "$backup" "$target"; then
        rm -rf "$staging"
        relaunch_previous
    else
        notify_failure "Не удалось восстановить приложение. Резервная копия: $backup"
    fi
    exit 1
}

# Announce readiness before the Electron process shuts down. Nothing has been
# renamed yet, so failure to launch this helper leaves the running app intact.
if ! target_matches || [ ! -e "$replacement" ] || [ -e "$backup" ]; then
    printf 'The staged application or installation target is invalid.\n'
    exit 1
fi
replacement_identity=$(file_identity "$replacement") || exit 1
( set -C; : >"$ready" ) || exit 1
waited=0
while kill -0 "$app_pid" 2>/dev/null; do
    if [ "$waited" -ge 120 ]; then
        notify_failure 'Приложение не завершилось.'
        exit 1
    fi
    sleep 1
    waited=$((waited + 1))
done
if ! target_matches; then
    notify_failure 'Путь установленного приложения изменился.'
    exit 1
fi

if [ "$platform" = darwin ]; then
    # Each rename is on the same filesystem; the previous bundle is kept
    # until startup of the replacement has been confirmed.
    if ! mv "$target" "$backup"; then
        printf 'Could not move the old application.\n'
        relaunch_previous
        exit 1
    fi
    if [ -e "$target" ] || [ -L "$target" ]; then rollback 'Target appeared during replacement.'; fi
    if ! mv "$replacement" "$target"; then rollback 'Could not move new bundle.'; fi
else
    # A hard link is cheap and preserves the previous inode. On filesystems
    # without hard links, copy it before the atomic replacement instead.
    if ! ln "$target" "$backup" && ! cp -p "$target" "$backup"; then
        printf 'Could not preserve the old AppImage.\n'
        relaunch_previous
        exit 1
    fi
    if ! target_matches; then rollback 'Target changed before replacement.'; fi
    if ! mv -f "$replacement" "$target"; then rollback 'Could not replace AppImage.'; fi
fi

FCPLCN_HOME_UPDATE_RELAUNCH_READY=$ack
export FCPLCN_HOME_UPDATE_RELAUNCH_READY
unset FCPLCN_HOME_UPDATE_ERROR
launch_target
waited=0
while [ ! -f "$ack" ] || [ -L "$ack" ]; do
    if ! kill -0 "$launched_pid" 2>/dev/null; then
        if [ -f "$ack" ] && [ ! -L "$ack" ]; then break; fi
        wait "$launched_pid"
        result=$?
        rollback "New application exited before startup confirmation (code $result)."
    fi
    if [ "$waited" -ge 90 ]; then
        if stop_new_application; then rollback 'New application did not confirm startup.'; fi
        # If the exact new process cannot be stopped, preserve both versions.
        notify_failure "Новая версия запущена, но не подтвердила готовность. Резервная копия: $backup"
        exit 1
    fi
    sleep 1
    waited=$((waited + 1))
done
printf 'Updated application confirmed startup.\n'
cd / || exit 1
rm -rf "$staging" "$workspace"
exit 0
