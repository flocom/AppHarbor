#!/usr/bin/env bash
# PostgreSQL backups of the Patroni cluster (pgBackRest), restore test, disaster restore and
# encrypted off-site copy.
#
#   scripts/pg-backup.sh backup [--type full|diff|incr]   take a backup on the current primary
#   scripts/pg-backup.sh info                              list the backups in the repository
#   scripts/pg-backup.sh restore-test [--time TS]          restore the latest backup + all
#                                                          archived WAL (or up to TS) into a
#                                                          throwaway container, read every row
#                                                          back, then discard it
#   scripts/pg-backup.sh restore [--set LABEL | --time 'YYYY-MM-DD HH:MM:SS+00'] --yes
#                                                          DISASTER RESTORE of the whole cluster
#   scripts/pg-backup.sh offsite                           copy the (encrypted) repository to S3
#
# Backups
#   * pgBackRest repository on the `pgbackrest` volume, encrypted client-side (aes-256-cbc,
#     passphrase BACKUP_CIPHER_PASS), compressed (zstd). Continuous WAL archiving (archive_mode
#     on, archive_timeout 5 min) gives point-in-time recovery between backups.
#   * `backup` without --type: a FULL backup on BACKUP_FULL_DAY (0 = Sunday, the default) or when
#     the repository has none, a DIFFERENTIAL backup otherwise. pgBackRest expires old backups
#     (and their WAL) right after each backup: BACKUP_RETENTION_FULL full backups are kept
#     (default 2, i.e. 1-2 weeks of daily restore points with the default schedule).
#   * Run daily by apphost-backup.timer (scripts/install-autoupdate.sh), or from the console
#     (platform_backup job).
#   * The result is published in platform_status (component `backup`): last backup, size, count,
#     oldest restore point, last restore test, off-site copy.
#
# Off-site copy (optional): when BACKUP_S3_BUCKET is set, the repository (already encrypted, the
#   passphrase never leaves the host) is synchronised to S3 after each backup with rclone, from a
#   one-shot hardened container (the database nodes have no route to the internet). Settings
#   (.env): BACKUP_S3_BUCKET, BACKUP_S3_PREFIX (default appharbor/pgbackrest), BACKUP_S3_ENDPOINT
#   (empty for AWS; e.g. https://<account>.r2.cloudflarestorage.com, an OCI/MinIO endpoint),
#   BACKUP_S3_REGION, BACKUP_S3_PROVIDER (AWS | Cloudflare | Minio | Other, default AWS),
#   BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY. Use a key limited to that bucket/prefix
#   and enable versioning or object lock on the bucket: `sync` mirrors deletions (expired
#   backups), so a compromised host could otherwise erase the copy.
#
# Restore (disaster recovery, DOWNTIME: the database is unavailable while it runs)
#   1. stops pg-2 then pg-1, removes the cluster state from etcd;
#   2. in a one-shot container on pg-1's volume: moves the data directory aside
#      (pg<major>.before-restore-<timestamp>, kept: delete it by hand once satisfied), restores
#      the chosen backup (default: the latest, with all WAL = the most recent state; --set LABEL or
#      --time for point-in-time), runs the recovery to the end and promotes, stops cleanly;
#   3. starts pg-1 (Patroni adopts the restored data and becomes the leader), re-creates pg-2 as a
#      replica from it (its old data directory is deleted), waits for synchronous replication;
#   4. takes a new full backup (the restored cluster is on a new timeline).
#   The applications reconnect by themselves (pool retry + HAProxy).
#
# Never prints or passes secrets in argv: the cipher passphrase / S3 keys go to containers
# through 0600 env files in the state directory, deleted on exit.
# shellcheck disable=SC2016  # $BACKUP_STANZA is expanded inside the database container
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
ENV_FILE=${APPHOST_ENV_FILE:-$REPO_DIR/.env}
STATE_DIR=${UPDATE_STATE_DIR:-$REPO_DIR/.update-state}
RCLONE_IMAGE=${RCLONE_IMAGE:-rclone/rclone:1.76@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466}
DATA_MNT=/var/lib/postgresql/data
REPO_MNT=/var/lib/pgbackrest
SCRIPT_NAME=pg-backup
# shellcheck source=lib/hostops.sh
source "$SCRIPT_DIR/lib/hostops.sh"

usage() {
  sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
  exit "${1:-0}"
}


# Summary of the repository as one JSON object (computed by python in the database image).
repo_summary_json() {
  leader_exec bash -c 'pgbackrest --stanza="$BACKUP_STANZA" --output=json info 2>/dev/null' </dev/null |
    leader_exec python3 -c '
import json, sys, datetime
def iso(t): return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if t else None
try:
    data = json.load(sys.stdin)
    st = data[0] if data else {}
except Exception:
    st = {}
bk = st.get("backup") or []
last = bk[-1] if bk else {}
arch = (st.get("archive") or [{}])[-1]
out = {
    "stanza": st.get("name"),
    "status": (st.get("status") or {}).get("message"),
    "backups_count": len(bk),
    "full_backups_count": sum(1 for b in bk if b.get("type") == "full"),
    "last_backup_label": last.get("label"),
    "last_backup_type": last.get("type"),
    "last_backup_at": iso((last.get("timestamp") or {}).get("stop")),
    "last_backup_duration_s": ((last.get("timestamp") or {}).get("stop", 0) - (last.get("timestamp") or {}).get("start", 0)) if last else None,
    "last_backup_size_bytes": (last.get("info") or {}).get("size"),
    "last_backup_repo_size_bytes": ((last.get("info") or {}).get("repository") or {}).get("delta"),
    "oldest_backup_at": iso((bk[0].get("timestamp") or {}).get("start")) if bk else None,
    "wal_archive_min": arch.get("min"),
    "wal_archive_max": arch.get("max"),
    "repo_encrypted": (st.get("cipher") or "none") != "none",
}
print(json.dumps(out, separators=(",", ":")))
'
}

publish() { # publish JSON_OBJECT: merge into platform_status 'backup'
  [[ ${UPDATE_PUBLISH_STATUS:-1} == 1 ]] || return 0
  status_put backup "$1" || warn "could not publish the backup status"
}

ensure_stanza() {
  if leader_exec bash -c 'pgbackrest --stanza="$BACKUP_STANZA" check' </dev/null >/dev/null 2>&1; then return 0; fi
  log "stanza $STANZA: check failed, (re)creating it"
  leader_exec bash -c 'pgbackrest --stanza="$BACKUP_STANZA" stanza-create' </dev/null >&2 || return 1
  leader_exec bash -c 'pgbackrest --stanza="$BACKUP_STANZA" check' </dev/null >&2
}

# --------------------------------------------------------------------------------------------
cmd_backup() {
  local type=${1:-auto} summary fulls started rc=0
  lock
  cluster_facts
  started=$(ts)
  publish "{\"state\":\"running\",\"started_at\":$(json_str "$started"),\"node\":$(json_str "$PG_LEADER")}"
  if ! ensure_stanza; then
    publish "{\"state\":\"failed\",\"finished_at\":$(json_str "$(ts)"),\"last_error\":\"stanza check failed (WAL archiving broken?)\"}"
    die "pgBackRest stanza $STANZA is not usable"
  fi
  if [[ $type == auto ]]; then
    fulls=$(repo_summary_json | sed -n 's/.*"full_backups_count":\([0-9]*\).*/\1/p')
    local full_day
    full_day=$(env_value BACKUP_FULL_DAY)
    [[ $full_day =~ ^[0-6]$ ]] || full_day=0
    if [[ ${fulls:-0} == 0 || $(date -u +%w) == "$full_day" ]]; then
      type="full"
    else
      type="diff"
    fi
  fi
  [[ $type =~ ^(full|diff|incr)$ ]] || die "invalid --type: $type"
  log "backup ($type) of stanza $STANZA on $PG_LEADER"
  if ! leader_exec bash -c "pgbackrest --stanza=\"\$BACKUP_STANZA\" --type=$type backup" </dev/null >&2; then
    rc=1
  fi
  summary=$(repo_summary_json || echo '{}')
  if ((rc != 0)); then
    publish "{\"state\":\"failed\",\"finished_at\":$(json_str "$(ts)"),\"last_error\":\"pgbackrest backup failed (see journalctl -u apphost-backup)\",\"repository\":$summary}"
    die "backup failed"
  fi
  log "backup done: $summary"
  local done_at
  done_at=$(ts)
  publish "{\"state\":\"ok\",\"finished_at\":$(json_str "$done_at"),\"last_success_at\":$(json_str "$done_at"),\"last_error\":null,\"repository\":$summary}"
  if [[ -n $(env_value BACKUP_S3_BUCKET) ]]; then
    cmd_offsite || rc=1
  fi
  return $rc
}

cmd_info() {
  cluster_facts
  leader_exec bash -c 'pgbackrest --stanza="$BACKUP_STANZA" info' </dev/null
}

cmd_offsite() {
  local bucket prefix provider endpoint region key secret vol envf cid out rc=0
  bucket=$(env_value BACKUP_S3_BUCKET)
  [[ -n $bucket ]] || die "BACKUP_S3_BUCKET is not set: nothing to do"
  [[ $bucket =~ ^[a-z0-9][a-z0-9.-]{1,62}$ ]] || die "invalid BACKUP_S3_BUCKET"
  prefix=$(env_value BACKUP_S3_PREFIX)
  prefix=${prefix:-appharbor/pgbackrest}
  [[ $prefix =~ ^[A-Za-z0-9._/-]+$ ]] || die "invalid BACKUP_S3_PREFIX"
  provider=$(env_value BACKUP_S3_PROVIDER)
  endpoint=$(env_value BACKUP_S3_ENDPOINT)
  region=$(env_value BACKUP_S3_REGION)
  key=$(env_value BACKUP_S3_ACCESS_KEY_ID)
  secret=$(env_value BACKUP_S3_SECRET_ACCESS_KEY)
  [[ -n $key && -n $secret ]] || die "BACKUP_S3_ACCESS_KEY_ID / BACKUP_S3_SECRET_ACCESS_KEY are not set"
  [[ -n ${PG_LEADER:-} ]] || cluster_facts
  cid=$(container_of "$PG_LEADER")
  vol=$(mount_name "$cid" "$REPO_MNT")
  [[ -n $vol ]] || die "cannot find the pgbackrest volume"
  envf=$(secret_env_file \
    "RCLONE_CONFIG_OFFSITE_TYPE=s3" \
    "RCLONE_CONFIG_OFFSITE_PROVIDER=${provider:-AWS}" \
    "RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=$key" \
    "RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=$secret" \
    "RCLONE_CONFIG_OFFSITE_ENDPOINT=$endpoint" \
    "RCLONE_CONFIG_OFFSITE_REGION=$region" \
    "RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true" \
    "RCLONE_CONFIG=/tmp/rclone.conf")
  log "off-site copy of $vol to s3://$bucket/$prefix"
  # Read-only repository, no capabilities, read-only root, default bridge for egress only.
  if out=$(docker run --rm --network bridge --read-only --tmpfs /tmp:size=64m \
    --cap-drop ALL --security-opt no-new-privileges --user 999:999 --memory 256m --pids-limit 128 \
    --env-file "$envf" -v "$vol:/repo:ro" "$RCLONE_IMAGE" \
    sync /repo "offsite:$bucket/$prefix" --fast-list --checksum --transfers 4 --stats-one-line --stats 0 -q 2>&1); then
    log "off-site copy done"
    publish "{\"offsite\":{\"state\":\"ok\",\"at\":$(json_str "$(ts)"),\"target\":$(json_str "s3://$bucket/$prefix")}}"
  else
    rc=1
    err "off-site copy failed: $(tail -n 3 <<<"$out" | tr '\n' ' ' | cut -c1-300)"
    publish "{\"offsite\":{\"state\":\"failed\",\"at\":$(json_str "$(ts)"),\"target\":$(json_str "s3://$bucket/$prefix")}}"
  fi
  return $rc
}

# Script run inside a one-shot database container: restore + recover + promote into
# $DATA_MNT/pg$PG_MAJOR. Inputs: env STANZA, PG_MAJOR, BACKUP_CIPHER_PASS, RESTORE_SET,
# RESTORE_TIME, then (for restore-test) VERIFY=1 reads every row of every database back.
# shellcheck disable=SC2016
RESTORE_SCRIPT='
# shellcheck disable=SC2016  # $BACKUP_STANZA is expanded inside the database container
set -euo pipefail
export PGDATA=/var/lib/postgresql/data/pg$PG_MAJOR PATH=/usr/lib/postgresql/$PG_MAJOR/bin:$PATH
umask 077
cat >/tmp/pgbackrest.conf <<EOF
[global]
repo1-path=/var/lib/pgbackrest
repo1-cipher-type=aes-256-cbc
repo1-cipher-pass=$BACKUP_CIPHER_PASS
archive-async=n
spool-path=/tmp
lock-path=/tmp
log-path=/tmp
log-level-console=warn
log-level-file=off
[$STANZA]
pg1-path=$PGDATA
EOF
unset BACKUP_CIPHER_PASS
export PGBACKREST_CONFIG=/tmp/pgbackrest.conf
# Default: replay every archived WAL segment (most recent state), then promote.
args=(--stanza="$STANZA")
if [[ -n ${RESTORE_SET:-} ]]; then args+=(--set="$RESTORE_SET" --type=immediate --target-action=promote); fi
if [[ -n ${RESTORE_TIME:-} ]]; then args+=(--type=time "--target=$RESTORE_TIME" --target-action=promote); fi
if [[ -e $PGDATA ]]; then
  mv "$PGDATA" "$PGDATA.before-restore-$(date -u +%Y%m%dT%H%M%SZ)"
fi
mkdir -p "$PGDATA"
echo "restoring ${RESTORE_SET:-latest backup}${RESTORE_TIME:+ to $RESTORE_TIME} into $PGDATA"
pgbackrest "${args[@]}" restore
# Recover (fetching WAL from the read-only repository) and promote, standalone: no TCP
# listener, no archiving, no hot standby limits.
pg_ctl -w -t 3600 -D "$PGDATA" -l /tmp/recovery.log start -o "-c listen_addresses= -c archive_mode=off -c hot_standby=off -c synchronous_standby_names= -c unix_socket_directories=/tmp -c port=5432" || { tail -n 30 /tmp/recovery.log; exit 1; }
for i in $(seq 1 3600); do
  [[ $(psql -h /tmp -At -d postgres -c "select pg_is_in_recovery()" 2>/dev/null) == f ]] && break
  sleep 1
done
[[ $(psql -h /tmp -At -d postgres -c "select pg_is_in_recovery()") == f ]] || { tail -n 30 /tmp/recovery.log; echo "recovery did not finish"; exit 1; }
grep -E "redo done|recovery stopping|consistent recovery state|selected new timeline|starting point-in-time" /tmp/recovery.log | sed "s/^/  /" | tail -n 5 || true
if [[ ${VERIFY:-0} == 1 ]]; then
  dbs=$(psql -h /tmp -At -d postgres -c "select datname from pg_database where datallowconn and not datistemplate order by 1")
  for db in $dbs; do
    tables=$(psql -h /tmp -At -d "$db" -c "select count(*) from pg_tables where schemaname not in ('"'"'pg_catalog'"'"','"'"'information_schema'"'"')")
    # pg_dump reads every row of every table (data checksums verify every page read)
    bytes=$(pg_dump -h /tmp -d "$db" --no-owner | wc -c)
    echo "verified database=$db tables=$tables dump_bytes=$bytes"
  done
  if psql -h /tmp -At -d apphost -c "select 1 from pg_tables where tablename = '"'"'schema_migrations'"'"'" | grep -q 1; then
    echo "verified migrations=$(psql -h /tmp -At -d apphost -c "select count(*) from schema_migrations")"
  fi
  if [[ -n ${VERIFY_SQL:-} ]]; then echo "verified query: $(psql -h /tmp -At -d apphost -c "$VERIFY_SQL" | paste -sd, -)"; fi
  echo "verified last_commit_before=$(psql -h /tmp -At -d postgres -c "select now()")"
fi
pg_ctl -w -D "$PGDATA" stop -m fast >/dev/null
# Leave a clean primary for Patroni: no recovery settings, no pgBackRest restore_command.
sed -i -e "/^restore_command/d" -e "/^recovery_target/d" "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
rm -f "$PGDATA/recovery.signal" "$PGDATA/standby.signal"
echo "restore finished"
'

run_restore_container() { # run_restore_container DATA_VOLUME [docker args...] (env via $RESTORE_ENV)
  local vol=$1 img repo_vol
  shift
  img=$(docker inspect -f '{{.Config.Image}}' "$(container_of pg-1)")
  repo_vol=$(mount_name "$(container_of pg-1)" "$REPO_MNT")
  [[ -n $repo_vol ]] || die "cannot find the pgbackrest volume"
  docker run --rm -i --network none --cap-drop ALL --security-opt no-new-privileges \
    --read-only --tmpfs /tmp:size=256m,uid=999,gid=999 --tmpfs /var/run/postgresql:uid=999,gid=999 \
    --user postgres --entrypoint bash --env-file "$RESTORE_ENV" "$@" \
    -v "$vol:$DATA_MNT" -v "$repo_vol:$REPO_MNT:ro" "$img" -s <<<"$RESTORE_SCRIPT"
}

cmd_restore_test() {
  local vol out rc=0 label time=''
  if [[ ${1:-} == --time ]]; then
    time=${2:-}
    [[ $time =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}\ [0-9:.]+([+-][0-9:]+)?$ ]] || die "invalid --time (e.g. '2026-01-31 14:05:00+00')"
  fi
  lock
  cluster_facts
  label=$(repo_summary_json | sed -n 's/.*"last_backup_label":"\([^"]*\)".*/\1/p')
  [[ -n $label ]] || die "the repository has no backup yet: run '$0 backup' first"
  # `pgbackrest check` switches to a new WAL segment and waits until it is archived: the test
  # then covers everything committed up to now, not up to the last archive_timeout.
  ensure_stanza >/dev/null 2>&1 || warn "pgbackrest check failed: WAL archiving may be lagging"
  vol="apphost-restore-test-$(date -u +%Y%m%d%H%M%S)"
  docker volume create --label apphost.restore-test=1 "$vol" >/dev/null
  RESTORE_ENV=$(secret_env_file "STANZA=$STANZA" "PG_MAJOR=$PG_MAJOR" "BACKUP_CIPHER_PASS=$(env_value BACKUP_CIPHER_PASS)" "VERIFY=1" \
    "RESTORE_TIME=$time" "VERIFY_SQL=${RESTORE_TEST_SQL:-}")
  log "restore test: latest backup ($label) + archived WAL into the throwaway volume $vol"
  # The data volume of a fresh named volume is root-owned: let postgres own it first.
  docker run --rm --network none --cap-drop ALL --cap-add CHOWN --security-opt no-new-privileges \
    --user root --entrypoint chown -v "$vol:$DATA_MNT" "$(docker inspect -f '{{.Config.Image}}' "$(container_of pg-1)")" postgres:postgres "$DATA_MNT" >/dev/null
  if out=$(run_restore_container "$vol" --memory 1g 2>&1); then
    printf '%s\n' "$out" | grep -E '^(verified|restoring|restore finished|  )' >&2 || true
    log "restore test PASSED"
    publish "{\"last_restore_test\":{\"result\":\"passed\",\"at\":$(json_str "$(ts)"),\"backup_label\":$(json_str "$label"),\"details\":$(json_str "$(grep '^verified' <<<"$out" | tr '\n' ';')")}}"
  else
    rc=1
    printf '%s\n' "$out" | tail -n 30 >&2
    err "restore test FAILED"
    publish "{\"last_restore_test\":{\"result\":\"failed\",\"at\":$(json_str "$(ts)"),\"backup_label\":$(json_str "$label")}}"
  fi
  docker volume rm "$vol" >/dev/null 2>&1 || warn "could not remove the volume $vol"
  return $rc
}

cmd_restore() {
  local set='' time='' yes=0 vol1 vol2 img etcd_cid
  while [[ $# -gt 0 ]]; do
    case $1 in
      --set)
        set=${2:-}
        shift
        ;;
      --time)
        time=${2:-}
        shift
        ;;
      --yes) yes=1 ;;
      *) die "restore: unknown argument $1" ;;
    esac
    shift
  done
  [[ -z $set || $set =~ ^[0-9]{8}-[0-9]{6}F(_[0-9]{8}-[0-9]{6}[DI])?$ ]] || die "invalid --set label"
  [[ -z $time || $time =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}\ [0-9:.]+([+-][0-9:]+)?$ ]] || die "invalid --time (e.g. '2026-01-31 14:05:00+00')"
  [[ -z $set || -z $time ]] || die "--set and --time are exclusive"
  ((yes)) || die "this replaces the database with a backup (downtime until it finishes): add --yes"
  lock
  cluster_facts
  vol1=$(mount_name "$(container_of pg-1)" "$DATA_MNT")
  vol2=$(mount_name "$(container_of pg-2)" "$DATA_MNT")
  [[ -n $vol1 && -n $vol2 ]] || die "cannot find the data volumes of pg-1 / pg-2"
  img=$(docker inspect -f '{{.Config.Image}}' "$(container_of pg-1)")
  # Push the last WAL segment of a still-running primary into the archive (best effort).
  ensure_stanza >/dev/null 2>&1 || true
  publish "{\"state\":\"restoring\",\"started_at\":$(json_str "$(ts)"),\"restore_target\":$(json_str "${set:-${time:-latest}}")}"

  touch "$STATE_DIR/db-maintenance"
  TMP_FILES+=("$STATE_DIR/db-maintenance") # removed on exit, whatever happens
  log "stopping pg-2 then pg-1 (the database is now unavailable)"
  dc stop -t 60 pg-2 >/dev/null
  dc stop -t 120 pg-1 >/dev/null
  etcd_cid=$(container_of etcd)
  log "removing the cluster state of $SCOPE from etcd"
  docker exec "$etcd_cid" etcdctl del --prefix "/service/$SCOPE/" >/dev/null

  RESTORE_ENV=$(secret_env_file "STANZA=$STANZA" "PG_MAJOR=$PG_MAJOR" "BACKUP_CIPHER_PASS=$(env_value BACKUP_CIPHER_PASS)" \
    "RESTORE_SET=$set" "RESTORE_TIME=$time")
  log "restoring into pg-1's volume ($vol1); the current data directory is kept as pg$PG_MAJOR.before-restore-*"
  if ! run_restore_container "$vol1" >&2; then
    err "restore failed. The previous data directory is intact in $vol1 (pg$PG_MAJOR.before-restore-*):"
    err "  move it back to pg$PG_MAJOR and run 'docker compose up -d pg-1 pg-2' to return to the previous state"
    rm -f "$STATE_DIR/db-maintenance"
    publish "{\"state\":\"failed\",\"finished_at\":$(json_str "$(ts)"),\"last_error\":\"restore failed\"}"
    exit 1
  fi
  log "starting pg-1 on the restored data"
  dc up -d --no-deps pg-1 >/dev/null
  pg_leader_wait 300 || die "pg-1 did not become the leader: docker compose logs pg-1"
  log "re-creating pg-2 as a replica of the restored primary (its old data directory is deleted)"
  docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges --user postgres \
    --entrypoint bash -v "$vol2:$DATA_MNT" "$img" -c "rm -rf $DATA_MNT/pg$PG_MAJOR" >/dev/null
  dc up -d --no-deps pg-2 >/dev/null
  PG_LEADER=pg-1
  if ! dc exec -T pg-1 pgha wait-healthy 2 900 </dev/null >/dev/null; then
    warn "pg-2 is not streaming yet: check 'docker compose logs pg-2'"
  fi
  rm -f "$STATE_DIR/db-maintenance"
  log "restore done; taking a new full backup (new timeline)"
  publish "{\"state\":\"ok\",\"finished_at\":$(json_str "$(ts)"),\"last_restore\":{\"at\":$(json_str "$(ts)"),\"target\":$(json_str "${set:-${time:-latest}}")}}"
  APPHOST_LOCK_HELD=1 cmd_backup full || warn "the post-restore backup failed: run '$0 backup --type full'"
}

pg_leader_wait() {
  local i
  for ((i = 0; i < $1; i += 3)); do
    PG_LEADER=
    pg_leader </dev/null && return 0
    sleep 3
  done
  return 1
}

# --------------------------------------------------------------------------------------------
main() {
  local cmd=${1:-}
  [[ -n $cmd ]] || usage 2
  shift
  cd "$REPO_DIR"
  export COMPOSE_ANSI=never
  command -v docker >/dev/null || die "docker not found"
  mkdir -p "$STATE_DIR"
  chmod 0700 "$STATE_DIR" 2>/dev/null || true
  # shellcheck source=lib/platform.sh
  source "$SCRIPT_DIR/lib/platform.sh"
  case $cmd in
    backup)
      local type=auto
      if [[ ${1:-} == --type ]]; then type=${2:-}; fi
      cmd_backup "$type"
      ;;
    info) cmd_info ;;
    offsite)
      lock
      cmd_offsite
      ;;
    restore-test) cmd_restore_test "$@" ;;
    restore) cmd_restore "$@" ;;
    -h | --help) usage 0 ;;
    *) usage 2 ;;
  esac
}

main "$@"
