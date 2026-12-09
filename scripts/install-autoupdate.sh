#!/usr/bin/env bash
# Install (or remove / inspect) the host-side updater of the Shopify App Host stack: cosign and
# three systemd timers.
#
#   sudo scripts/install-autoupdate.sh [--interval 5min] [--backup-at 03:17] [--user NAME]
#   sudo scripts/install-autoupdate.sh --status
#   sudo scripts/install-autoupdate.sh --uninstall
#
# What it installs (idempotent: safe to re-run, e.g. to change the interval):
#   /usr/local/bin/cosign                          cosign v3 (Sigstore), copied out of the official
#                                                  digest-pinned image for this CPU (arm64/amd64);
#                                                  verifies the keyless CI signature of app images
#   apphost-autoupdate.service / .timer            scripts/auto-update.sh every <interval>:
#                                                  automatic patch/minor updates of every
#                                                  component, refreshes "available" versions shown
#                                                  in the console (platform_status)
#   apphost-jobs.service / .timer                  scripts/auto-update.sh --jobs every 15 s:
#                                                  runs the jobs queued from the console
#                                                  (platform_update, platform_backup,
#                                                  platform_pg_major_upgrade); silent when idle
#   apphost-backup.service / .timer                scripts/pg-backup.sh backup daily at
#                                                  <backup-at> (+ up to 20 min random delay)
#   appharbor-host-security.service + iptables     scripts/install-host-security.sh: deployed
#                                                  apps (APPS_NETWORK_POOL) cannot reach the host
#                                                  or the cloud metadata service (persistent)
#   DOCKER_GID in .env                             group of /var/run/docker.sock, written when
#                                                  absent or empty (docker-guard needs it)
# All three share one lock (<state dir>/lock): they never run concurrently.
# Logs: journalctl -u apphost-autoupdate -u apphost-jobs -u apphost-backup
#
# Options
#   --interval   time between two automatic update runs, systemd time span (default 5min)
#   --backup-at  time of the daily backup, HH:MM in the host's time zone (default 03:17)
#   --user       run as this user instead of root (must be in the `docker` group); by default
#                it runs as root and does its git operations as the checkout's owner
#   --no-cosign  do not install cosign (then set UPDATE_VERIFY_SIGNATURE=0 in .env, or app
#                image updates are refused)
#   --no-host-security  do not install the host firewall of the app pool
# --uninstall removes the timers only; the firewall stays (scripts/install-host-security.sh
# --uninstall removes it).
#
# Registry access: images are pulled with the HOST's Docker credentials. If the GHCR package is
# private, log in once as the user the services run as (root by default):
#   sudo docker login ghcr.io -u <github-user>     # password: a PAT with the read:packages scope
set -euo pipefail

UNIT_DIR=/etc/systemd/system
UNITS=(apphost-autoupdate apphost-jobs apphost-backup)
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
INTERVAL=${INTERVAL:-5min}
BACKUP_AT=${BACKUP_AT:-03:17}
RUN_USER=
ACTION=install
INSTALL_COSIGN=1
INSTALL_HOST_SECURITY=1
# Official multi-arch image; the index digest pins every architecture's binary.
COSIGN_IMAGE=ghcr.io/sigstore/cosign/cosign:v3.0.4@sha256:0b015a3557a64a751712da8a6395534160018eaaa2d969882a85a336de9adb70
COSIGN_DEST=/usr/local/bin/cosign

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
    --backup-at)
      [[ $# -ge 2 ]] || die "--backup-at needs a value (e.g. 03:17)"
      BACKUP_AT=$2
      shift
      ;;
    --user)
      [[ $# -ge 2 ]] || die "--user needs a user name"
      RUN_USER=$2
      shift
      ;;
    --no-cosign) INSTALL_COSIGN=0 ;;
    --no-host-security) INSTALL_HOST_SECURITY=0 ;;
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
  systemctl --no-pager list-timers "${UNITS[@]/%/.timer}" || true
  echo
  command -v cosign >/dev/null && log "cosign: $(cosign version 2>/dev/null | awk '/GitVersion/ { print $2 }')"
  for u in "${UNITS[@]}"; do
    echo
    log "last log lines of $u:"
    journalctl -u "$u.service" -n 15 --no-pager 2>/dev/null || true
  done
  exit 0
fi

[[ $EUID -eq 0 ]] || die "run as root (sudo $0 ...)"

if [[ $ACTION == uninstall ]]; then
  for u in "${UNITS[@]}"; do
    log "disabling and removing $u"
    systemctl disable --now "$u.timer" 2>/dev/null || true
    systemctl stop "$u.service" 2>/dev/null || true
    rm -f "$UNIT_DIR/$u.timer" "$UNIT_DIR/$u.service"
  done
  systemctl daemon-reload
  log "done (the stack keeps running; $COSIGN_DEST and $REPO_DIR/.update-state are left in place)"
  exit 0
fi

# --- install ---------------------------------------------------------------------------------
for f in auto-update.sh pg-backup.sh; do
  [[ -x $REPO_DIR/scripts/$f ]] || die "$REPO_DIR/scripts/$f is missing or not executable"
done
command -v docker >/dev/null || die "docker is not installed"
command -v flock >/dev/null || die "flock (util-linux) is required"
systemd-analyze timespan "$INTERVAL" >/dev/null 2>&1 || die "invalid --interval '$INTERVAL' (examples: 5min, 15min, 1h)"
[[ $BACKUP_AT =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || die "invalid --backup-at '$BACKUP_AT' (HH:MM)"
user_line=
if [[ -n $RUN_USER ]]; then
  id "$RUN_USER" >/dev/null 2>&1 || die "user '$RUN_USER' does not exist"
  id -nG "$RUN_USER" | tr ' ' '\n' | grep -qx docker || die "user '$RUN_USER' is not in the docker group"
  user_line="User=$RUN_USER"
fi
[[ -f $REPO_DIR/.env ]] || warn "$REPO_DIR/.env not found: the stack (and the updater's settings) live there (create it with scripts/init-env.sh)"

# DOCKER_GID: docker-guard reaches the Docker socket through this supplementary group only.
ensure_docker_gid() {
  local env=$REPO_DIR/.env sock=/var/run/docker.sock gid cur tmp
  [[ -f $env && -S $sock ]] || return 0
  gid=$(stat -c %g "$sock")
  cur=$(sed -n 's/^DOCKER_GID=//p' "$env" | tail -n 1)
  if [[ -z $cur ]]; then
    tmp=$(mktemp "$env.XXXXXX")
    chmod --reference="$env" "$tmp"
    chown --reference="$env" "$tmp"
    grep -v '^DOCKER_GID=' "$env" >"$tmp" || true
    printf 'DOCKER_GID=%s\n' "$gid" >>"$tmp"
    mv -f "$tmp" "$env"
    log "DOCKER_GID=$gid written to $env (group of $sock)"
  elif [[ $cur != "$gid" ]]; then
    warn "DOCKER_GID=$cur in $env but $sock belongs to group $gid: docker-guard cannot reach Docker until you fix it"
  fi
}
ensure_docker_gid
if ((INSTALL_HOST_SECURITY)); then
  "$REPO_DIR/scripts/install-host-security.sh" || die "installing the host firewall failed (re-run with --no-host-security to skip it)"
else
  warn "--no-host-security: deployed apps can reach the host and the cloud metadata service"
fi

install_cosign() {
  local arch cid tmp
  arch=$(uname -m)
  case $arch in
    aarch64 | arm64) arch=arm64 ;;
    x86_64 | amd64) arch=amd64 ;;
    *) die "unsupported CPU architecture for cosign: $arch" ;;
  esac
  log "installing cosign for linux/$arch from $COSIGN_IMAGE"
  docker pull --platform "linux/$arch" "$COSIGN_IMAGE" >/dev/null
  cid=$(docker create --platform "linux/$arch" "$COSIGN_IMAGE")
  tmp=$(mktemp -d)
  # shellcheck disable=SC2064
  trap "docker rm -f $cid >/dev/null 2>&1; rm -rf '$tmp'" RETURN
  docker cp "$cid:/ko-app/cosign" "$tmp/cosign" >/dev/null
  chmod 0755 "$tmp/cosign"
  "$tmp/cosign" version >/dev/null 2>&1 || die "the extracted cosign binary does not run on this host"
  install -m 0755 -o root -g root "$tmp/cosign" "$COSIGN_DEST"
  log "cosign $("$COSIGN_DEST" version 2>/dev/null | awk '/GitVersion/ { print $2 }') installed at $COSIGN_DEST"
}
if ((INSTALL_COSIGN)); then install_cosign; else warn "--no-cosign: app image signatures cannot be verified"; fi

# Common hardening of the three oneshot services. They drive the Docker daemon (which is
# root-equivalent anyway), so this mostly limits accidents: no setuid gains, private /tmp,
# read-only /usr /boot /etc, no kernel tunables, owner-only files.
hardening="NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=full
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictRealtime=yes
UMask=0077"

write_unit() { # write_unit NAME CONTENT
  printf '# Managed by %s/scripts/install-autoupdate.sh: re-run it instead of editing.\n%s\n' "$REPO_DIR" "$2" >"$UNIT_DIR/$1"
}

log "writing the apphost-autoupdate units (every $INTERVAL)"
write_unit apphost-autoupdate.service "[Unit]
Description=Shopify App Host: zero-downtime rolling update of the whole stack
Documentation=file://$REPO_DIR/README.md
Wants=network-online.target docker.service
After=network-online.target docker.service

[Service]
Type=oneshot
$user_line
WorkingDirectory=$REPO_DIR
ExecStart=$REPO_DIR/scripts/auto-update.sh
# A full rolling update of every component (with a PostgreSQL switchover) takes a few minutes;
# with rollbacks and slow health checks it can take longer.
TimeoutStartSec=60min
Nice=10
$hardening"
write_unit apphost-autoupdate.timer "[Unit]
Description=Shopify App Host: check for updates every $INTERVAL

[Timer]
OnBootSec=5min
OnUnitActiveSec=$INTERVAL
RandomizedDelaySec=30s
Persistent=true
Unit=apphost-autoupdate.service

[Install]
WantedBy=timers.target"

log "writing the apphost-jobs units (console jobs, polled every 15 s)"
write_unit apphost-jobs.service "[Unit]
Description=Shopify App Host: run the platform jobs queued from the console
Wants=docker.service
After=docker.service

[Service]
Type=oneshot
$user_line
WorkingDirectory=$REPO_DIR
ExecStart=$REPO_DIR/scripts/auto-update.sh --jobs
TimeoutStartSec=120min
Nice=5
$hardening"
write_unit apphost-jobs.timer "[Unit]
Description=Shopify App Host: poll the console job queue every 15 seconds

[Timer]
OnBootSec=1min
OnActiveSec=10s
OnUnitInactiveSec=15s
AccuracySec=1s
Unit=apphost-jobs.service

[Install]
WantedBy=timers.target"

log "writing the apphost-backup units (daily at $BACKUP_AT)"
write_unit apphost-backup.service "[Unit]
Description=Shopify App Host: PostgreSQL backup (pgBackRest, encrypted)
Wants=docker.service
After=docker.service

[Service]
Type=oneshot
$user_line
WorkingDirectory=$REPO_DIR
ExecStart=$REPO_DIR/scripts/pg-backup.sh backup
TimeoutStartSec=6h
Nice=15
IOSchedulingClass=idle
$hardening"
write_unit apphost-backup.timer "[Unit]
Description=Shopify App Host: daily PostgreSQL backup

[Timer]
OnCalendar=*-*-* $BACKUP_AT:00
RandomizedDelaySec=20min
Persistent=true
Unit=apphost-backup.service

[Install]
WantedBy=timers.target"

systemctl daemon-reload
for u in "${UNITS[@]}"; do
  systemd-analyze verify "$UNIT_DIR/$u.service" "$UNIT_DIR/$u.timer" 2>&1 | grep -v -e '^$' >&2 || true
  systemctl enable --now "$u.timer"
done
systemctl --no-pager list-timers "${UNITS[@]/%/.timer}" || true

image=$(grep -E '^APP_IMAGE=' "$REPO_DIR/.env" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)
image=${image:-ghcr.io/flocom/appharbor:latest}
cat <<EOF

Installed. Useful commands:
  sudo systemctl start apphost-autoupdate.service   # check for updates (and apply them) now
  sudo $REPO_DIR/scripts/auto-update.sh --check-only  # only look, change nothing
  journalctl -u apphost-autoupdate -u apphost-jobs -f # follow the update log
  sudo $0 --status
  sudo touch $REPO_DIR/.update-state/paused          # pause automatic updates (rm to resume);
                                                    # console updates then need override_pause

The images are pulled with the Docker credentials of ${RUN_USER:-root} ($image).
If the GHCR package is private, log in once as that user:
  docker login ghcr.io -u <github-user>   (password: a PAT with the read:packages scope)
EOF
