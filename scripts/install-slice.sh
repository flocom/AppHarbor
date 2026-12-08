#!/usr/bin/env bash
# Install (or update / remove) the systemd slice that caps the whole Shopify App Host stack.
#
#   sudo scripts/install-slice.sh [--yes] [--sync-env] [--env-file PATH] [--skip-docker]
#   sudo scripts/install-slice.sh --uninstall
#
# What it does (idempotent — safe to re-run):
#   1. Checks the host uses cgroup v2 (stat -fc %T /sys/fs/cgroup == cgroup2fs).
#   2. Writes /etc/systemd/system/shopify-apps.slice with limits expressed as a PERCENTAGE of
#      the machine:
#        MemoryHigh = APPHOST_MEMORY_HIGH_PERCENT (default 35) % of RAM  (throttle/reclaim)
#        MemoryMax  = APPHOST_MEMORY_PERCENT      (default 40) % of RAM  (hard cap, OOM)
#        CPUQuota   = nproc x APPHOST_CPU_PERCENT (default 50) %         (systemd CPUQuota is
#                     per core: 4 cores x 50% -> CPUQuota=200%)
#        CPUWeight  = APPHOST_CPU_WEIGHT          (default 50; other services default 100)
#      then daemon-reload, starts the slice and applies the values to the running slice.
#   3. Makes Docker use the systemd cgroup driver ("exec-opts": ["native.cgroupdriver=systemd"]
#      in /etc/docker/daemon.json, merged without touching other keys; a backup is kept).
#      This is required: with the systemd driver `cgroup_parent: shopify-apps.slice` puts
#      each container in that slice; with cgroupfs it would create an unmanaged cgroup and
#      the limits would NOT apply. Restarting dockerd restarts ALL containers on the host, so
#      it asks for confirmation unless --yes is given.
#   4. Compares APPHOST_MEMORY_PERCENT / APPHOST_CPU_PERCENT with the project's .env (the
#      budget container sizes services from those) and warns on mismatch; --sync-env writes
#      the slice values into .env instead.
#
# Overrides (note: plain `sudo` drops your environment, so pass them on the sudo line):
#   sudo APPHOST_MEMORY_PERCENT=50 APPHOST_CPU_PERCENT=60 scripts/install-slice.sh
set -euo pipefail

SLICE=shopify-apps.slice
UNIT_PATH=/etc/systemd/system/$SLICE
DAEMON_JSON=/etc/docker/daemon.json
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ENV_FILE=$SCRIPT_DIR/../.env

ASSUME_YES=0
SYNC_ENV=0
UNINSTALL=0
SKIP_DOCKER=0

log() { printf '==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case $1 in
    -y | --yes) ASSUME_YES=1 ;;
    --sync-env) SYNC_ENV=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --skip-docker) SKIP_DOCKER=1 ;;
    --env-file)
      [[ $# -ge 2 ]] || die "--env-file needs a path"
      ENV_FILE=$2
      shift
      ;;
    -h | --help) usage 0 ;;
    *)
      warn "unknown argument: $1"
      usage 2
      ;;
  esac
  shift
done

confirm() {
  # confirm "question" -> 0 if yes
  [[ $ASSUME_YES == 1 ]] && return 0
  if [[ ! -t 0 ]]; then
    warn "no terminal to ask '$1' — re-run with --yes to accept"
    return 1
  fi
  local answer
  read -r -p "$1 [y/N] " answer
  [[ $answer == [yY] || $answer == [yY][eE][sS] ]]
}

[[ $(id -u) == 0 ]] || die "run as root (sudo $0 $*)"
command -v systemctl >/dev/null || die "systemctl not found: this script needs a systemd host"

# --------------------------------------------------------------------------- uninstall
if [[ $UNINSTALL == 1 ]]; then
  if [[ -f $UNIT_PATH ]]; then
    if systemctl is-active --quiet "$SLICE"; then
      tasks=$(systemctl show -p TasksCurrent --value "$SLICE" 2>/dev/null || echo "")
      if [[ -n $tasks && $tasks != 0 && $tasks != "[not set]" ]]; then
        warn "$SLICE still contains $tasks task(s) (the stack is running)."
        warn "Stop it first (docker compose down) or the containers keep running without the unit file's limits."
        confirm "Remove the slice unit anyway?" || die "aborted"
      fi
    fi
    rm -f "$UNIT_PATH"
    systemctl daemon-reload
    log "removed $UNIT_PATH and reloaded systemd"
  else
    log "$UNIT_PATH not present, nothing to remove"
  fi
  log "Docker's cgroup driver setting in $DAEMON_JSON was left unchanged (systemd is the recommended driver on cgroup v2)."
  log "Remove 'cgroup_parent: shopify-apps.slice' from docker-compose.yml before starting the stack without the slice"
  log "(with the systemd driver Docker would otherwise create a transient slice without limits)."
  exit 0
fi

# --------------------------------------------------------------------------- checks
fs_type=$(stat -fc %T /sys/fs/cgroup 2>/dev/null || echo unknown)
[[ $fs_type == cgroup2fs ]] ||
  die "cgroup v2 is required (/sys/fs/cgroup is '$fs_type'). On Ubuntu >= 21.10 it is the default; otherwise boot with systemd.unified_cgroup_hierarchy=1."

MEM_HIGH_PCT=${APPHOST_MEMORY_HIGH_PERCENT:-35}
MEM_MAX_PCT=${APPHOST_MEMORY_PERCENT:-40}
CPU_PCT=${APPHOST_CPU_PERCENT:-50}
CPU_WEIGHT=${APPHOST_CPU_WEIGHT:-50}

is_int() { [[ $1 =~ ^[0-9]+$ ]]; }
check_pct() {
  if ! is_int "$2" || ((10#$2 < 1 || 10#$2 > 100)); then
    die "$1 must be an integer percentage between 1 and 100 (got '$2')"
  fi
}
check_pct APPHOST_MEMORY_HIGH_PERCENT "$MEM_HIGH_PCT"
check_pct APPHOST_MEMORY_PERCENT "$MEM_MAX_PCT"
check_pct APPHOST_CPU_PERCENT "$CPU_PCT"
MEM_HIGH_PCT=$((10#$MEM_HIGH_PCT))
MEM_MAX_PCT=$((10#$MEM_MAX_PCT))
CPU_PCT=$((10#$CPU_PCT))
((MEM_HIGH_PCT <= MEM_MAX_PCT)) ||
  die "APPHOST_MEMORY_HIGH_PERCENT ($MEM_HIGH_PCT) must be <= APPHOST_MEMORY_PERCENT ($MEM_MAX_PCT)"
if ! is_int "$CPU_WEIGHT" || ((10#$CPU_WEIGHT < 1 || 10#$CPU_WEIGHT > 10000)); then
  die "APPHOST_CPU_WEIGHT must be an integer between 1 and 10000 (got '$CPU_WEIGHT')"
fi
CPU_WEIGHT=$((10#$CPU_WEIGHT))

NPROC=$(nproc --all 2>/dev/null || nproc)
CPU_QUOTA=$((NPROC * CPU_PCT))
MEM_TOTAL_KB=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
MEM_MAX_MB=$((MEM_TOTAL_KB * MEM_MAX_PCT / 100 / 1024))
MEM_HIGH_MB=$((MEM_TOTAL_KB * MEM_HIGH_PCT / 100 / 1024))

# --------------------------------------------------------------------------- slice unit
unit_content() {
  cat <<EOF
# Managed by scripts/install-slice.sh — re-run it to change these values.
# Caps the whole Shopify App Host docker stack (containers use cgroup_parent: $SLICE).
# Note: '-' in a slice name means nesting, so systemd places this slice under shopify.slice.
[Unit]
Description=Shopify App Host resource budget (docker compose stack)
Documentation=file://$(cd "$SCRIPT_DIR/.." && pwd)/scripts/install-slice.sh
Before=slices.target

[Slice]
MemoryAccounting=yes
CPUAccounting=yes
TasksAccounting=yes
# Percentages are of physical RAM ($((MEM_TOTAL_KB / 1024)) MB at install time).
MemoryHigh=${MEM_HIGH_PCT}%
MemoryMax=${MEM_MAX_PCT}%
# ${CPU_PCT}% of ${NPROC} core(s); CPUQuota is per core (100% = one full core).
CPUQuota=${CPU_QUOTA}%
CPUWeight=${CPU_WEIGHT}
EOF
}

tmp_unit=$(mktemp)
trap 'rm -f "$tmp_unit"' EXIT
unit_content >"$tmp_unit"

if [[ -f $UNIT_PATH ]] && cmp -s "$tmp_unit" "$UNIT_PATH"; then
  log "$UNIT_PATH is already up to date"
else
  install -m 0644 "$tmp_unit" "$UNIT_PATH"
  log "wrote $UNIT_PATH"
fi

systemctl daemon-reload
systemctl start "$SLICE"
# Make sure an already-running slice picks up the current values without a restart
# (restarting a slice would stop every container in it).
systemctl set-property --runtime "$SLICE" \
  "MemoryHigh=${MEM_HIGH_PCT}%" "MemoryMax=${MEM_MAX_PCT}%" \
  "CPUQuota=${CPU_QUOTA}%" "CPUWeight=${CPU_WEIGHT}"
log "$SLICE is $(systemctl is-active "$SLICE")"

# --------------------------------------------------------------------------- docker driver
merge_daemon_json() {
  # Prints the merged JSON of $1 (may be empty/missing) on stdout.
  local src=$1
  if command -v jq >/dev/null; then
    if [[ -s $src ]]; then jq . "$src"; else echo '{}'; fi |
      jq '.["exec-opts"] = ([(.["exec-opts"] // [])[] | select(startswith("native.cgroupdriver=") | not)] + ["native.cgroupdriver=systemd"])'
  elif command -v python3 >/dev/null; then
    python3 - "$src" <<'PY'
import json, os, sys
path = sys.argv[1]
data = {}
if os.path.exists(path) and os.path.getsize(path) > 0:
    with open(path) as fh:
        data = json.load(fh)
if not isinstance(data, dict):
    raise SystemExit("daemon.json is not a JSON object")
opts = [o for o in data.get("exec-opts", []) if not str(o).startswith("native.cgroupdriver=")]
data["exec-opts"] = opts + ["native.cgroupdriver=systemd"]
print(json.dumps(data, indent=2))
PY
  else
    die "need jq or python3 to merge $DAEMON_JSON safely"
  fi
}

DOCKER_RESTART_PENDING=0
if [[ $SKIP_DOCKER == 1 ]]; then
  log "--skip-docker: not touching the Docker daemon configuration"
elif ! command -v docker >/dev/null; then
  warn "docker not found; install Docker, then re-run this script to configure the systemd cgroup driver"
else
  current_driver=$(docker info --format '{{.CgroupDriver}}' 2>/dev/null || echo unknown)
  configured=0
  forced_other=0
  if [[ -s $DAEMON_JSON ]]; then
    grep -q 'native.cgroupdriver=systemd' "$DAEMON_JSON" && configured=1
    grep -Eq 'native\.cgroupdriver=[^s"]' "$DAEMON_JSON" && forced_other=1
  fi

  if [[ $current_driver == systemd && $forced_other == 0 ]]; then
    log "Docker already uses the systemd cgroup driver (default on cgroup v2) — no change needed"
  else
    if [[ $configured == 0 ]]; then
      if [[ -s $DAEMON_JSON ]]; then
        if command -v jq >/dev/null; then
          jq empty "$DAEMON_JSON" 2>/dev/null || die "$DAEMON_JSON is not valid JSON; fix it by hand first"
        elif ! python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$DAEMON_JSON" 2>/dev/null; then
          die "$DAEMON_JSON is not valid JSON; fix it by hand first"
        fi
      fi
      tmp_json=$(mktemp)
      merge_daemon_json "$DAEMON_JSON" >"$tmp_json"
      mkdir -p "$(dirname "$DAEMON_JSON")"
      if [[ -e $DAEMON_JSON ]]; then
        backup="$DAEMON_JSON.bak.$(date +%Y%m%d%H%M%S)"
        cp -p "$DAEMON_JSON" "$backup"
        log "backed up $DAEMON_JSON to $backup"
        # Overwrite in place to keep the original owner/mode.
        cat "$tmp_json" >"$DAEMON_JSON"
      else
        install -m 0644 "$tmp_json" "$DAEMON_JSON"
      fi
      rm -f "$tmp_json"
      log "set native.cgroupdriver=systemd in $DAEMON_JSON (other keys preserved)"
    fi
    if [[ $current_driver != systemd ]]; then
      warn "Docker is currently using the '$current_driver' cgroup driver; dockerd must be restarted."
      warn "Restarting Docker stops and restarts EVERY container on this host (all stacks, not only this one)."
      if confirm "Restart Docker now?"; then
        systemctl restart docker
        log "Docker restarted; cgroup driver is now: $(docker info --format '{{.CgroupDriver}}' 2>/dev/null || echo unknown)"
      else
        DOCKER_RESTART_PENDING=1
        warn "Docker NOT restarted. Run 'sudo systemctl restart docker' in a maintenance window, before starting the stack."
      fi
    fi
  fi
fi

# --------------------------------------------------------------------------- .env check / sync
env_get() { # env_get KEY FILE -> value of the last KEY= line (quotes stripped)
  awk -F= -v k="$1" -v q="'" '
    { sub(/\r$/, "") }
    $1 == k { v = substr($0, length(k) + 2) }
    END { gsub(/^[ \t]+|[ \t]+$/, "", v); gsub("^[\"" q "]|[\"" q "]$", "", v); print v }' "$2"
}
env_set() { # env_set KEY VALUE FILE (in place, preserving owner/mode)
  local key=$1 value=$2 file=$3 tmp
  tmp=$(mktemp)
  if grep -q "^${key}=" "$file"; then
    awk -F= -v k="$key" -v v="$value" '$1 == k { print k "=" v; next } { print }' "$file" >"$tmp"
  else
    cat "$file" >"$tmp"
    # add a trailing newline first if the file does not end with one
    if [[ -s $tmp && -n $(tail -c1 "$tmp") ]]; then echo >>"$tmp"; fi
    printf '%s=%s\n' "$key" "$value" >>"$tmp"
  fi
  cat "$tmp" >"$file"
  rm -f "$tmp"
}

ENV_MISMATCH=0
if [[ -f $ENV_FILE ]]; then
  env_mem=$(env_get APPHOST_MEMORY_PERCENT "$ENV_FILE")
  env_cpu=$(env_get APPHOST_CPU_PERCENT "$ENV_FILE")
  if [[ $env_mem != "$MEM_MAX_PCT" || $env_cpu != "$CPU_PCT" ]]; then
    if [[ $SYNC_ENV == 1 ]]; then
      cp -p "$ENV_FILE" "$ENV_FILE.bak.$(date +%Y%m%d%H%M%S)"
      env_set APPHOST_MEMORY_PERCENT "$MEM_MAX_PCT" "$ENV_FILE"
      env_set APPHOST_CPU_PERCENT "$CPU_PCT" "$ENV_FILE"
      log "synced APPHOST_MEMORY_PERCENT=$MEM_MAX_PCT and APPHOST_CPU_PERCENT=$CPU_PCT into $ENV_FILE (backup kept)"
      log "re-run the budget: docker compose up -d --force-recreate"
    else
      ENV_MISMATCH=1
      warn "$ENV_FILE has APPHOST_MEMORY_PERCENT='${env_mem:-<unset, default 40>}' APPHOST_CPU_PERCENT='${env_cpu:-<unset, default 50>}'"
      warn "but the slice uses MemoryMax=${MEM_MAX_PCT}% CPU=${CPU_PCT}%. The services would be sized for a different budget."
      warn "Re-run with --sync-env to update .env, or edit it by hand, then: docker compose up -d --force-recreate"
    fi
  else
    log "$ENV_FILE percentages match the slice"
  fi
else
  log "no .env at $ENV_FILE (skipping consistency check); set APPHOST_MEMORY_PERCENT=$MEM_MAX_PCT APPHOST_CPU_PERCENT=$CPU_PCT there"
fi

# --------------------------------------------------------------------------- summary
cat <<EOF

Summary
  slice          : $SLICE  ($UNIT_PATH)
  machine        : $NPROC core(s), $((MEM_TOTAL_KB / 1024)) MB RAM, cgroup v2
  MemoryHigh     : ${MEM_HIGH_PCT}%  (~${MEM_HIGH_MB} MB)  -> reclaim/throttle above this
  MemoryMax      : ${MEM_MAX_PCT}%  (~${MEM_MAX_MB} MB)  -> hard cap (OOM kill inside the slice)
  CPUQuota       : ${CPU_QUOTA}%  (${CPU_PCT}% of ${NPROC} core(s))
  CPUWeight      : ${CPU_WEIGHT}
  docker restart : $([[ $DOCKER_RESTART_PENDING == 1 ]] && echo "PENDING (sudo systemctl restart docker)" || echo "not needed / done")
  .env           : $([[ $ENV_MISMATCH == 1 ]] && echo "MISMATCH (see warning above)" || echo "ok")

Verify
  systemctl status $SLICE
  systemctl show $SLICE -p MemoryMax -p MemoryHigh -p CPUQuotaPerSecUSec -p CPUWeight
  systemd-cgtop -b -n 1 "\$(systemctl show -p ControlGroup --value $SLICE)"
  docker info --format '{{.CgroupDriver}}'     # must print: systemd
  scripts/check-resources.sh
EOF
