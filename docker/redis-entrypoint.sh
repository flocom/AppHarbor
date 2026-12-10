#!/bin/sh
# Entrypoint for the redis container (POSIX sh, runs in redis:7 (bookworm)).
# Reads the resource budget written by the `budget` container and starts redis-server
# through the official docker-entrypoint.sh (which chowns /data and drops to the redis user).
# The budget file is parsed (KEY=<number> lines only), never sourced.
#
# Persistence:
#   * AOF (appendonly yes, appendfsync everysec) is the primary persistence: at most ~1s of
#     writes can be lost on a crash. Redis 7 uses a multi-part AOF with an RDB preamble.
#   * RDB snapshots are ALSO kept, but infrequently (save 3600 1 / 300 100). dump.rdb is
#     written to a temp file and atomically renamed, so it is always a consistent single file
#     that a file-level backup of the redisdata volume can copy safely at any time, and it is
#     a second, independent recovery path if the AOF is ever damaged. The cost is an
#     occasional fork (copy-on-write memory) which is small at these sizes.
#
# The password is passed in a private config file rather than `--requirepass` on the
# command line so it does not show up in `ps` / /proc/<pid>/cmdline on the host.
# Use an alphanumeric/hex password (e.g. `openssl rand -hex 32`).
set -eu

BUDGET_FILE=${BUDGET_FILE:-/run/budget/budget.env}

load_budget() {
  [ -r "$1" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in '' | '#'*) continue ;; esac
    key=${line%%=*}
    val=${line#*=}
    val=${val#\"}
    val=${val%\"}
    case $key in '' | *[!A-Z0-9_]*) continue ;; esac
    case $val in '' | *[!0-9.]*) continue ;; esac
    export "$key=$val"
  done <"$1"
  return 0
}

int_or() {
  v=${1%%.*}
  case $v in '' | *[!0-9]*) echo "$2" ;; *) if [ "$v" -gt 0 ]; then echo "$v"; else echo "$2"; fi ;; esac
}

if [ -z "${REDIS_PASSWORD:-}" ]; then
  echo "redis-entrypoint: ERROR REDIS_PASSWORD is empty; refusing to start an unauthenticated Redis" >&2
  exit 1
fi

if load_budget "$BUDGET_FILE"; then
  source_desc=$BUDGET_FILE
else
  source_desc=defaults
  echo "redis-entrypoint: WARNING budget file $BUDGET_FILE not found, using fallback defaults" >&2
fi

maxmemory=$(int_or "${REDIS_MAXMEMORY_MB:-}" 64)

printf '{"level":"info","msg":"resource budget","component":"redis-entrypoint","source":"%s","budget_mem_mb":"%s","maxmemory_mb":%s,"maxmemory_policy":"noeviction"}\n' \
  "$source_desc" "${BUDGET_MEM_MB:-?}" "$maxmemory"

# Private config file holding only the password (escape \ and " for redis' quoted strings).
auth_conf=/tmp/redis-auth.conf
umask 077
escaped=$(printf '%s' "$REDIS_PASSWORD" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')
printf 'requirepass "%s"\n' "$escaped" >"$auth_conf"
if [ "$(id -u)" = 0 ]; then
  chown redis:redis "$auth_conf"
fi
unset escaped

exec docker-entrypoint.sh redis-server "$auth_conf" \
  --dir /data \
  --appendonly yes \
  --appendfsync everysec \
  --save "3600 1 300 100" \
  --maxmemory "${maxmemory}mb" \
  --maxmemory-policy noeviction \
  "$@"
