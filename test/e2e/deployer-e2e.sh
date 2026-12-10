#!/usr/bin/env bash
# Deployer end-to-end test on a real Docker daemon.
#
#   test/e2e/deployer-e2e.sh <env-file> [override-file...]
#
# Brings up the platform stack under its own compose project (default: deployer-test) with the
# fake GitHub (test/e2e/fake-github.mjs), runs test/e2e/run.ts, then removes ONLY what it created:
# the compose project (containers, networks, volumes) and the app containers / networks / images
# of the E2E apps. Never prunes globally, never touches other projects.
#
# The env file must define at least: APP_IMAGE, POSTGRES_PASSWORD, REDIS_PASSWORD,
# TOKEN_ENCRYPTION_KEYS, PUBLIC_URL, CLOUDFLARE_TUNNEL_TOKEN, PG_PLATFORM_ADMIN_PASSWORD,
# FAKE_GITHUB_TOKEN. Override files (kept outside the repo) adapt the stack to the host, e.g.
# `cgroup_parent: !reset null` where the shopify-apps.slice does not exist, and must add the
# `fake-github` service and point the deployer at it (GITHUB_API_BASE, NODE_ENV=test).
#
# KEEP=1 leaves the stack running for inspection.
set -euo pipefail

env_file=${1:?usage: deployer-e2e.sh <env-file> [override-file...]}
shift
project=${E2E_PROJECT:-deployer-test}
root=$(cd "$(dirname "$0")/../.." && pwd)

compose_args=(-p "$project" --env-file "$env_file" -f "$root/docker-compose.yml")
for f in "$@"; do compose_args+=(-f "$f"); done
dc() { docker compose "${compose_args[@]}" "$@"; }

cleanup() {
  if [[ ${KEEP:-0} == 1 ]]; then
    echo "KEEP=1: stack $project left running"
    return
  fi
  echo "cleaning up project $project"
  dc down -v --remove-orphans --timeout 30 >/dev/null 2>&1 || true
  for slug in shop-a shop-b shop-c ghost; do
    mapfile -t ids < <(docker ps -aq --filter "label=appharbor.app=$slug")
    ((${#ids[@]})) && docker rm -f "${ids[@]}" >/dev/null 2>&1
    docker network rm "appnet-$slug" >/dev/null 2>&1 || true
    mapfile -t imgs < <(docker images -q --filter "label=appharbor.app=$slug" | sort -u)
    ((${#imgs[@]})) && docker rmi -f "${imgs[@]}" >/dev/null 2>&1
  done
  return 0
}
trap cleanup EXIT

up() {
  local i
  for i in 1 2 3 4; do
    if dc up -d "$@"; then return 0; fi
    echo "compose up failed (attempt $i), retrying (registry rate limits)..." >&2
    sleep $((i * 15))
  done
  return 1
}

# The HA data layer (Patroni + etcd, Redis + Sentinel, both HAProxy) and both proxies: the
# deployer provisions ACL users on every Redis node and reloads every proxy.
up budget etcd pg-1 pg-2 redis-1 redis-2 sentinel-1 sentinel-2 sentinel-3 haproxy-1 haproxy-2 \
  app-host-blue proxy proxy-2 fake-github docker-guard deployer
echo "waiting for the deployer heartbeat..."
for _ in $(seq 1 60); do
  if dc exec -T deployer test -f /tmp/deployer-heartbeat 2>/dev/null; then break; fi
  sleep 2
done

cd "$root"
E2E_ENV_FILE="$env_file" E2E_PROJECT="$project" npx tsx test/e2e/run.ts
