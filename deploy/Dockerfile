# syntax=docker/dockerfile:1
#
# NAIS3 server image: the main process bundle (out/server) on plain Node, the web client
# (out/server-client) and resources/. Build from the repository root:
#
#   docker build -f deploy/Dockerfile -t nais3 .
#   docker build -f deploy/Dockerfile --build-arg NODE_VERSION=24 -t nais3:node24 .
#
# NODE_VERSION is the Node major the server runs on (runtime stage). BUILD_NODE_VERSION only runs
# pnpm and Vite, which need Node >= 22.13 (pnpm 11). Nothing is compiled: better-sqlite3 13 ships
# N-API binaries and sharp's libvips comes as the @img/sharp-linux-x64 prebuilt package, so a
# higher runtime Node needs no rebuild. Node 22 is the lowest that works: better-sqlite3 13
# declares Node >= 22, and its binary crashes on load under Node 20.
#
# Runs as any uid/gid (compose sets user: "1026:100") with a read-only root filesystem: the
# server writes only to NAIS_DATA_DIR (/data) and the image needs nothing else but /tmp.

ARG NODE_VERSION=22
ARG BUILD_NODE_VERSION=22

# --- build: install from the lockfile without Electron, build the bundles -------------------
FROM node:${BUILD_NODE_VERSION}-bookworm-slim AS build
ENV CI=true
WORKDIR /src

# The pnpm version the repository pins (package.json "packageManager")
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global --no-audit --no-fund \
      "pnpm@$(node -p "require('./package.json').packageManager.replace(/^pnpm@/, '').split('+')[0]")" \
 && pnpm --version

# --ignore-scripts skips the root postinstall (Electron download and the Electron-ABI rebuild of
# better-sqlite3) and every package's install script. The server needs none of them: native
# code comes prebuilt (see above) and Vite's own native parts are platform packages.
# BuildKit cache mount reuses the pnpm store across lockfile updates.
RUN --mount=type=cache,id=nais3-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --ignore-scripts --store-dir /pnpm-store

# Collect runtime native deps before copying source so code-only edits reuse this layer
COPY deploy/collect-runtime-deps.mjs ./deploy/collect-runtime-deps.mjs
RUN node deploy/collect-runtime-deps.mjs /src /runtime

COPY . .
RUN set -e; \
    pnpm run build:server & p1=$!; \
    pnpm run build:server-client & p2=$!; \
    wait "$p1"; wait "$p2"

# --- runtime ----------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime

LABEL org.opencontainers.image.title="NAIS3 server" \
      org.opencontainers.image.description="NAIS3 (NovelAI Image Studio 3) as a web server" \
      org.opencontainers.image.licenses="GPL-3.0"

WORKDIR /app
# Place lockfile-only native deps and static resources before app bundles so code-only edits
# reuse the heavy layers in BuildKit cache, GHCR pushes, and NAS pulls.
COPY --from=build /runtime/node_modules ./node_modules

# Fail the build if a native module does not load on this Node (sharp must be the native build:
# the image has no WebAssembly fallback). /data is only a mount point; a bind mount owned by the
# container's uid replaces it.
# One process per module, so a crash names the module that caused it.
RUN node -e " \
      const Database = require('better-sqlite3'); \
      const row = new Database(':memory:').prepare('select sqlite_version() as v').get(); \
      console.log('node', process.version, 'better-sqlite3 ok, sqlite', row.v); \
    " \
 && node -e " \
      const sharp = require('sharp'); \
      console.log('node', process.version, 'sharp ok', sharp.versions.sharp, 'vips', sharp.versions.vips); \
    " \
 && install -d -o node -g node -m 0755 /data

COPY --from=build /src/resources ./resources
COPY deploy/healthcheck.cjs ./healthcheck.cjs
# Files stay root-owned and world-readable, so any uid can run them and none can change them
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/out/server ./out/server
COPY --from=build /src/out/server-client ./out/server-client

# MALLOC_ARENA_MAX: glibc gives each thread (tag-search and tokenizer workers, libvips) its own
# malloc arena and rarely returns their freed memory. Two arenas keep the process smaller under the
# NAS's tight mem_limit: in a run of three rounds of worker use and 20 thumbnails each on Node 22 /
# glibc, the peak RSS went from 484 to 399 MB and the RSS after the workers retired from 272 to
# 186 MB. Compose can override it like any other variable.
ENV NAIS_DATA_DIR=/data \
    NAIS_HOST=0.0.0.0 \
    NAIS_PORT=8080 \
    HOME=/tmp \
    MALLOC_ARENA_MAX=2

# Default non-root user; compose overrides it with the NAS owner of the data folders
USER node
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "/app/healthcheck.cjs"]

# Exec form: Node is PID 1 and receives docker stop's SIGTERM itself. The server handles it
# (src/server/main.ts: close HTTP, quit, close the database) and starts no child processes.
CMD ["node", "out/server/index.js"]
