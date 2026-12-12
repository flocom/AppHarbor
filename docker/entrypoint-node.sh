#!/bin/sh
# Entrypoint for the app-host and worker containers (POSIX sh).
#
#   entrypoint-node.sh server   -> node --max-old-space-size=$APP_HOST_MAX_OLD_SPACE_MB dist/server.js
#   entrypoint-node.sh worker   -> node --max-old-space-size=$WORKER_MAX_OLD_SPACE_MB   dist/worker.js
#   entrypoint-node.sh console  -> node --max-old-space-size=$CONSOLE_MAX_OLD_SPACE_MB  dist/console/server.js
#   entrypoint-node.sh mcp      -> node --max-old-space-size=$MCP_MAX_OLD_SPACE_MB      dist/cli/mcp.js
#   entrypoint-node.sh deployer -> node --max-old-space-size=$DEPLOYER_MAX_OLD_SPACE_MB dist/cli/deployer.js
#   entrypoint-node.sh docker-guard -> node --max-old-space-size=64 dist/cli/docker-guard.js
#   entrypoint-node.sh <cmd...> -> exec <cmd...> unchanged (e.g. `node dist/cli/migrate.js`)
#
# Reads the resource budget computed by the one-shot `budget` container from
# $BUDGET_FILE (default /run/budget/budget.env). Precedence: budget file > environment >
# built-in fallback defaults. Only KEY=<number> lines (and REDIS_NODES=host:port,...) are
# accepted; the file is parsed, never sourced, so it cannot execute anything.
set -eu

BUDGET_FILE=${BUDGET_FILE:-/run/budget/budget.env}
ROLE=${1:-server}

load_budget() {
  [ -r "$1" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in '' | '#'*) continue ;; esac
    key=${line%%=*}
    val=${line#*=}
    val=${val#\"}
    val=${val%\"}
    case $key in '' | *[!A-Z0-9_]*) continue ;; esac
    # The one non-numeric fact: the Redis node list (host:port,host:port), strictly filtered.
    if [ "$key" = REDIS_NODES ]; then
      case $val in '' | *[!A-Za-z0-9.:,-]*) continue ;; esac
      export "$key=$val"
      continue
    fi
    case $val in '' | *[!0-9.]*) continue ;; esac
    export "$key=$val"
  done <"$1"
  return 0
}

# int_or VALUE DEFAULT -> VALUE truncated to an integer if it is a positive number, else DEFAULT
int_or() {
  v=${1%%.*}
  case $v in '' | *[!0-9]*) echo "$2" ;; *) if [ "$v" -gt 0 ]; then echo "$v"; else echo "$2"; fi ;; esac
}

if load_budget "$BUDGET_FILE"; then
  source_desc=$BUDGET_FILE
else
  source_desc=defaults
  # Only the long-running roles care (a one-off command such as `node dist/cli/migrate.js`
  # passes through unchanged and does not need the budget).
  case $ROLE in
    server | worker | console | mcp | deployer | docker-guard)
      echo "entrypoint-node: WARNING budget file $BUDGET_FILE not found, using fallback defaults" >&2
      ;;
  esac
fi

APP_HOST_MAX_OLD_SPACE_MB=$(int_or "${APP_HOST_MAX_OLD_SPACE_MB:-}" 384)
WORKER_MAX_OLD_SPACE_MB=$(int_or "${WORKER_MAX_OLD_SPACE_MB:-}" 256)
DEPLOYER_MAX_OLD_SPACE_MB=$(int_or "${DEPLOYER_MAX_OLD_SPACE_MB:-}" 256)
CONSOLE_MAX_OLD_SPACE_MB=$(int_or "${CONSOLE_MAX_OLD_SPACE_MB:-}" 128)
MCP_MAX_OLD_SPACE_MB=$(int_or "${MCP_MAX_OLD_SPACE_MB:-}" 128)
PG_POOL_MAX=$(int_or "${PG_POOL_MAX:-}" 5)
UV_THREADPOOL_SIZE=$(int_or "${UV_THREADPOOL_SIZE:-}" 4)
APP_HOST_WORKERS=$(int_or "${APP_HOST_WORKERS:-}" 1)
case ${BUDGET_CPU:-} in '' | *[!0-9.]* | .*) BUDGET_CPU=1 ;; esac
export PG_POOL_MAX UV_THREADPOOL_SIZE APP_HOST_WORKERS BUDGET_CPU

case $ROLE in
  server) heap=$APP_HOST_MAX_OLD_SPACE_MB script=dist/server.js ;;
  worker) heap=$WORKER_MAX_OLD_SPACE_MB script=dist/worker.js ;;
  console)
    # The admin console is a small, low-traffic service: its own heap cap and a tiny pool.
    heap=$CONSOLE_MAX_OLD_SPACE_MB script=dist/console/server.js
    PG_POOL_MAX=$(int_or "${CONSOLE_PG_POOL_MAX:-}" 3)
    export PG_POOL_MAX
    ;;
  mcp)
    # Remote MCP server (claude.ai connector): small, low traffic, same tiny pool as the console.
    heap=$MCP_MAX_OLD_SPACE_MB script=dist/cli/mcp.js
    PG_POOL_MAX=$(int_or "${MCP_PG_POOL_MAX:-}" 3)
    export PG_POOL_MAX
    ;;
  deployer) heap=$DEPLOYER_MAX_OLD_SPACE_MB script=dist/cli/deployer.js ;;
  docker-guard) heap=64 script=dist/cli/docker-guard.js ;;
  *) exec "$@" ;;
esac

printf '{"level":"info","msg":"resource budget","component":"entrypoint","role":"%s","source":"%s","host_mem_mb":"%s","host_cpus":"%s","budget_mem_mb":"%s","budget_cpu":"%s","max_old_space_mb":%s,"app_host_workers":%s,"pg_pool_max":%s,"uv_threadpool_size":%s}\n' \
  "$ROLE" "$source_desc" "${HOST_MEM_MB:-?}" "${HOST_CPUS:-?}" "${BUDGET_MEM_MB:-?}" "$BUDGET_CPU" \
  "$heap" "$APP_HOST_WORKERS" "$PG_POOL_MAX" "$UV_THREADPOOL_SIZE"

exec node --max-old-space-size="$heap" "$script"
