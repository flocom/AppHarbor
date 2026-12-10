#!/bin/bash
# Entrypoint of the pg-1 / pg-2 containers: renders the Patroni and pgBackRest configuration
# into the private tmpfs /run/patroni and /run/pgbackrest (mode 0600, never on disk), then execs
# Patroni, which runs PostgreSQL.
#
# Inputs (environment, set by docker-compose.yml from .env):
#   PATRONI_NAME              member name = container hostname (pg-1 | pg-2)
#   PATRONI_SCOPE             cluster name in etcd (apphost-pg<major>)
#   PATRONI_ETCD3_HOSTS       etcd:2379
#   PATRONI_SUPERUSER_PASSWORD, PATRONI_REPLICATION_PASSWORD, PATRONI_REWIND_PASSWORD,
#   PATRONI_RESTAPI_PASSWORD  read by Patroni itself (never written to a file)
#   APPHOST_DB_PASSWORD, PG_PLATFORM_ADMIN_PASSWORD   used once by post-bootstrap.sh
#   BACKUP_CIPHER_PASS        pgBackRest repository encryption passphrase
#   BACKUP_RETENTION_FULL     full backups kept (default 2)
#   PG_SYNC_MODE              on (default) | off: Patroni synchronous_mode at bootstrap
#   BACKUP_STANZA             pgBackRest stanza (default apphost-pg<major>)
#   budget file /run/budget/budget.env (PG_* sizes; parsed, never sourced)
set -euo pipefail

: "${PATRONI_NAME:?PATRONI_NAME must be set}"
: "${PATRONI_SCOPE:?PATRONI_SCOPE must be set}"
: "${PATRONI_SUPERUSER_PASSWORD:?missing}"
: "${PATRONI_REPLICATION_PASSWORD:?missing}"
: "${PATRONI_RESTAPI_PASSWORD:?missing}"
: "${BACKUP_CIPHER_PASS:?BACKUP_CIPHER_PASS must be set (pgBackRest repository encryption)}"

BUDGET_FILE=${BUDGET_FILE:-/run/budget/budget.env}
DATA_ROOT=/var/lib/postgresql/data
# One data directory per MAJOR inside the node volume (pg16, pg17, ...): a major upgrade
# initialises a new directory next to the old one, which stays untouched for a rollback.
# PG_MAJOR is set by the official postgres image.
: "${PG_MAJOR:?PG_MAJOR must be set (official postgres image)}"
PGDATA_DIR=$DATA_ROOT/pg${PG_MAJOR}
SPOOL_DIR=$DATA_ROOT/spool-pg${PG_MAJOR}
RUN_DIR=/run/patroni
BR_DIR=/run/pgbackrest
STANZA=${BACKUP_STANZA:-apphost-pg${PG_MAJOR}}

log() { printf '{"level":"info","component":"patroni-entrypoint","node":"%s","msg":"%s"}\n' "$PATRONI_NAME" "$*"; }

load_budget() {
  local line key val
  [[ -r $1 ]] || return 1
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ ^([A-Z0-9_]+)=\"?([0-9.]+)\"?$ ]] || continue
    key=${BASH_REMATCH[1]}
    val=${BASH_REMATCH[2]}
    export "$key=$val"
  done <"$1"
}

int_or() {
  local v=${1%%.*}
  if [[ $v =~ ^[0-9]+$ && $v -gt 0 ]]; then echo "$v"; else echo "$2"; fi
}

if load_budget "$BUDGET_FILE"; then src=$BUDGET_FILE; else
  src=defaults
  echo "patroni-entrypoint: WARNING budget file $BUDGET_FILE not found, using fallback defaults" >&2
fi

shared_buffers=$(int_or "${PG_SHARED_BUFFERS_MB:-}" 128)
effective_cache_size=$(int_or "${PG_EFFECTIVE_CACHE_SIZE_MB:-}" 512)
work_mem=$(int_or "${PG_WORK_MEM_MB:-}" 4)
maintenance_work_mem=$(int_or "${PG_MAINTENANCE_WORK_MEM_MB:-}" 64)
max_connections=$(int_or "${PG_MAX_CONNECTIONS:-}" 100)
max_worker_processes=$(int_or "${PG_MAX_WORKER_PROCESSES:-}" 4)
# PostgreSQL 16 reserved_connections: slots only roles granted pg_use_reserved_connections (the
# platform's apphost and platform_admin, post-bootstrap.sh / the updater) may use, so deployed
# apps (CONNECTION LIMIT 20 per role) can never take every slot and lock the platform out.
# ~20% of max_connections, 5..20, and always leaving room: superuser_reserved_connections (3) +
# reserved_connections must stay below max_connections or PostgreSQL refuses to start.
reserved_connections=$(int_or "${PG_RESERVED_CONNECTIONS:-}" $((max_connections / 5)))
((reserved_connections > 20)) && reserved_connections=20
((reserved_connections < 5)) && reserved_connections=5
((reserved_connections + 3 + 10 > max_connections)) && reserved_connections=$((max_connections > 18 ? max_connections - 13 : 0))
parallel_per_gather=$((max_worker_processes / 2))
((parallel_per_gather > 2)) && parallel_per_gather=2
retention_full=$(int_or "${BACKUP_RETENTION_FULL:-}" 2)
# Upper bound (MB) of the WAL a replication slot may pin in pg_wal. Without it a replica that is
# registered but not consuming (crash-looping, stuck) makes the primary keep every WAL segment
# until the disk is full and PostgreSQL stops. Past the bound the slot is invalidated; the
# replica then catches up from the WAL archive (restore_command) or is re-cloned by Patroni.
max_slot_wal_keep=$(int_or "${PG_MAX_SLOT_WAL_KEEP_SIZE_MB:-}" 4096)
case ${PG_SYNC_MODE:-on} in off | false | 0) sync_mode=false ;; *) sync_mode=true ;; esac

log "resource budget source=$src shared_buffers_mb=$shared_buffers max_connections=$max_connections reserved_connections=$reserved_connections work_mem_mb=$work_mem sync_mode=$sync_mode"

umask 077
mkdir -p "$RUN_DIR" "$BR_DIR" "$SPOOL_DIR"
chmod 0700 "$DATA_ROOT" 2>/dev/null || true

# --- pgBackRest -----------------------------------------------------------------------------
# One repository (repo1) on the `pgbackrest` volume shared by both nodes; only the current
# primary archives WAL and takes backups. Encrypted client-side (aes-256-cbc). Off-site copies
# are made from that encrypted repository by scripts/pg-backup.sh (the database nodes have no
# route to the internet).
cat >"$BR_DIR/pgbackrest.conf" <<EOF
[global]
repo1-path=/var/lib/pgbackrest
repo1-cipher-type=aes-256-cbc
repo1-cipher-pass=${BACKUP_CIPHER_PASS}
repo1-retention-full=${retention_full}
repo1-retention-full-type=count
start-fast=y
compress-type=zst
process-max=2
archive-async=y
archive-push-queue-max=2GiB
archive-get-queue-max=256MiB
spool-path=${SPOOL_DIR}
lock-path=/tmp/pgbackrest
log-path=/tmp/pgbackrest-log
log-level-console=info
log-level-file=off
log-level-stderr=off

[${STANZA}]
pg1-path=${PGDATA_DIR}
pg1-socket-path=/var/run/postgresql
pg1-user=postgres
EOF
chmod 0600 "$BR_DIR/pgbackrest.conf"
export PGBACKREST_CONFIG=$BR_DIR/pgbackrest.conf

# Maintenance mode (scripts/pg-major-upgrade.sh while it restores the dump into a new cluster):
# no client may connect over TCP, only the local superuser and the replication user.
if [[ ${PG_MAINTENANCE:-0} == 1 ]]; then
  log "MAINTENANCE MODE: client connections are rejected"
  client_hba="    - host all all 0.0.0.0/0 reject
    - host all all ::/0 reject"
else
  client_hba="    # Per-app roles (members of appharbor_apps, created by the deployer): only their own
    # database (same name as the role), nothing else. platform_admin holds ADMIN OPTION on the
    # group, which makes it a member too: its own rule must come first.
    - host all platform_admin all scram-sha-256
    - host sameuser +appharbor_apps all scram-sha-256
    - host all +appharbor_apps all reject
    - host all all 0.0.0.0/0 scram-sha-256
    - host all all ::/0 scram-sha-256"
fi

# --- Patroni ----------------------------------------------------------------------------------
# Secrets are NOT in this file: Patroni reads PATRONI_*_PASSWORD from its environment.
cat >"$RUN_DIR/patroni.yml" <<EOF
scope: ${PATRONI_SCOPE}
namespace: /service/
name: ${PATRONI_NAME}

log:
  level: INFO
  format: '%(asctime)s %(levelname)s: %(message)s'

restapi:
  listen: 0.0.0.0:8008
  connect_address: ${PATRONI_NAME}:8008
  # Basic auth (PATRONI_RESTAPI_USERNAME/PASSWORD) protects the unsafe endpoints
  # (switchover, restart, reinitialize, config). GET /primary, /replica, /health stay open for
  # the HAProxy health checks; the API is only reachable on the internal backend network.
  authentication:
    username: ${PATRONI_RESTAPI_USERNAME:-patroni}

etcd3:
  hosts: ${PATRONI_ETCD3_HOSTS:-etcd:2379}

bootstrap:
  dcs:
    # Failover detection: a vanished primary loses its leader key after ttl seconds.
    ttl: 20
    loop_wait: 5
    retry_timeout: 5
    maximum_lag_on_failover: 1048576
    # The primary keeps running while etcd is unreachable (e.g. etcd restarting for an update)
    # as long as it can reach every member's REST API.
    failsafe_mode: true
    # Synchronous replication: a COMMIT is acknowledged once the replica has it, so a failover
    # never loses an acknowledged transaction. Not strict: when the replica is down the primary
    # keeps accepting writes (availability first on a single host).
    synchronous_mode: ${sync_mode}
    synchronous_mode_strict: false
    postgresql:
      use_pg_rewind: true
      use_slots: true
      parameters:
        max_connections: ${max_connections}
        max_worker_processes: ${max_worker_processes}
        max_wal_senders: 10
        max_replication_slots: 10
        wal_level: replica
        wal_log_hints: 'on'
        hot_standby: 'on'
        wal_keep_size: 512MB
        archive_mode: 'on'
        archive_command: 'pgbackrest --config=${BR_DIR}/pgbackrest.conf --stanza=${STANZA} archive-push %p'
        archive_timeout: 300
        password_encryption: scram-sha-256
  initdb:
    - encoding: UTF8
    - locale: C.UTF-8
    - data-checksums
    - auth-local: peer
    - auth-host: scram-sha-256
  post_bootstrap: /usr/local/lib/patroni/post-bootstrap.sh

postgresql:
  listen: 0.0.0.0:5432
  connect_address: ${PATRONI_NAME}:5432
  data_dir: ${PGDATA_DIR}
  pgpass: ${RUN_DIR}/pgpass
  use_unix_socket: true
  authentication:
    superuser:
      username: postgres
    replication:
      username: ${PATRONI_REPLICATION_USERNAME:-replicator}
    rewind:
      username: ${PATRONI_REWIND_USERNAME:-rewinder}
  pg_hba:
    # The superuser only exists for local (unix socket, peer) use inside the container.
    - local all postgres peer
    - local replication postgres peer
    - host all postgres 0.0.0.0/0 reject
    - host all postgres ::/0 reject
    - host replication ${PATRONI_REPLICATION_USERNAME:-replicator} 0.0.0.0/0 scram-sha-256
${client_hba}
  create_replica_methods:
    - basebackup
  basebackup:
    - checkpoint: fast
  # A replica that fell behind what the primary still has in pg_wal (slot invalidated by
  # max_slot_wal_keep_size, long outage) fetches the missing segments from the encrypted
  # repository on the shared pgbackrest volume; pg_rewind uses it too (--restore-target-wal).
  recovery_conf:
    restore_command: 'pgbackrest --config=${BR_DIR}/pgbackrest.conf --stanza=${STANZA} archive-get %f "%p"'
  remove_data_directory_on_rewind_failure: true
  remove_data_directory_on_diverged_timelines: true
  parameters:
    unix_socket_directories: /var/run/postgresql
    shared_buffers: ${shared_buffers}MB
    effective_cache_size: ${effective_cache_size}MB
    work_mem: ${work_mem}MB
    maintenance_work_mem: ${maintenance_work_mem}MB
    max_parallel_workers: ${max_worker_processes}
    max_parallel_workers_per_gather: ${parallel_per_gather}
    max_parallel_maintenance_workers: ${parallel_per_gather}
    huge_pages: 'off'
    jit: 'off'
    random_page_cost: 1.1
    effective_io_concurrency: 200
    idle_in_transaction_session_timeout: 300000
    max_slot_wal_keep_size: ${max_slot_wal_keep}MB
    reserved_connections: ${reserved_connections}
    tcp_keepalives_idle: 30
    tcp_keepalives_interval: 10
    tcp_keepalives_count: 3
    log_min_duration_statement: 1000
    log_timezone: UTC
    timezone: UTC
  callbacks: {}

watchdog:
  mode: 'off'

tags:
  nofailover: false
  noloadbalance: false
  clonefrom: false
  nosync: false
EOF
chmod 0600 "$RUN_DIR/patroni.yml"

# For `docker compose exec pg-N patronictl ...` and `pgha` (they read the same file).
export PATRONICTL_CONFIG_FILE=$RUN_DIR/patroni.yml

exec patroni "$RUN_DIR/patroni.yml"
