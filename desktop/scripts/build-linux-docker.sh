#!/bin/bash
# Keep the Linux compiler and AppImage toolchain separate from the host.
set -euo pipefail

cd "$(dirname "$0")/.."
test -f ../cloud/shared/home-illustrations.json
mkdir -p dist .build/linux-cache
docker run --rm --platform linux/amd64 \
    -v "$PWD:/source:ro" -v "$PWD/../config/product.json:/config/product.json:ro" \
    -v "$PWD/../cloud/web/src:/build/home/cloud/web/src:ro" \
    -v "$PWD/../cloud/shared:/build/home/cloud/shared:ro" \
    -v "$PWD/../cloud/tsconfig.json:/build/home/cloud/tsconfig.json:ro" \
    -v "$PWD/../firmware/web:/build/home/firmware/web:ro" \
    -v "$PWD/../hub/web/plc-embedded:/build/home/hub/web/plc-embedded:ro" \
    -v "$PWD/../hub/web/src:/build/home/hub/web/src:ro" \
    -v "$PWD/../hub/shared:/build/home/hub/shared:ro" \
    -v "$PWD/../hub/tsconfig.json:/build/home/hub/tsconfig.json:ro" \
    -v "$PWD/dist:/output" -v "$PWD/.build/linux-cache:/root/.cache" \
    -e "OWNER=$(id -u):$(id -g)" --entrypoint bash \
    "${FCPLCN_HOME_LINUX_IMAGE:-node:24.22.3-bookworm-slim}" -euc '
        if ! command -v opj_compress >/dev/null || ! command -v unzip >/dev/null; then
            apt-get update -qq
            apt-get install -y --no-install-recommends ca-certificates libopenjp2-tools file unzip xz-utils
        fi
        mkdir -p /build/home/desktop /build/home/config /build/home/cloud/shared
        cp /config/product.json /build/home/config/
        cd /build/home/desktop
        cp -R /source/{package.json,package-lock.json,scripts,assets,renderer,tiles,updates,main.cjs,cloud.cjs,login.cjs,preload.cjs,portal-client.cjs,camera-client.cjs,camera-media.cjs} .
        rm -rf renderer/generated
        npm ci --prefer-offline --no-fund --no-audit
        npm run dist:linux
        install -m 755 dist/*.AppImage /output/
        chown "$OWNER" /output/"$(basename dist/*.AppImage)"
    '
