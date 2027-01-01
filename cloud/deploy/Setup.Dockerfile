# Emit portable ES modules before switching to the broker's Alpine Node runtime.
FROM --platform=$BUILDPLATFORM node:24.22.3-bookworm-slim AS build
WORKDIR /app
COPY setup.mts ./
RUN node --input-type=module -e "import fs from 'node:fs'; import { stripTypeScriptTypes } from 'node:module'; fs.writeFileSync('setup.mjs', stripTypeScriptTypes(fs.readFileSync('setup.mts', 'utf8')));"

FROM eclipse-mosquitto:2.0.23
USER root
RUN apk add --no-cache nodejs openssl
WORKDIR /opt/fcplcn
COPY --from=build /app/setup.mjs ./setup.mjs
ENTRYPOINT ["node", "/opt/fcplcn/setup.mjs"]
