#!/usr/bin/env bash
## @file simulate.sh
# @brief Run the development simulators with the same terminal menu as install.sh.
set -euo pipefail
umask 077

root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$root/deploy/platform.sh"
fcplcn_clear_terminal
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
for prefix in /usr/local/opt /opt/homebrew/opt; do
    for tool in node@24 openssl@3; do
        if [ -d "$prefix/$tool/bin" ]; then PATH="$prefix/$tool/bin:$PATH"; fi
    done
done
export PATH
fcplcn_find_python || { fcplcn_fail 'Для симулятора нужен Python 3.10 или новее.'; exit 1; }
exec "$FCPLCN_PYTHON" "$root/tools/simulator/menu.py" "$@"
