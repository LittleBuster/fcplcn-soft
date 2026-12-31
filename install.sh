#!/usr/bin/env bash
## @file install.sh
# @brief FCPLCn deployment and PLC firmware tools. Compatible with macOS Bash 3.2.
set -euo pipefail
umask 077

fcplcn_source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$fcplcn_source_dir/deploy/entrypoint.sh"

fcplcn_clear_terminal
fcplcn_deployment_command "$@"
