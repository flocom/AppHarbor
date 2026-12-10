#!/usr/bin/env bash
# etcd-guard: supervises the single etcd member (Patroni's DCS) and repairs it WITHOUT manual
# action when its data is corrupted (power loss, disk error).
#
#   etcd-guard etcd --data-dir=/var/lib/etcd/data ...    (the compose command)
#   etcd-guard <anything else>                           exec'd as is (etcdctl, etcdutl, ...)
#
# Why setting the data aside is safe: everything Patroni keeps in etcd (leader key, dynamic
# config, initialize key, members, sync / failsafe state) is re-created within seconds by the
# running PostgreSQL leader from its own state (verified: wiped DCS -> all keys back in ~4 s, same
# leader, sync replication back, no restart of PostgreSQL). An empty DCS never re-initialises a
# PostgreSQL data directory that exists. So a broken etcd costs nothing to throw away; a broken
# etcd that stays broken costs the DCS, i.e. failovers and cold starts.
#
# Behaviour:
#   * A new data dir is created with a unique --initial-cluster-token (new cluster ID: Patroni
#     accepts the new member at once instead of rejecting it as a stale node).
#   * etcd runs in the foreground of this script; SIGTERM/SIGINT are forwarded (clean stop).
#   * A start that fails (exit, or no healthy answer within ETCD_GUARD_STARTUP_TIMEOUT s) is
#     retried with a short backoff. A healthy member that stops answering for
#     ETCD_GUARD_UNHEALTHY_TIMEOUT s is restarted the same way.
#   * Quarantine (data dir moved to <dir>/../member.corrupt-<UTC time>, then a fresh member):
#       - at once when the failed run printed a corruption signature (bbolt/WAL panics,
#         "crc mismatch", "failed to recover", ...);
#       - after ETCD_GUARD_MAX_FAILS failed runs within ETCD_GUARD_WINDOW s, whatever the cause
#         (e.g. a truncated WAL makes etcd hang forever without any error).
#     Only ONE quarantined copy is kept (older ones are deleted: the disk cannot fill), and a data
#     dir that this script created itself and that never became healthy is deleted, not kept, so
#     a persistent non-data problem (disk full) never rotates the real copy away.
#   * Every quarantine is logged loudly and appended to <dir>/../guard/quarantine.log, which
#     scripts/auto-update.sh (storage_alerts) reports on the console's backup card.
set -uo pipefail

[[ ${1:-} == etcd ]] || exec "$@"

log() { printf '%s etcd-guard: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }

DATA=
for a in "$@"; do [[ $a == --data-dir=* ]] && DATA=${a#--data-dir=}; done
[[ -n $DATA && $DATA == /*/* ]] || {
  log "FATAL: the etcd command needs an absolute --data-dir=<parent>/<dir>"
  exit 2
}
ROOT=${DATA%/*}
GUARD=$ROOT/guard
mkdir -p "$GUARD" || exit 1

int_or() { [[ ${1:-} =~ ^[0-9]{1,6}$ ]] && printf '%s' "$1" || printf '%s' "$2"; }
STARTUP_TIMEOUT=$(int_or "${ETCD_GUARD_STARTUP_TIMEOUT:-}" 30)
UNHEALTHY_TIMEOUT=$(int_or "${ETCD_GUARD_UNHEALTHY_TIMEOUT:-}" 120)
MAX_FAILS=$(int_or "${ETCD_GUARD_MAX_FAILS:-}" 3)
WINDOW=$(int_or "${ETCD_GUARD_WINDOW:-}" 600)
ENDPOINT=${ETCD_GUARD_ENDPOINT:-http://127.0.0.1:2379}
# Messages etcd prints when its bbolt database, WAL or snapshot files are damaged.
SIG_RE='crc mismatch|assertion failed|panic:|failed to recover|corrupt|unexpected EOF|invalid database|file size too small|walpb|wal: (slice bounds|max entry size)|failed to (find|load|open) .*(snapshot|database|backend)|bad wal|torn'

# A single member that cannot even commit its own membership (raft never elects it: e.g. a WAL
# truncated by a power loss, which etcd "repairs" into an unusable state) repeats this message
# every 7 s and never serves. Seen twice before the first healthy answer = treated as corruption.
STUCK_RE='failed to publish local member to cluster through raft'

healthy() { etcdctl --endpoints="$ENDPOINT" --command-timeout=2s endpoint health >/dev/null 2>&1; }

pid=
stopping=0
# shellcheck disable=SC2317 # invoked by the trap
on_term() {
  stopping=1
  [[ -n $pid ]] && kill -TERM "$pid" 2>/dev/null
}
trap on_term TERM INT

# Interruptible sleep (a stop request must not wait for the backoff).
nap() {
  sleep "$1" &
  wait $! 2>/dev/null
}

quarantine() {
  local reason=$1 ts
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  if [[ -e $GUARD/fresh ]]; then
    # Created by this script after an earlier quarantine (or first start) and never healthy:
    # nothing in it is worth keeping, and keeping it would push the real copy out.
    rm -rf -- "$DATA"
    log "ETCD DATA RESET: the fresh data dir never became healthy ($reason); deleted, starting again"
  else
    rm -rf -- "$ROOT"/member.corrupt-*
    [[ -e $DATA ]] && mv -- "$DATA" "$ROOT/member.corrupt-$ts"
    log "ETCD DATA QUARANTINED: $reason. The data dir was moved to $ROOT/member.corrupt-$ts and an EMPTY member is started: Patroni re-creates its keys from the running cluster. No action needed; the copy can be deleted once you have looked at it."
  fi
  {
    tail -n 19 "$GUARD/quarantine.log" 2>/dev/null
    printf '%s %s\n' "$ts" "$reason"
  } >"$GUARD/quarantine.log.new" && mv -f "$GUARD/quarantine.log.new" "$GUARD/quarantine.log"
  : >"$GUARD/fresh"
  fails=()
}

fails=()
attempt=0
[[ -e $DATA ]] || : >"$GUARD/fresh"

while ((stopping == 0)); do
  attempt=$((attempt + 1))
  : >"$GUARD/last-signature"
  : >"$GUARD/last-stuck"
  # A NEW member gets a unique cluster token, hence a new cluster ID. Patroni remembers the Raft
  # term of the etcd cluster it talks to and refuses ("StaleEtcdNode"), forever, a node whose
  # term is lower, unless the cluster ID changed: with the default token a fresh member would
  # get the SAME cluster ID and term 2, and Patroni would never write its keys again (seen in
  # the chaos test). The token only matters when the data dir is created.
  args=("$@")
  [[ -d $DATA/member ]] || args+=("--initial-cluster-token=apphost-etcd-$(date -u +%Y%m%d%H%M%S)-$RANDOM")
  # etcd's output goes through a filter that keeps the corruption signatures of this run.
  "${args[@]}" > >(while IFS= read -r line; do
    printf '%s\n' "$line"
    [[ $line =~ $SIG_RE ]] && printf '%s\n' "${line:0:300}" >>"$GUARD/last-signature"
    [[ $line =~ $STUCK_RE ]] && printf '%s\n' "${line:0:300}" >>"$GUARD/last-stuck"
  done) 2>&1 &
  pid=$!
  started=$(date +%s)
  was_healthy=0
  bad_since=
  reason=
  while kill -0 "$pid" 2>/dev/null; do
    if healthy; then
      bad_since=
      if ((was_healthy == 0)); then
        was_healthy=1
        rm -f "$GUARD/fresh"
        log "etcd is healthy (start $attempt, $(($(date +%s) - started)) s)"
      fi
    else
      now=$(date +%s)
      if ((was_healthy == 0)) && (($(wc -l <"$GUARD/last-stuck") >= 2)); then
        reason="the member cannot elect itself (raft stuck)"
        printf 'raft stuck: %s\n' "$(head -n 1 "$GUARD/last-stuck")" >>"$GUARD/last-signature"
      elif ((was_healthy == 0 && now - started >= STARTUP_TIMEOUT)); then
        reason="no healthy answer ${STARTUP_TIMEOUT}s after start"
      elif ((was_healthy == 1)); then
        bad_since=${bad_since:-$now}
        ((now - bad_since >= UNHEALTHY_TIMEOUT)) && reason="unhealthy for ${UNHEALTHY_TIMEOUT}s"
      fi
      if [[ -n $reason && $stopping == 0 ]]; then
        log "$reason: stopping etcd"
        kill -TERM "$pid" 2>/dev/null
        for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; nap 1; done
        kill -KILL "$pid" 2>/dev/null
        break
      fi
    fi
    nap 2
  done
  # A stop request interrupts `wait`: keep waiting until etcd has really exited.
  wait "$pid" 2>/dev/null
  rc=$?
  while kill -0 "$pid" 2>/dev/null; do
    wait "$pid" 2>/dev/null
    rc=$?
  done
  pid=
  ((stopping)) && break
  reason=${reason:-exited with code $rc}
  sig=$(head -c 300 "$GUARD/last-signature" | head -n 1)
  log "etcd stopped unexpectedly ($reason)${sig:+; corruption signature: $sig}"
  if [[ -n $sig ]]; then
    quarantine "corruption detected: $sig"
    continue
  fi
  now=$(date +%s)
  kept=()
  for t in "${fails[@]}"; do ((now - t < WINDOW)) && kept+=("$t"); done
  fails=("${kept[@]}" "$now")
  if ((${#fails[@]} >= MAX_FAILS)); then
    quarantine "${#fails[@]} failed starts within ${WINDOW}s (last: $reason)"
    continue
  fi
  delay=$((2 ** ${#fails[@]}))
  ((delay > 30)) && delay=30
  log "restarting etcd in ${delay}s (failure ${#fails[@]}/$MAX_FAILS within ${WINDOW}s)"
  nap "$delay"
done
log "stopped"
exit 0
