#!/bin/sh
# Entrypoint of sentinel-1/2/3 (POSIX sh, redis:7-bookworm, uid 999, no capabilities, read-only
# root filesystem). Sentinels decide Redis failovers (quorum 2 of 3) and reconfigure the nodes;
# clients do NOT talk to them (they use the HAProxy name `redis`).
#
# The config is generated on tmpfs at every start. The monitored master is discovered:
#   1. from a peer Sentinel (the current view of the running cluster);
#   2. else from the node that reports role:master;
#   3. else REDIS_INITIAL_MASTER (first boot).
# Sentinels require SENTINEL_PASSWORD from clients and from each other; they authenticate to
# the Redis nodes as the default user (REDIS_PASSWORD).
set -eu

: "${NODE_NAME:?NODE_NAME must be set (sentinel-N)}"
: "${REDIS_PASSWORD:?REDIS_PASSWORD must be set}"
: "${SENTINEL_PASSWORD:?SENTINEL_PASSWORD must be set}"

MASTER_NAME=${REDIS_MASTER_NAME:-apphost}
INITIAL_MASTER=${REDIS_INITIAL_MASTER:-redis-1}
SENTINELS=${REDIS_SENTINELS:-sentinel-1 sentinel-2 sentinel-3}
NODES=${REDIS_NODE_NAMES:-redis-1 redis-2}
QUORUM=${REDIS_SENTINEL_QUORUM:-2}
DOWN_AFTER_MS=${REDIS_SENTINEL_DOWN_AFTER_MS:-3000}
CONF=/tmp/sentinel.conf

log() { printf '{"level":"info","component":"redis-sentinel","node":"%s","msg":"%s"}\n' "$NODE_NAME" "$*"; }

rcli() {
  h=$1 p=$2 pw=$3
  shift 3
  REDISCLI_AUTH=$pw timeout 3 redis-cli --no-auth-warning -h "$h" -p "$p" "$@" 2>/dev/null
}

master=
for s in $SENTINELS; do
  [ "$s" = "$NODE_NAME" ] && continue
  ans=$(rcli "$s" 26379 "$SENTINEL_PASSWORD" SENTINEL get-master-addr-by-name "$MASTER_NAME" | head -n 1 || true)
  if [ -n "$ans" ]; then
    master=$ans
    how="peer $s"
    break
  fi
done
if [ -z "$master" ]; then
  for n in $NODES; do
    info=$(rcli "$n" 6379 "$REDIS_PASSWORD" INFO replication || true)
    if printf '%s' "$info" | grep -q '^role:master'; then
      master=$n
      how="node $n reports role:master"
      # Prefer a master that has replicas attached (the other one is a stale ex-master).
      printf '%s' "$info" | grep -q '^connected_slaves:[1-9]' && break
    fi
  done
fi
# Cold start (no Sentinel knows, no node is master yet): the nodes elect the one with the
# freshest data (node-entrypoint.sh) within ~60 s. Wait for that result rather than monitoring a
# fixed default, which would leave Sentinel watching a node that ends up a replica.
i=0
while [ -z "$master" ] && [ $i -lt 90 ]; do
  for n in $NODES; do
    if rcli "$n" 6379 "$REDIS_PASSWORD" INFO replication | grep -q '^role:master'; then
      master=$n
      how="node $n reports role:master (after ${i}s)"
      break
    fi
  done
  [ -n "$master" ] || sleep 1
  i=$((i + 1))
done
if [ -z "$master" ]; then
  master=$INITIAL_MASTER
  how="first boot default"
fi

esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
umask 077
cat >"$CONF" <<EOF
port 26379
bind 0.0.0.0
protected-mode no
dir /tmp
requirepass "$(esc "$SENTINEL_PASSWORD")"
sentinel sentinel-pass "$(esc "$SENTINEL_PASSWORD")"
sentinel resolve-hostnames yes
sentinel announce-hostnames yes
sentinel announce-ip $NODE_NAME
sentinel monitor $MASTER_NAME $master 6379 $QUORUM
sentinel auth-pass $MASTER_NAME "$(esc "$REDIS_PASSWORD")"
sentinel down-after-milliseconds $MASTER_NAME $DOWN_AFTER_MS
sentinel failover-timeout $MASTER_NAME 30000
sentinel parallel-syncs $MASTER_NAME 1
EOF
chmod 0600 "$CONF"
log "monitoring $MASTER_NAME at $master:6379 ($how), quorum $QUORUM, down-after ${DOWN_AFTER_MS}ms"
exec redis-sentinel "$CONF"
