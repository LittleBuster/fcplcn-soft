#!/bin/bash
## @file build-linux-docker.sh
# @brief Build the Linux Flasher AppImage using the isolated Docker toolchain.
set -euo pipefail

flasher_dir="$(cd "$(dirname "$0")/.." && pwd)"
architecture="${1:-amd64}"
case "$architecture" in
    amd64) target=x64 ;;
    arm64) target=arm64 ;;
    *) printf 'Usage: %s [amd64|arm64]\n' "$0" >&2; exit 2 ;;
esac
cd "$flasher_dir"
npm run stage
output="$flasher_dir/dist/linux-$architecture"
mkdir -p "$output"

docker run --rm --platform "linux/$architecture" \
    -v "$flasher_dir:/source:ro" -v "$output:/output" \
    -e "FCPLCN_APPIMAGE_ARCH=$target" node:24.22.3-bookworm-slim \
    bash -eu -c '
        apt-get update -qq
        apt-get install -y --no-install-recommends ca-certificates libopenjp2-tools file unzip xz-utils python3 make g++
        mkdir -p /build/flasher
        cd /build/flasher
        cp -R /source/package.json /source/package-lock.json /source/src /source/renderer /source/.build .
        npm ci --no-audit --no-fund
        ./node_modules/.bin/electron-builder --linux AppImage --"$FCPLCN_APPIMAGE_ARCH" --publish never --config.directories.output=/output
    '
