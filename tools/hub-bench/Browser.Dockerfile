FROM node:24.22.3-bookworm-slim
# Debian's Chromium includes H.264 in Media Source Extensions on amd64 and arm64.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/monitor
RUN npm install --no-audit --no-fund --ignore-scripts playwright-core@1.65.0 \
 && npm cache clean --force
ENV NODE_PATH=/opt/monitor/node_modules \
    BENCH_CHROMIUM=/usr/bin/chromium
USER node
