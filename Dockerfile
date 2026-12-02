# syntax=docker/dockerfile:1

# Node 24 LTS sobre Alpine (musl): la base oficial más pequeña (~55 MB) para Next.js.
ARG NODE_IMAGE=node:24-alpine

# ── 1. Dependencias ──────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS deps
# Sin toolchain: better-sqlite3 v13 ya trae el binario precompilado para musl (linuxmusl-x64)
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: evita que npm intente "node-gyp rebuild" de better-sqlite3
#   (necesitaría Python + g++); el paquete ya trae prebuilds/linuxmusl-x64.node.
# cache mount: las descargas de npm se guardan entre builds (la red de Docker es lenta)
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts

# ── 2. Build → /dist ─────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build \
 && mkdir -p /dist/.next \
 && cp -r .next/standalone/. /dist/ \
 && cp -r .next/static /dist/.next/static \
 && cp -r public /dist/public \
 && rm -rf /dist/data

# ── 3. Runtime mínimo ────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

COPY --from=builder --chown=node:node /dist ./
RUN mkdir -p /app/data && chown node:node /app/data

# La base SQLite (data/disks.db) vive en un volumen para no perderse
VOLUME ["/app/data"]

USER node
EXPOSE 3000
CMD ["node", "server.js"]
