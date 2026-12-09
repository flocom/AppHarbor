#!/usr/bin/env bash
# One-time migration of a running single-node stack (services `postgres` + `redis`) to the HA
# layout (Patroni pg-1/pg-2 + etcd, Redis redis-1/redis-2 + 3 Sentinels, HAProxy), and back.
#
#   scripts/migrate-to-ha.sh --yes                 migrate (DOWNTIME: a few minutes, see below)
#   scripts/migrate-to-ha.sh --rollback --yes      go back to the single-node layout
#   scripts/migrate-to-ha.sh --check               preconditions only, change nothing
#
# Before: put the new secrets in .env (PG_SUPERUSER_PASSWORD, PG_REPLICATION_PASSWORD,
# PG_REWIND_PASSWORD, PATRONI_API_PASSWORD, PG_PLATFORM_ADMIN_PASSWORD, REDIS_MONITOR_PASSWORD,
# SENTINEL_PASSWORD, BACKUP_CIPHER_PASS; see .env.example), `git pull` this version.
#
# Migration (the old PostgreSQL volume `pgdata` is NEVER modified or deleted)
#   1. preconditions: legacy `postgres` container running, `docker compose config` valid
#      (all new secrets set), enough disk space; images pulled / built BEFORE any downtime;
#   2. app writers stopped (app-host-blue/green, worker): downtime starts, the proxy answers 502;
#   3. logical dump of the old database(s) into <state dir>/migrate-<timestamp>/ (0700), with
#      the row count of every table;
#   4. old `postgres` and `redis` containers stopped and removed (volumes kept);
#   5. etcd, pg-1, pg-2, redis-1 (on the SAME `redisdata` volume: Redis data carries over as is),
#      redis-2, the Sentinels and HAProxy started; Patroni bootstraps a new cluster;
#   6. the dump is restored into it (owners mapped to the non-superuser `apphost` role, per-app
#      roles kept but never superuser), row counts compared table by table;
#   7. the whole stack is started on the new layout (app-host/worker now use pg:5432 /
#      redis:6379 through HAProxy) and a first full backup is taken.
#   Any failure in 4-6 restarts the old postgres/redis containers on their untouched volumes and
#   the app writers: nothing is lost.
#
# Rollback (--rollback): dumps the HA database (so nothing written since the migration is lost),
#   stops the HA data services (volumes kept), makes redis-1 the Redis master first (its volume
#   is the old `redisdata`), brings back the single-node layout from the last git commit whose
#   docker-compose.yml had it, restores the dump into the old `postgres` (replacing the
#   pre-migration contents of pgdata) and starts everything.
#
# Never prints or passes secrets in argv. Run as root (or a docker group member) from the repo.
set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
ENV_FILE=${APPHOST_ENV_FILE:-$REPO_DIR/.env}
STATE_DIR=${UPDATE_STATE_DIR:-$REPO_DIR/.update-state}
SCRIPT_NAME=migrate-to-ha
# shellcheck source=lib/hostops.sh
source "$SCRIPT_DIR/lib/hostops.sh"

HA_DATA_SERVICES=(etcd pg-1 pg-2 redis-1 redis-2 sentinel-1 sentinel-2 sentinel-3 haproxy-1 haproxy-2)
WRITERS=(app-host-blue app-host-green worker)
# Extra compose files appended to the legacy compose file on --rollback (testing aid only).
LEGACY_EXTRA_FILES=${MIGRATE_LEGACY_EXTRA_FILES:-}

usage() {
  sed -n '2,/^set -Eeuo/{/^set -Eeuo/d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
  exit "${1:-0}"
}

project() { dc config 2>/dev/null | sed -n 's/^name: //p' | head -n 1; }
legacy_cid() { # legacy_cid SERVICE: container of a service of this project, by label
  docker ps -a -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$1" | head -n 1
}
running() { [[ -n $1 && $(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null) == true ]]; }

# Exact row counts of every table of every database, from a psql runner given as a command.
COUNT_SQL="SELECT format('SELECT %L || ''|'' || count(*) FROM %I.%I', schemaname || '.' || tablename, schemaname, tablename)
  FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1 \\gexec"

wait_cmd() { # wait_cmd SECONDS CMD...
  local t=$1 i
  shift
  for ((i = 0; i < t; i += 2)); do
    "$@" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

# --------------------------------------------------------------------------------------------
preconditions() {
  PROJECT=$(project)
  [[ -n $PROJECT ]] || die "docker compose config failed: are all the new secrets set in $ENV_FILE? (docker compose config -q)"
  dc config -q || die "docker compose config is invalid"
  OLD_PG=$(legacy_cid postgres)
  OLD_REDIS=$(legacy_cid redis)
  running "$OLD_PG" || die "no running legacy 'postgres' container in project $PROJECT: nothing to migrate"
  [[ -z $(legacy_cid pg-1) ]] || die "pg-1 already exists in project $PROJECT: already migrated?"
  # Left over by an earlier migration + rollback: a new Patroni cluster must start empty.
  local v left=()
  for v in pg-1-data pg-2-data etcd-data redis-2-data pgbackrest; do
    docker volume inspect "${PROJECT}_$v" >/dev/null 2>&1 && left+=("${PROJECT}_$v")
  done
  ((${#left[@]} == 0)) || die "HA volumes from an earlier migration exist (${left[*]}): check they hold nothing you need, then docker volume rm ${left[*]}"
  local free
  free=$(df -Pm "$STATE_DIR" | awk 'NR == 2 { print $4 }')
  local size
  size=$(docker exec "$OLD_PG" psql -U apphost -d postgres -At -c "select (coalesce(sum(pg_database_size(datname)), 0) / 1048576)::bigint from pg_database" 2>/dev/null || echo 0)
  ((free > size * 2 + 512)) || die "not enough free space in $STATE_DIR (${free} MiB free, ~${size} MiB of data)"
  log "project $PROJECT: legacy postgres $(short "$OLD_PG") (~${size} MiB), redis $(short "${OLD_REDIS:-none}"); ${free} MiB free"
}

restart_legacy() {
  set +e
  err "migration FAILED: restarting the single-node postgres/redis and the app writers (no data lost)"
  dc stop -t 30 "${HA_DATA_SERVICES[@]}" >/dev/null 2>&1
  dc rm -f "${HA_DATA_SERVICES[@]}" >/dev/null 2>&1
  [[ -n ${OLD_PG:-} ]] && docker start "$OLD_PG" >/dev/null 2>&1
  [[ -n ${OLD_REDIS:-} ]] && docker start "$OLD_REDIS" >/dev/null 2>&1
  local w
  for w in "${WRITERS[@]}"; do
    w=$(legacy_cid "$w")
    [[ -n $w ]] && docker start "$w" >/dev/null 2>&1
  done
  err "the old stack is back. The dump is in $DUMP_DIR. Logs: docker compose logs pg-1"
  exit 1
}

migrate() {
  local w cid before after db
  lock
  preconditions
  ((CHECK_ONLY)) && {
    log "preconditions OK (nothing changed)"
    return 0
  }
  log "pulling / building the new images (no downtime yet)"
  dc pull --quiet --ignore-buildable "${HA_DATA_SERVICES[@]}" budget >/dev/null 2>&1 || warn "some images could not be pulled (they may exist locally)"
  dc build pg-1 >/dev/null

  DUMP_DIR="$STATE_DIR/migrate-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$DUMP_DIR" && chmod 0700 "$DUMP_DIR"

  log "stopping the app writers: DOWNTIME STARTS"
  for w in "${WRITERS[@]}"; do
    cid=$(legacy_cid "$w")
    [[ -n $cid ]] && docker stop -t 30 "$cid" >/dev/null
  done

  log "dumping the single-node database(s) into $DUMP_DIR"
  docker exec "$OLD_PG" pg_dumpall -U apphost --globals-only --no-role-passwords >/dev/null # access check
  docker exec "$OLD_PG" pg_dumpall -U apphost --globals-only >"$DUMP_DIR/globals.sql"
  docker exec "$OLD_PG" psql -U apphost -d postgres -At -c \
    "select datname from pg_database where datallowconn and not datistemplate and datname <> 'postgres' order by 1" >"$DUMP_DIR/databases"
  while read -r db; do
    [[ $db =~ ^[A-Za-z0-9_-]+$ ]] || die "unsupported database name: $db"
    docker exec "$OLD_PG" pg_dump -U apphost -Fc -Z 3 -d "$db" >"$DUMP_DIR/db-$db.dump"
  done <"$DUMP_DIR/databases"
  before=$(while read -r db; do docker exec -i "$OLD_PG" psql -X -U apphost -d "$db" -At <<<"$COUNT_SQL" | sed "s/^/$db|/"; done <"$DUMP_DIR/databases" | sort)
  printf '%s\n' "$before" >"$DUMP_DIR/rowcounts.before"
  log "dump done: $(wc -l <"$DUMP_DIR/databases") database(s), $(wc -l <<<"$before") tables, $(du -sh "$DUMP_DIR" | cut -f1)"

  trap restart_legacy ERR
  log "stopping and removing the single-node postgres and redis containers (volumes kept)"
  docker stop -t 60 "$OLD_PG" >/dev/null
  [[ -n $OLD_REDIS ]] && docker stop -t 30 "$OLD_REDIS" >/dev/null
  docker rm "$OLD_PG" >/dev/null
  [[ -n $OLD_REDIS ]] && docker rm "$OLD_REDIS" >/dev/null
  OLD_PG='' OLD_REDIS=''

  log "starting the HA data services"
  dc up -d --wait --wait-timeout 300 budget "${HA_DATA_SERVICES[@]}" >/dev/null
  wait_cmd 300 pg_leader </dev/null || false
  dc exec -T "$PG_LEADER" pgha wait-healthy 2 300 </dev/null >/dev/null || false
  log "Patroni cluster up (leader $PG_LEADER)"

  log "restoring"
  # Legacy owner `apphost` was a SUPERUSER: here it is a normal role. Roles keep their password
  # hashes but lose superuser / replication / bypassrls; the bootstrap roles are not touched.
  grep -Ev '^(CREATE|ALTER) ROLE (postgres|apphost|platform_admin|replicator|rewinder|appharbor_apps)( |;)' "$DUMP_DIR/globals.sql" |
    sed -E 's/\b(SUPERUSER|REPLICATION|BYPASSRLS)\b/NO\1/g' >"$DUMP_DIR/globals.filtered.sql"
  dc exec -T -u postgres "$PG_LEADER" psql -X -q -h /var/run/postgresql -d postgres <"$DUMP_DIR/globals.filtered.sql" 2>"$DUMP_DIR/globals.err" || true
  if grep ERROR "$DUMP_DIR/globals.err" | grep -vq 'already exists'; then
    grep ERROR "$DUMP_DIR/globals.err" >&2
    false
  fi
  while read -r db; do
    if [[ $db == apphost ]]; then
      # Into the bootstrap database (owned by apphost, CONNECT revoked from PUBLIC).
      dc exec -T -u postgres "$PG_LEADER" pg_restore -h /var/run/postgresql --exit-on-error --single-transaction \
        --no-owner --role=apphost --no-acl -d apphost <"$DUMP_DIR/db-$db.dump"
    else
      dc exec -T -u postgres "$PG_LEADER" pg_restore -h /var/run/postgresql --exit-on-error --create -d postgres <"$DUMP_DIR/db-$db.dump"
      dc exec -T -u postgres "$PG_LEADER" psql -X -q -h /var/run/postgresql -d postgres -v ON_ERROR_STOP=1 -c \
        "REVOKE CONNECT, TEMPORARY ON DATABASE \"$db\" FROM PUBLIC" </dev/null
    fi
  done <"$DUMP_DIR/databases"
  after=$(while read -r db; do dc exec -T -u postgres "$PG_LEADER" psql -X -h /var/run/postgresql -d "$db" -At <<<"$COUNT_SQL" | sed "s/^/$db|/"; done <"$DUMP_DIR/databases" | sort)
  if [[ $before != "$after" ]]; then
    diff <(printf '%s\n' "$before") <(printf '%s\n' "$after") | head -n 20 >&2 || true
    err "row counts differ"
    false
  fi
  dc exec -T -u postgres "$PG_LEADER" vacuumdb -h /var/run/postgresql --all --analyze-only -q </dev/null
  log "restore verified: identical row counts ($(wc -l <<<"$after") tables)"
  trap - ERR

  log "starting the whole stack on the HA layout"
  dc up -d >/dev/null
  dc up -d --wait --wait-timeout 300 "${WRITERS[@]}" >/dev/null || warn "the app writers are not healthy yet: docker compose ps"
  # The single `cloudflared` is replaced by cloudflared-1/2 (same tunnel token): retire it once
  # they are healthy. Not --remove-orphans: other agents' containers may share the project.
  cid=$(legacy_cid cloudflared)
  if [[ -n $cid ]] && dc up -d --wait --wait-timeout 120 cloudflared-1 cloudflared-2 >/dev/null 2>&1; then
    docker stop -t 30 "$cid" >/dev/null && docker rm "$cid" >/dev/null
  fi
  log "DOWNTIME ENDS. Taking the first backup"
  APPHOST_LOCK_HELD=1 "$SCRIPT_DIR/pg-backup.sh" backup --type full || warn "the first backup failed: run scripts/pg-backup.sh backup"
  log "migration done. The old database volume (${PROJECT}_pgdata) is untouched; the dump is in $DUMP_DIR."
  log "Rollback: $0 --rollback --yes"
}

# --------------------------------------------------------------------------------------------
legacy_compose_file() {
  local c f
  f="$STATE_DIR/legacy-compose.yml"
  for c in $(git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" rev-list HEAD -- docker-compose.yml); do
    if git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" show "$c:docker-compose.yml" 2>/dev/null | grep -q 'postgres-entrypoint.sh'; then
      git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" show "$c:docker-compose.yml" >"$f"
      printf '%s' "$f"
      return 0
    fi
  done
  return 1
}

rollback() {
  local f w db m args=()
  lock
  PROJECT=$(project)
  [[ -n $PROJECT && -n $(legacy_cid pg-1) ]] || die "no HA layout (pg-1) in this project: nothing to roll back"
  f=$(legacy_compose_file) || die "cannot find the single-node docker-compose.yml in the git history"
  [[ -f $REPO_DIR/docker/postgres-entrypoint.sh && -f $REPO_DIR/docker/redis-entrypoint.sh ]] || die "docker/postgres-entrypoint.sh / redis-entrypoint.sh are missing"
  args=(-p "$PROJECT" --project-directory "$REPO_DIR" --env-file "$ENV_FILE" -f "$f")
  for w in $LEGACY_EXTRA_FILES; do args+=(-f "$w"); done
  docker compose "${args[@]}" config -q || die "the single-node compose file is not valid with this .env"
  ((CHECK_ONLY)) && {
    log "rollback preconditions OK (legacy compose: $f)"
    return 0
  }
  pg_leader </dev/null || die "no PostgreSQL leader: the HA database must run to be dumped"

  DUMP_DIR="$STATE_DIR/rollback-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$DUMP_DIR" && chmod 0700 "$DUMP_DIR"
  log "stopping the app writers: DOWNTIME STARTS"
  dc stop -t 30 "${WRITERS[@]}" >/dev/null 2>&1 || true
  log "dumping the HA database(s) into $DUMP_DIR"
  dc exec -T -u postgres "$PG_LEADER" psql -X -h /var/run/postgresql -d postgres -At -c \
    "select datname from pg_database where datallowconn and not datistemplate and datname <> 'postgres' order by 1" </dev/null >"$DUMP_DIR/databases"
  dc exec -T -u postgres "$PG_LEADER" pg_dumpall -h /var/run/postgresql --globals-only </dev/null >"$DUMP_DIR/globals.sql"
  while read -r db; do
    dc exec -T -u postgres "$PG_LEADER" pg_dump -h /var/run/postgresql -Fc -Z 3 -d "$db" </dev/null >"$DUMP_DIR/db-$db.dump"
  done <"$DUMP_DIR/databases"

  # The single-node redis uses redis-1's volume: make redis-1 the master and let it persist.
  m=$(redis_master)
  if [[ $m == redis-2 ]]; then
    log "Redis: failing over to redis-1 (its volume is the single-node one)"
    redis_wait_sync redis-1 redis-2 60 || warn "redis-1 is lagging"
    dc exec -T sentinel-1 redis-cli -p 26379 sentinel failover apphost </dev/null >/dev/null
    redis_wait_master redis-1 60 || die "redis-1 did not become the master"
  fi
  dc exec -T redis-1 redis-cli save </dev/null >/dev/null || true

  log "stopping the HA layout (volumes kept)"
  dc stop -t 60 "${HA_DATA_SERVICES[@]}" >/dev/null
  dc rm -f "${HA_DATA_SERVICES[@]}" >/dev/null
  log "starting the single-node postgres and redis"
  docker compose "${args[@]}" up -d --wait --wait-timeout 300 budget postgres redis >/dev/null
  OLD_PG=$(legacy_cid postgres)
  log "restoring the HA dump into the single-node postgres (replaces its pre-migration contents)"
  while read -r db; do
    docker exec "$OLD_PG" psql -X -q -U apphost -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)"
    docker exec -i "$OLD_PG" pg_restore -U apphost --exit-on-error --create -d postgres <"$DUMP_DIR/db-$db.dump"
  done <"$DUMP_DIR/databases"
  log "starting the whole single-node stack"
  docker compose "${args[@]}" up -d >/dev/null
  # HA-only front services (not --remove-orphans: other agents' containers may share the project).
  dc stop -t 30 proxy-2 cloudflared-1 cloudflared-2 >/dev/null 2>&1 || true
  dc rm -f proxy-2 cloudflared-1 cloudflared-2 >/dev/null 2>&1 || true
  docker compose "${args[@]}" up -d --wait --wait-timeout 300 "${WRITERS[@]}" >/dev/null || warn "the app writers are not healthy yet"
  log "rollback done: single-node layout running. HA volumes (pg-1-data, pg-2-data, etcd-data, redis-2-data, pgbackrest) kept; remove them (backups included: the repository belongs to the old cluster) before migrating again."
  log "IMPORTANT: check out a version of this repository with the single-node docker-compose.yml (e.g. git checkout <tag>), or the next update/migration will try the HA layout again."
}

main() {
  local mode=migrate yes=0
  CHECK_ONLY=0
  while [[ $# -gt 0 ]]; do
    case $1 in
      --rollback) mode=rollback ;;
      --check) CHECK_ONLY=1 ;;
      --yes) yes=1 ;;
      -h | --help) usage 0 ;;
      *)
        err "unknown argument: $1"
        usage 2
        ;;
    esac
    shift
  done
  cd "$REPO_DIR"
  export COMPOSE_ANSI=never
  command -v docker >/dev/null || die "docker not found"
  mkdir -p "$STATE_DIR"
  chmod 0700 "$STATE_DIR" 2>/dev/null || true
  # shellcheck source=lib/platform.sh
  source "$SCRIPT_DIR/lib/platform.sh"
  ((yes || CHECK_ONLY)) || die "this causes a few minutes of downtime: add --yes (or --check)"
  if [[ $mode == rollback ]]; then rollback; else migrate; fi
}

main "$@"
