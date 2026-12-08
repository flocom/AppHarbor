#!/usr/bin/env bash
# Install (or remove / inspect) the systemd timer that runs scripts/auto-update.sh periodically.
#
#   sudo scripts/install-autoupdate.sh [--interval 5min] [--user NAME]
#   sudo scripts/install-autoupdate.sh --status
#   sudo scripts/install-autoupdate.sh --uninstall
#
# What it installs (idempotent — safe to re-run, e.g. to change the interval):
#   /etc/systemd/system/apphost-autoupdate.service  oneshot: <repo>/scripts/auto-update.sh,
#                                                   run from the repo directory
#   /etc/systemd/system/apphost-autoupdate.timer    OnBootSec=5min, OnUnitActiveSec=<interval>,
#                                                   RandomizedDelaySec=30s, Persistent=true
# then enables and starts the timer. Logs: journalctl -u apphost-autoupdate
#
# Options
#   --interval  time between two checks, systemd time span (default: $INTERVAL or 5min)
#   --user      run the update as this user instead of root (must be in the `docker` group);
#               by default it runs as root and does its git operations as the checkout's owner
#
# Registry access: the image is pulled with the HOST's Docker credentials. If the GHCR package
# is private, log in once as the user the service runs as (root by default):
#   sudo docker login ghcr.io -u <github-user>     # password: a PAT with the read:packages scope
set -euo pipefail

SERVICE=apphost-autoupdate.service
TIMER=apphost-autoupdate.timer
UNIT_DIR=/etc/systemd/system
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
INTERVAL=${INTERVAL:-5min}
RUN_USER=
ACTION=install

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
    --interval)
      [[ $# -ge 2 ]] || die "--interval needs a value (e.g. 5min)"
      INTERVAL=$2
      shift
      ;;
    --user)
      [[ $# -ge 2 ]] || die "--user needs a user name"
      RUN_USER=$2
      shift
      ;;
    --status) ACTION=status ;;
    --uninstall) ACTION=uninstall ;;
    -h | --help) usage 0 ;;
    *)
      warn "unknown argument: $1"
      usage 2
      ;;
  esac
  shift
done

command -v systemctl >/dev/null || die "systemd (systemctl) is required"

if [[ $ACTION == status ]]; then
  systemctl --no-pager list-timers "$TIMER" || true
  echo
  systemctl --no-pager status "$TIMER" "$SERVICE" 2>/dev/null | head -n 30 || true
  echo
  log "last update log lines (journalctl -u ${SERVICE%.service}):"
  journalctl -u "$SERVICE" -n 30 --no-pager 2>/dev/null || true
  exit 0
fi

[[ $EUID -eq 0 ]] || die "run as root (sudo $0 ...)"

if [[ $ACTION == uninstall ]]; then
  log "disabling and stopping $TIMER"
  systemctl disable --now "$TIMER" 2>/dev/null || true
  systemctl stop "$SERVICE" 2>/dev/null || true
  log "removing $UNIT_DIR/$TIMER and $UNIT_DIR/$SERVICE"
  rm -f "$UNIT_DIR/$TIMER" "$UNIT_DIR/$SERVICE"
  systemctl daemon-reload
  log "done (the stack keeps running; state in $REPO_DIR/.update-state is left in place)"
  exit 0
fi

# --- install ---------------------------------------------------------------------------------
[[ -x $REPO_DIR/scripts/auto-update.sh ]] || die "$REPO_DIR/scripts/auto-update.sh is missing or not executable"
command -v docker >/dev/null || die "docker is not installed"
systemd-analyze timespan "$INTERVAL" >/dev/null 2>&1 || die "invalid --interval '$INTERVAL' (examples: 5min, 15min, 1h)"
user_line=
if [[ -n $RUN_USER ]]; then
  id "$RUN_USER" >/dev/null 2>&1 || die "user '$RUN_USER' does not exist"
  id -nG "$RUN_USER" | tr ' ' '\n' | grep -qx docker || die "user '$RUN_USER' is not in the docker group"
  user_line="User=$RUN_USER"
fi
[[ -f $REPO_DIR/.env ]] || warn "$REPO_DIR/.env not found: the stack (and the updater's settings) live there"

log "writing $UNIT_DIR/$SERVICE (runs $REPO_DIR/scripts/auto-update.sh as ${RUN_USER:-root})"
cat >"$UNIT_DIR/$SERVICE" <<EOF
# Managed by $REPO_DIR/scripts/install-autoupdate.sh — re-run it instead of editing.
[Unit]
Description=Shopify App Host: zero-downtime auto-update (blue/green behind Caddy)
Documentation=file://$REPO_DIR/README.md
Wants=network-online.target docker.service
After=network-online.target docker.service

[Service]
Type=oneshot
$user_line
WorkingDirectory=$REPO_DIR
ExecStart=$REPO_DIR/scripts/auto-update.sh
# A rollout takes ~1 min; a rollout + rollback with slow health checks a few minutes.
TimeoutStartSec=30min
Nice=10
EOF

log "writing $UNIT_DIR/$TIMER (every $INTERVAL, first run 5 min after boot)"
cat >"$UNIT_DIR/$TIMER" <<EOF
# Managed by $REPO_DIR/scripts/install-autoupdate.sh — re-run it instead of editing.
[Unit]
Description=Shopify App Host: check for updates every $INTERVAL

[Timer]
OnBootSec=5min
OnUnitActiveSec=$INTERVAL
RandomizedDelaySec=30s
Persistent=true
Unit=$SERVICE

[Install]
WantedBy=timers.target
EOF

log "systemctl daemon-reload && systemctl enable --now $TIMER"
systemctl daemon-reload
systemctl enable --now "$TIMER"
systemctl --no-pager list-timers "$TIMER" || true

image=$(grep -E '^APP_IMAGE=' "$REPO_DIR/.env" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)
image=${image:-ghcr.io/flocom/appharbor:latest}
cat <<EOF

Installed. Useful commands:
  sudo systemctl start $SERVICE        # check for an update now
  journalctl -u ${SERVICE%.service} -f            # follow the update log
  sudo $0 --status
  touch $REPO_DIR/.update-state/paused   # pause updates (rm the file to resume)

The image ($image) is pulled with the Docker credentials of ${RUN_USER:-root}.
If the GHCR package is private, log in once as that user:
  docker login ghcr.io -u <github-user>   (password: a PAT with the read:packages scope)
EOF
