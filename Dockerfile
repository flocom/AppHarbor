# Shopify App Host image (app-host, worker, admin console and the one-shot budget container all use it).
# Multi-arch: node:22-bookworm-slim is published for linux/amd64 and linux/arm64, so this
# builds natively on Oracle Cloud Ampere (arm64) hosts. No native addons are required.
#
# Stages: deps (all deps) -> build (tsc -> dist/) -> prod-deps (runtime deps only) -> runtime.
#
# Cross-builds: deps/build/prod-deps run on the BUILD platform ($BUILDPLATFORM) because their
# output is architecture-independent (plain JS, no native addons), so a multi-arch CI build
# (linux/amd64 + linux/arm64) only emulates the tiny runtime stage under QEMU.
#
# No `# syntax=` line on purpose: the Dockerfile frontend built into BuildKit is used, so a build
# does not fetch an extra (unpinned) frontend image from Docker Hub.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS base
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

# --- deps: full dependency tree (dev deps needed for the TypeScript build) ---
FROM base AS deps
COPY package.json package-lock.json ./
# --ignore-scripts: no dependency lifecycle script runs during the build (supply-chain hardening;
# nothing in the tree needs one: esbuild finds its platform binary without its postinstall).
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts

# --- build: compile src/ -> dist/ ---
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY scripts/build-console-web.mjs ./scripts/
COPY src ./src
# tsc -> dist/, then the admin console front-end (esbuild) -> dist/console/public (hashed assets).
RUN npm run build

# --- prod-deps: production dependencies only (equivalent to pruning dev deps, but cleaner
#     because nothing from the build stage leaks into node_modules) ---
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts

# --- runtime (target platform) ---
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    TZ=UTC \
    PORT=3000 \
    APPS_DIR=/app/apps

# /run/budget is the mount point of the `budget` named volume. Creating it here, owned by
# `node`, makes Docker initialise the empty volume with that ownership so the budget
# container (running as `node`) can write budget.env into it.
# /app/apps is the mount point of the read-only ./apps bind mount.
# /run/docker-guard, /run/caddy-apps and /var/lib/appharbor/work are mount points of the
# deployer / docker-guard volumes (same ownership trick).
# The runtime never needs a package manager: removing npm, npx, corepack and yarn shrinks the
# attack surface (and drops their bundled dependencies from vulnerability scans).
# This is the only RUN of the runtime stage (emulated under QEMU for arm64 in CI): it comes
# before the application files so that it stays cached from one commit to the next.
RUN mkdir -p /run/budget /app/apps /run/docker-guard /run/caddy-apps /var/lib/appharbor/work \
 && chown node:node /run/budget /run/docker-guard /run/caddy-apps /var/lib/appharbor/work \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Application files stay owned by root: the non-root `node` user can read but not modify them.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY --chmod=0755 docker/entrypoint-node.sh /usr/local/bin/entrypoint-node.sh

# Revision the image was built from (CI passes the short commit SHA); reported by the deployer.
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION}

USER node
EXPOSE 3000

# PID 1 signal handling / zombie reaping: compose sets `init: true` (docker-init, i.e. tini).
# The entrypoint `exec`s node, so SIGTERM reaches the Node process directly either way.
ENTRYPOINT ["/usr/local/bin/entrypoint-node.sh"]
CMD ["server"]
