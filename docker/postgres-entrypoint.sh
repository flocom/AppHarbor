#!/bin/sh
# Entrypoint for the postgres container (POSIX sh, runs in postgres:16-alpine).
# Reads the resource budget written by the `budget` container and starts PostgreSQL
# through the official docker-entrypoint.sh (which handles initdb, POSTGRES_* env and
# dropping privileges to the postgres user) with memory settings sized to the budget.
# The budget file is parsed (KEY=<number> lines only), never sourced.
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

if load_budget "$BUDGET_FILE"; then
  source_desc=$BUDGET_FILE
else
  source_desc=defaults
  echo "postgres-entrypoint: WARNING budget file $BUDGET_FILE not found, using fallback defaults" >&2
fi

shared_buffers=$(int_or "${PG_SHARED_BUFFERS_MB:-}" 128)
effective_cache_size=$(int_or "${PG_EFFECTIVE_CACHE_SIZE_MB:-}" 512)
work_mem=$(int_or "${PG_WORK_MEM_MB:-}" 4)
maintenance_work_mem=$(int_or "${PG_MAINTENANCE_WORK_MEM_MB:-}" 64)
max_connections=$(int_or "${PG_MAX_CONNECTIONS:-}" 50)
max_worker_processes=$(int_or "${PG_MAX_WORKER_PROCESSES:-}" 4)
# Parallel query workers come out of max_worker_processes; keep them bounded.
parallel_per_gather=$((max_worker_processes / 2))
[ "$parallel_per_gather" -gt 2 ] && parallel_per_gather=2

printf '{"level":"info","msg":"resource budget","component":"postgres-entrypoint","source":"%s","budget_mem_mb":"%s","shared_buffers_mb":%s,"effective_cache_size_mb":%s,"work_mem_mb":%s,"maintenance_work_mem_mb":%s,"max_connections":%s,"max_worker_processes":%s}\n' \
  "$source_desc" "${BUDGET_MEM_MB:-?}" "$shared_buffers" "$effective_cache_size" "$work_mem" \
  "$maintenance_work_mem" "$max_connections" "$max_worker_processes"

# listen_addresses='*' only means "all interfaces of this container": the container is
# attached to the internal-only `backend` network and publishes no ports, so Postgres is
# reachable from app-host/worker only. Authentication is scram-sha-256 (image default).
exec docker-entrypoint.sh postgres \
  -c listen_addresses='*' \
  -c shared_buffers="${shared_buffers}MB" \
  -c effective_cache_size="${effective_cache_size}MB" \
  -c work_mem="${work_mem}MB" \
  -c maintenance_work_mem="${maintenance_work_mem}MB" \
  -c max_connections="$max_connections" \
  -c max_worker_processes="$max_worker_processes" \
  -c max_parallel_workers="$max_worker_processes" \
  -c max_parallel_workers_per_gather="$parallel_per_gather" \
  -c max_parallel_maintenance_workers="$parallel_per_gather" \
  -c huge_pages=off \
  -c jit=off \
  -c password_encryption=scram-sha-256 \
  -c random_page_cost=1.1 \
  -c effective_io_concurrency=200 \
  -c idle_in_transaction_session_timeout=300000 \
  -c log_min_duration_statement=1000 \
  -c log_timezone=UTC \
  -c timezone=UTC \
  "$@"
