# Build the browser assets on the builder's native CPU. The resulting server and
# production dependencies are JavaScript, so they also run on the target CPU.
ARG FCPLCN_NODE_RUNTIME_IMAGE=node:24.22.3-bookworm-slim
FROM --platform=$BUILDPLATFORM node:24.22.3-bookworm-slim AS build
WORKDIR /app/hub
COPY hub/package.json hub/package-lock.json ./
RUN npm ci
COPY config/product.json /app/config/product.json
COPY firmware/web /app/firmware/web
COPY firmware/simulator/*.cjs /app/firmware/simulator/
COPY firmware/simulator/simulator-inputs.js /app/firmware/simulator/
COPY hub/tsconfig*.json hub/vite.config.ts ./
COPY hub/server ./server
COPY hub/src ./src
COPY hub/shared ./shared
COPY hub/web ./web
COPY hub/scripts ./scripts
COPY hub/tests ./tests
RUN npm run build && npm prune --omit=dev

# Run the production assets on the selected target CPU with Node.js 24.
FROM ${FCPLCN_NODE_RUNTIME_IMAGE} AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    FCPLCN_HUB_ANNOUNCE=0 \
    FCPLCN_HUB_LAN_ADDRESS=0.0.0.0 \
    FCPLCN_HUB_HOST=0.0.0.0 \
    FCPLCN_HUB_PORT=3000 \
    FCPLCN_HUB_DATA_DIR=/var/lib/fcplcn
WORKDIR /app/hub
COPY --from=build --chown=node:node /app/hub/package.json ./
COPY --from=build --chown=node:node /app/hub/node_modules ./node_modules
COPY --from=build --chown=node:node /app/hub/dist ./dist
RUN mkdir -p /var/lib/fcplcn /var/lib/fcplcn-recordings \
    && chown node:node /var/lib/fcplcn /var/lib/fcplcn-recordings
USER node
EXPOSE 3000
CMD ["node", "dist/server/main.js"]
