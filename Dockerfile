# syntax=docker/dockerfile:1.7
#
# Shopify App Host image (app-host, worker and the one-shot budget container all use it).
# Multi-arch: node:22-bookworm-slim is published for linux/amd64 and linux/arm64, so this
# builds natively on Oracle Cloud Ampere (arm64) hosts. No native addons are required.
#
# Stages: deps (all deps) -> build (tsc -> dist/) -> prod-deps (runtime deps only) -> runtime.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS base
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

# --- deps: full dependency tree (dev deps needed for the TypeScript build) ---
FROM base AS deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

# --- build: compile src/ -> dist/ ---
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# --- prod-deps: production dependencies only (equivalent to pruning dev deps, but cleaner
#     because nothing from the build stage leaks into node_modules) ---
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

# --- runtime ---
FROM base AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    APPS_DIR=/app/apps

# Application files stay owned by root: the non-root `node` user can read but not modify them.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY --chmod=0755 docker/entrypoint-node.sh /usr/local/bin/entrypoint-node.sh

# /run/budget is the mount point of the `budget` named volume. Creating it here, owned by
# `node`, makes Docker initialise the empty volume with that ownership so the budget
# container (running as `node`) can write budget.env into it.
# /app/apps is the mount point of the read-only ./apps bind mount.
RUN mkdir -p /run/budget /app/apps \
 && chown node:node /run/budget

USER node
EXPOSE 3000

# PID 1 signal handling / zombie reaping: compose sets `init: true` (docker-init, i.e. tini).
# The entrypoint `exec`s node, so SIGTERM reaches the Node process directly either way.
ENTRYPOINT ["/usr/local/bin/entrypoint-node.sh"]
CMD ["server"]
