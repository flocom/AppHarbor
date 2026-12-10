#!/bin/sh
# Entrypoint of the redis-1 / redis-2 containers (POSIX sh, redis:7-bookworm, runs as uid 999 with
# no capabilities and a read-only root filesystem).
#
# Role at start-up (the generated config lives on tmpfs, so a restart never trusts stale state):
#   1. ask the Sentinels who the master is (the authority once the cluster has run);
#   2. otherwise ask the peer node whether it is a master;
#   3. otherwise (first boot) REDIS_INITIAL_MASTER (redis-1) is the master.
# A node that is not the master starts as a replica of it, so a returning old master can never
# accept writes next to the new one.
#
# Authentication: ACL file /data/users.acl on the node's volume.
#   default      the application user, password REDIS_PASSWORD (also used for replication and
#                by Sentinel)
#   healthcheck  password REDIS_MONITOR_PASSWORD, may only run PING / INFO (HAProxy checks)
#   other users  kept as they are: per-app users created by the deployer with ACL SETUSER +
#                ACL SAVE on EVERY node (ACL changes are not replicated); users missing here
#                but present on the peer (created while this node was down) are copied at start.
# Passwords are stored hashed (#sha256) in the ACL file; the replication password is in the
# private tmpfs config (mode 0600).
set -eu

: "${NODE_NAME:?NODE_NAME must be set (redis-1 | redis-2)}"
: "${REDIS_PASSWORD:?REDIS_PASSWORD must be set}"
: "${REDIS_MONITOR_PASSWORD:?REDIS_MONITOR_PASSWORD must be set}"

BUDGET_FILE=${BUDGET_FILE:-/run/budget/budget.env}
MASTER_NAME=${REDIS_MASTER_NAME:-apphost}
INITIAL_MASTER=${REDIS_INITIAL_MASTER:-redis-1}
SENTINELS=${REDIS_SENTINELS:-sentinel-1 sentinel-2 sentinel-3}
NODES=${REDIS_NODE_NAMES:-redis-1 redis-2}
CONF=/tmp/redis.conf
ACL=/data/users.acl

log() { printf '{"level":"info","component":"redis-node","node":"%s","msg":"%s"}\n' "$NODE_NAME" "$*"; }

load_budget() {
  [ -r "$1" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in '' | '#'*) continue ;; esac
    key=${line%%=*}
    val=${line#*=}
    case $key in '' | *[!A-Z0-9_]*) continue ;; esac
    case $val in '' | *[!0-9.]*) continue ;; esac
    export "$key=$val"
  done <"$1"
}

int_or() {
  v=${1%%.*}
  case $v in '' | *[!0-9]*) echo "$2" ;; *) if [ "$v" -gt 0 ]; then echo "$v"; else echo "$2"; fi ;; esac
}

# rcli HOST PORT PASSWORD ARGS... (the password goes through the environment, not argv)
rcli() {
  h=$1 p=$2 pw=$3
  shift 3
  REDISCLI_AUTH=$pw timeout 3 redis-cli --no-auth-warning -h "$h" -p "$p" "$@" 2>/dev/null
}

if load_budget "$BUDGET_FILE"; then src=$BUDGET_FILE; else
  src=defaults
  echo "redis-node: WARNING budget file $BUDGET_FILE not found, using fallback defaults" >&2
fi
maxmemory=$(int_or "${REDIS_MAXMEMORY_MB:-}" 64)

# --- who is the master? -----------------------------------------------------------------------
master=
for s in $SENTINELS; do
  ans=$(rcli "$s" 26379 "${SENTINEL_PASSWORD:-}" SENTINEL get-master-addr-by-name "$MASTER_NAME" | head -n 1 || true)
  if [ -n "$ans" ]; then
    master=$ans
    how="sentinel $s"
    break
  fi
done
if [ -z "$master" ]; then
  for n in $NODES; do
    [ "$n" = "$NODE_NAME" ] && continue
    if rcli "$n" 6379 "$REDIS_PASSWORD" INFO replication | grep -q '^role:master'; then
      master=$n
      how="peer $n reports role:master"
      break
    fi
  done
fi
if [ -z "$master" ]; then
  master=$INITIAL_MASTER
  how="first boot default"
fi
# Sentinel may answer with an IP if it ever saw one: map it back to our own name.
case $master in
  [0-9]*.*.*.*)
    for ip in $(hostname -i 2>/dev/null); do [ "$ip" = "$master" ] && master=$NODE_NAME; done
    ;;
esac

# --- ACL file ---------------------------------------------------------------------------------
umask 077
hash() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
tmp_acl=/tmp/users.acl.new
{
  printf 'user default on #%s ~* &* +@all\n' "$(hash "$REDIS_PASSWORD")"
  printf 'user healthcheck on #%s resetkeys resetchannels -@all +ping +info +hello\n' "$(hash "$REDIS_MONITOR_PASSWORD")"
  if [ -r "$ACL" ]; then grep -Ev '^user (default|healthcheck) ' "$ACL" || true; fi
} >"$tmp_acl"
# Per-app users created while this node was down exist only on the peer (ACL changes are not
# replicated): copy the users this node does not know from every reachable peer, so a failover
# never strands an app. A user present on both keeps this node's definition.
for n in $NODES; do
  [ "$n" = "$NODE_NAME" ] && continue
  rcli "$n" 6379 "$REDIS_PASSWORD" ACL LIST >/tmp/peer.acl || continue
  while IFS= read -r line; do
    case $line in "user "*) ;; *) continue ;; esac
    u=$(printf '%s' "$line" | cut -d' ' -f2)
    case $u in default | healthcheck | '' | *[!A-Za-z0-9_.:-]*) continue ;; esac
    if ! grep -q "^user $u " "$tmp_acl"; then
      printf '%s\n' "$line" >>"$tmp_acl"
      log "ACL user $u copied from $n"
    fi
  done </tmp/peer.acl
  rm -f /tmp/peer.acl
done
# Atomic replacement on the volume (write + rename on the same filesystem): a container killed
# mid-write must never leave a truncated ACL file, which redis-server refuses to load (the node
# would then crash-loop at every start).
cat "$tmp_acl" >"$ACL.new"
chmod 0600 "$ACL.new"
mv -f "$ACL.new" "$ACL"
rm -f "$tmp_acl"

esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

cat >"$CONF" <<EOF
bind 0.0.0.0
protected-mode no
port 6379
dir /data
aclfile $ACL
masteruser default
masterauth "$(esc "$REDIS_PASSWORD")"
replica-announce-ip $NODE_NAME
replica-read-only yes
replica-serve-stale-data yes
repl-diskless-sync yes
appendonly yes
appendfsync everysec
aof-use-rdb-preamble yes
save 3600 1 300 100
maxmemory ${maxmemory}mb
maxmemory-policy noeviction
tcp-keepalive 30
timeout 0
EOF
if [ "$master" != "$NODE_NAME" ]; then
  printf 'replicaof %s 6379\n' "$master" >>"$CONF"
  role="replica of $master"
else
  role=master
fi
chmod 0600 "$CONF"

log "starting as $role ($how); maxmemory=${maxmemory}mb policy=noeviction budget=$src"
exec redis-server "$CONF"
