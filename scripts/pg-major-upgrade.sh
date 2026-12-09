#!/usr/bin/env bash
# PostgreSQL MAJOR upgrade of the Patroni cluster (e.g. 16 -> 17), with automatic rollback.
# Never run automatically: started by hand or from the console (platform_pg_major_upgrade job).
#
#   scripts/pg-major-upgrade.sh --to 17 [--base-image postgres:17-bookworm@sha256:...] --yes
#   scripts/pg-major-upgrade.sh --cleanup-old 16 --yes     delete the old major's data once happy
#
# DOWNTIME: yes. Writes are refused from step 3 until step 7 (a few seconds for a small database,
# roughly the dump + restore time otherwise: about 1 min per GB on the reference VM). Reads keep
# working until step 4. HAProxy, Redis and the apps stay up; requests that need the database fail
# (or wait, within the pool retry window) meanwhile.
#
# Steps
#   1. full pgBackRest backup of the current cluster (abort if it fails);
#   2. build apphost-patroni:<new> on the official postgres:<new>-bookworm image (digest-pinned);
#   3. cluster read-only (default_transaction_read_only through Patroni, client sessions ended);
#   4. logical dump on the shared pgbackrest volume (upgrade-<old>-to-<new>/): roles with their
#      password hashes (pg_dumpall --globals-only) + one pg_dump -Fc per database;
#      row counts of every table are recorded;
#   5. pg-2 and pg-1 stopped; PG_MAJOR=<new> and PG_BASE_IMAGE are written to the managed block
#      of .env (copy kept as .env.before-pg<new>); pg-1 starts in MAINTENANCE mode (no client
#      connections): Patroni bootstraps a NEW cluster (scope apphost-pg<new>, data directory
#      pg<new> next to the untouched pg<old>, new pgBackRest stanza apphost-pg<new>);
#   6. restore: roles, then every database; row counts compared table by table, ANALYZE;
#   7. pg-1 restarted normally (clients allowed), pg-2 re-created as a replica (pg<new> next to its
#      pg<old>), synchronous replication checked, first full backup of the new stanza.
#   Any failure in 2-7 rolls back: the new nodes are stopped, .env is restored, both nodes start
#   on their untouched pg<old> data directories (the old cluster state is still in etcd), the
#   cluster is made writable again. The old data directories, the old stanza's backups and the
#   dump stay until `--cleanup-old <old>`.
set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
ENV_FILE=${APPHOST_ENV_FILE:-$REPO_DIR/.env}
STATE_DIR=${UPDATE_STATE_DIR:-$REPO_DIR/.update-state}
SCRIPT_NAME=pg-major-upgrade
DATA_MNT=/var/lib/postgresql/data
REPO_MNT=/var/lib/pgbackrest
# shellcheck source=lib/hostops.sh
source "$SCRIPT_DIR/lib/hostops.sh"

usage() {
  sed -n '2,/^set -Eeuo/{/^set -Eeuo/d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
  exit "${1:-0}"
}

TO='' BASE='' YES=0 CLEANUP=''
OLD='' DUMP_DIR='' ENV_BACKUP='' PHASE=none

pex() { dc exec -T -u postgres "$1" "${@:2}"; } # pex NODE CMD... (stdin passed through)

publish() {
  [[ ${UPDATE_PUBLISH_STATUS:-1} == 1 ]] || return 0
  status_put postgres "{\"major_upgrade\":$1}" >/dev/null 2>&1 || true
}

wait_leader() { # wait_leader SECONDS -> PG_LEADER
  local i
  for ((i = 0; i < $1; i += 3)); do
    PG_LEADER=
    pg_leader </dev/null && return 0
    sleep 3
  done
  return 1
}

set_read_only() { # set_read_only on|off (cluster-wide, through Patroni)
  pex "$PG_LEADER" pgha set-param default_transaction_read_only "$1" </dev/null >/dev/null
  # Patroni reloads within loop_wait; make sure the leader has it before going on.
  local i v
  for i in $(seq 1 20); do
    v=$(pex "$PG_LEADER" psql -X -At -h /var/run/postgresql -d postgres -c "show default_transaction_read_only" </dev/null 2>/dev/null | tr -d '\r')
    [[ $v == "$1" ]] && return 0
    sleep 1
  done
  return 1
}

# Exact row count of every table of every database: "db|schema.table|count", sorted.
row_counts() {
  pex "$PG_LEADER" bash -s <<'EOS'
set -euo pipefail
for db in $(psql -X -At -h /var/run/postgresql -d postgres -c "select datname from pg_database where datallowconn and not datistemplate and datname <> 'postgres' order by 1"); do
  psql -X -At -h /var/run/postgresql -d "$db" -v ON_ERROR_STOP=1 <<SQL
SELECT format('SELECT %L || ''|'' || %L || ''|'' || count(*) FROM %I.%I', '$db', schemaname || '.' || tablename, schemaname, tablename)
  FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1 \gexec
SQL
done | sort
EOS
}

rollback() {
  set +e
  err "major upgrade FAILED (phase: $PHASE): rolling back to PostgreSQL $OLD"
  publish "{\"state\":\"rolling_back\",\"phase\":$(json_str "$PHASE"),\"at\":$(json_str "$(ts)")}"
  if [[ $PHASE == new-cluster || $PHASE == restore ]]; then
    dc stop -t 60 pg-2 pg-1 >/dev/null 2>&1
    if [[ -n $ENV_BACKUP && -f $ENV_BACKUP ]]; then
      cat "$ENV_BACKUP" >"$ENV_FILE"
      config_reset
    fi
    dc up -d --no-deps pg-1 pg-2 >/dev/null 2>&1
  fi
  rm -f "$STATE_DIR/db-maintenance"
  if wait_leader 180; then
    set_read_only off || err "could not switch the cluster back to read-write: run 'docker compose exec pg-1 pgha set-param default_transaction_read_only off'"
    dc exec -T "$PG_LEADER" pgha wait-healthy 2 300 </dev/null >/dev/null 2>&1 || warn "the replica is not streaming yet"
    log "rolled back: PostgreSQL $OLD is running again (data untouched)"
    publish "{\"state\":\"rolled_back\",\"from\":$(json_str "$OLD"),\"to\":$(json_str "$TO"),\"finished_at\":$(json_str "$(ts)"),\"phase\":$(json_str "$PHASE")}"
  else
    err "ROLLBACK INCOMPLETE: no leader. Check 'docker compose logs pg-1 pg-2'; .env backup: $ENV_BACKUP"
    publish "{\"state\":\"failed\",\"error\":\"rollback incomplete, manual action needed\",\"finished_at\":$(json_str "$(ts)")}"
  fi
  exit 1
}

upgrade() {
  local base_tag digest img_new before after started
  lock
  pg_leader </dev/null || die "no PostgreSQL leader (is the cluster running?)"
  OLD=$(pex "$PG_LEADER" printenv PG_MAJOR </dev/null | tr -d '\r')
  [[ $OLD =~ ^[0-9]+$ ]] || die "cannot read the running major"
  ((TO > OLD)) || die "--to $TO must be greater than the running major $OLD (downgrades are not possible)"
  ((TO - OLD <= 2)) || warn "jumping $((TO - OLD)) majors: supported by dump/restore, test your apps first"
  if pinned_manually PG_MAJOR || pinned_manually PG_BASE_IMAGE; then
    die "PG_MAJOR / PG_BASE_IMAGE are set by hand in $ENV_FILE outside the managed block: remove them first"
  fi
  started=$(ts)
  DUMP_DIR="$REPO_MNT/upgrade-$OLD-to-$TO"
  log "PostgreSQL major upgrade $OLD -> $TO (downtime for writes during dump + restore)"
  publish "{\"state\":\"running\",\"from\":$(json_str "$OLD"),\"to\":$(json_str "$TO"),\"started_at\":$(json_str "$started"),\"phase\":\"backup\"}"

  # 1. backup
  PHASE=backup
  APPHOST_LOCK_HELD=1 "$SCRIPT_DIR/pg-backup.sh" backup --type full || die "the pre-upgrade backup failed: nothing changed"

  # 2. image. From here on every failure (an error or a die) rolls back.
  PHASE=build
  trap rollback ERR
  die() {
    err "$*"
    rollback
  }
  if [[ -z $BASE ]]; then
    digest=$(remote_digest "postgres:$TO-bookworm") || die "cannot resolve postgres:$TO-bookworm"
    BASE="postgres:$TO-bookworm@$digest"
  fi
  [[ $BASE =~ ^[a-z0-9./:_-]+@sha256:[0-9a-f]{64}$ ]] || die "--base-image must be pinned by digest"
  base_tag=$(ref_tag "$BASE")
  [[ ${base_tag%%[!0-9]*} == "$TO" ]] || die "$BASE is not PostgreSQL $TO"
  img_new="$(image_repo "$(svc_config pg-1 image)"):$TO"
  fetch_image "$BASE" || die "cannot pull $BASE"
  build_patroni "$BASE" "$img_new" || die "the image build failed: nothing changed"
  log "built $img_new on $BASE"

  # 3. read-only. Status writes from other processes (the updater heartbeat) pause until the
  # end: they would collide with the restore.
  touch "$STATE_DIR/db-maintenance"
  TMP_FILES+=("$STATE_DIR/db-maintenance") # removed on exit, whatever happens
  PHASE="read-only"
  log "cluster read-only from now on (writes are refused until the upgrade finishes)"
  set_read_only on || false
  pex "$PG_LEADER" psql -X -q -h /var/run/postgresql -d postgres -c \
    "select pg_terminate_backend(pid) from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid() and usename <> 'postgres'" </dev/null >/dev/null

  # 4. dump
  PHASE=dump
  publish "{\"state\":\"running\",\"phase\":\"dump\"}"
  pex "$PG_LEADER" bash -s "$DUMP_DIR" <<'EOS'
set -euo pipefail
d=$1
rm -rf "$d"
mkdir -p "$d"
pg_dumpall -h /var/run/postgresql --globals-only --no-tablespaces >"$d/globals.sql"
for db in $(psql -X -At -h /var/run/postgresql -d postgres -c "select datname from pg_database where datallowconn and not datistemplate and datname <> 'postgres' order by 1"); do
  pg_dump -h /var/run/postgresql -Fc -Z 3 -d "$db" -f "$d/db-$db.dump"
  echo "$db" >>"$d/databases"
done
du -sh "$d" | cut -f1
EOS
  before=$(row_counts)
  printf '%s\n' "$before" | pex "$PG_LEADER" bash -c "cat >'$DUMP_DIR/rowcounts.before'"
  log "dump done ($(wc -l <<<"$before") tables)"

  # 5. new cluster
  PHASE="new-cluster"
  ENV_BACKUP="$ENV_FILE.before-pg$TO"
  cp -p "$ENV_FILE" "$ENV_BACKUP"
  log "stopping pg-2 and pg-1; switching .env to PostgreSQL $TO"
  dc stop -t 60 pg-2 >/dev/null
  dc stop -t 120 pg-1 >/dev/null
  write_managed PG_MAJOR "$TO"
  write_pin PG_BASE_IMAGE "$BASE"
  PG_MAINTENANCE=1 dc up -d --no-deps pg-1 >/dev/null
  wait_leader 300 || false
  [[ $(pex "$PG_LEADER" printenv PG_MAJOR </dev/null | tr -d '\r') == "$TO" ]] || false
  log "new cluster bootstrapped on $PG_LEADER (maintenance mode)"

  # 6. restore
  PHASE=restore
  publish "{\"state\":\"running\",\"phase\":\"restore\"}"
  pex "$PG_LEADER" bash -s "$DUMP_DIR" <<'EOS'
set -euo pipefail
d=$1
# Roles that already exist (bootstrap) only produce "already exists" errors: everything else
# must apply.
psql -X -q -h /var/run/postgresql -d postgres -f "$d/globals.sql" 2>/tmp/globals.err || true
if grep -v -e 'already exists' -e '^$' /tmp/globals.err | grep -q ERROR; then
  grep ERROR /tmp/globals.err | grep -v 'already exists' >&2
  exit 1
fi
while read -r db; do
  if [ "$db" = apphost ]; then dropdb -h /var/run/postgresql --if-exists apphost; fi
  pg_restore -h /var/run/postgresql --exit-on-error --create -d postgres "$d/db-$db.dump"
done <"$d/databases"
vacuumdb -h /var/run/postgresql --all --analyze-only -q
EOS
  after=$(row_counts)
  if [[ $before != "$after" ]]; then
    diff <(printf '%s\n' "$before") <(printf '%s\n' "$after") | head -n 20 >&2 || true
    err "row counts differ after the restore"
    false
  fi
  log "restore verified: $(wc -l <<<"$after") tables, identical row counts"

  # 7. back in service
  PHASE=finish
  dc up -d --no-deps --force-recreate pg-1 >/dev/null
  wait_leader 300 || false
  trap - ERR
  rm -f "$STATE_DIR/db-maintenance"
  log "PostgreSQL $TO is serving (writes allowed again); re-creating pg-2 as a replica"
  dc up -d --no-deps --force-recreate pg-2 >/dev/null
  dc exec -T "$PG_LEADER" pgha wait-healthy 2 900 </dev/null >/dev/null || warn "pg-2 is not streaming yet: docker compose logs pg-2"
  APPHOST_LOCK_HELD=1 "$SCRIPT_DIR/pg-backup.sh" backup --type full || warn "the first backup of PostgreSQL $TO failed: run scripts/pg-backup.sh backup"
  log "major upgrade $OLD -> $TO done. Old data (pg$OLD directories, stanza apphost-pg$OLD, dump $DUMP_DIR) kept: remove with '$0 --cleanup-old $OLD --yes'"
  publish "{\"state\":\"done\",\"from\":$(json_str "$OLD"),\"to\":$(json_str "$TO"),\"started_at\":$(json_str "$started"),\"finished_at\":$(json_str "$(ts)"),\"phase\":\"done\"}"
}

cleanup_old() {
  local old=$1 cur n vol img
  lock
  pg_leader </dev/null || die "no PostgreSQL leader"
  cur=$(pex "$PG_LEADER" printenv PG_MAJOR </dev/null | tr -d '\r')
  [[ $old =~ ^[0-9]+$ && $old != "$cur" ]] || die "refusing to delete the RUNNING major ($cur)"
  img=$(docker inspect -f '{{.Config.Image}}' "$(container_of pg-1)")
  for n in pg-1 pg-2; do
    vol=$(mount_name "$(container_of "$n")" "$DATA_MNT")
    log "deleting pg$old and spool-pg$old in $vol"
    docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges --user postgres \
      --entrypoint bash -v "$vol:$DATA_MNT" "$img" -c "rm -rf $DATA_MNT/pg$old $DATA_MNT/spool-pg$old"
  done
  log "deleting the dump(s) upgrade-$old-to-*"
  pex "$PG_LEADER" bash -c "rm -rf $REPO_MNT/upgrade-$old-to-*" </dev/null
  log "deleting the cluster state apphost-pg$old from etcd"
  docker exec "$(container_of etcd)" etcdctl del --prefix "/service/apphost-pg$old/" >/dev/null
  log "the backups of stanza apphost-pg$old stay in the repository; to delete them:"
  log "  docker compose exec -u postgres $PG_LEADER pgbackrest --stanza=apphost-pg$old --force stanza-delete (after stopping its archiving: already stopped)"
}

main() {
  while [[ $# -gt 0 ]]; do
    case $1 in
      --to)
        TO=${2:-}
        shift
        ;;
      --base-image)
        BASE=${2:-}
        shift
        ;;
      --cleanup-old)
        CLEANUP=${2:-}
        shift
        ;;
      --yes) YES=1 ;;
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
  mkdir -p "$STATE_DIR"
  chmod 0700 "$STATE_DIR" 2>/dev/null || true
  # shellcheck source=lib/platform.sh
  source "$SCRIPT_DIR/lib/platform.sh"
  ((YES)) || die "this causes downtime for writes: add --yes"
  if [[ -n $CLEANUP ]]; then
    cleanup_old "$CLEANUP"
    return
  fi
  [[ $TO =~ ^[0-9]{2}$ ]] || die "--to MAJOR is required (e.g. --to 17)"
  upgrade
}

main "$@"
