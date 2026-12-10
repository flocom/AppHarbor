#!/usr/bin/env bash
# Host firewall for the app pool: deployed apps (containers on APPS_NETWORK_POOL, default
# 10.213.0.0/16) can reach the internet and, inside their own appnet-<slug> network, the pg /
# redis fronts; they must NOT reach the host itself (sshd, the Docker bridge gateways, anything
# listening on the host) nor the cloud metadata service (169.254.169.254, which hands out the
# instance's credentials on most clouds).
#
#   sudo scripts/install-host-security.sh              install (idempotent: safe to re-run)
#   sudo scripts/install-host-security.sh --status     show the rules
#   sudo scripts/install-host-security.sh --uninstall  remove the rules and the unit
#
# What it installs:
#   /usr/local/sbin/appharbor-host-security        a copy of this script (the unit runs it)
#   /etc/appharbor/host-security.env               APPS_NETWORK_POOL, read from .env
#   appharbor-host-security.service                re-applies the rules at boot and every time
#                                                  the Docker daemon (re)starts
#   iptables chain APPHARBOR-HOSTSEC, jumped to from DOCKER-USER (forwarded traffic: metadata
#   service) and INPUT (traffic to the host's own addresses), first rule of each.
# The rules (IPv4; app networks have no IPv6):
#   INPUT:       from the pool, state NEW/INVALID                -> DROP (any host address)
#   DOCKER-USER: from the pool to 169.254.169.254 (and 169.254/16) -> DROP
# Replies to connections the host opens itself (ESTABLISHED) are still accepted.
set -euo pipefail

CHAIN=APPHARBOR-HOSTSEC
UNIT=appharbor-host-security
UNIT_FILE=/etc/systemd/system/$UNIT.service
BIN=/usr/local/sbin/appharbor-host-security
CONF_DIR=/etc/appharbor
CONF=$CONF_DIR/host-security.env
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
DEFAULT_POOL=10.213.0.0/16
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
    --apply) ACTION=apply ;; # used by the systemd unit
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

valid_cidr() { [[ $1 =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/([0-9]|[12][0-9]|3[0-2])$ ]]; }

# APPS_NETWORK_POOL: environment > /etc/appharbor/host-security.env > the checkout's .env.
pool_value() {
  local v=${APPS_NETWORK_POOL:-}
  if [[ -z $v && -r $CONF ]]; then v=$(sed -n 's/^APPS_NETWORK_POOL=//p' "$CONF" | tail -n 1); fi
  if [[ -z $v && -r $REPO_DIR/.env ]]; then v=$(sed -n 's/^APPS_NETWORK_POOL=//p' "$REPO_DIR/.env" | tail -n 1); fi
  v=${v//[\"\' ]/}
  printf '%s' "${v:-$DEFAULT_POOL}"
}

ipt() { iptables -w 10 "$@"; }

ip2int() { # dotted IPv4 -> integer
  local a b c d
  IFS=. read -r a b c d <<<"$1"
  printf '%s' $(((10#$a << 24) | (10#$b << 16) | (10#$c << 8) | 10#$d))
}

in_cidr() { # in_cidr IP CIDR
  local ip=$1 net=${2%/*} bits=${2#*/} mask
  [[ $ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  mask=$(((0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF))
  ((($(ip2int "$ip") & mask) == ($(ip2int "$net") & mask)))
}

# Anti-lockout: the rules DROP new connections from the pool to the host. If the pool overlapped
# the host's own LAN (the address it uses for its default route) or the address the admin's SSH
# session comes from, the admin (or the host's own network) would be cut off. Refuse instead.
check_no_lockout() {
  local pool=$1 addr dev ips=() src
  if command -v ip >/dev/null; then
    src=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)
    dev=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n 1)
    [[ -n $src ]] && ips+=("$src")
    if [[ -n $dev ]]; then
      while read -r addr; do ips+=("${addr%/*}"); done < <(ip -4 -o addr show dev "$dev" 2>/dev/null | awk '{ print $4 }')
    fi
  fi
  for addr in ${SSH_CONNECTION:-} ${SSH_CLIENT:-}; do
    [[ $addr =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && ips+=("$addr")
  done
  for addr in "${ips[@]}"; do
    if in_cidr "$addr" "$pool"; then
      die "APPS_NETWORK_POOL $pool contains $addr (this host's LAN address or your SSH client): the rules would lock you out. Choose a pool that does not overlap your networks (APPS_NETWORK_POOL in .env)"
    fi
  done
}

# Delete every jump to the chain from PARENT (there may be several after a manual edit).
unjump() {
  local parent=$1
  while ipt -C "$parent" -j "$CHAIN" 2>/dev/null; do ipt -D "$parent" -j "$CHAIN"; done
}

apply_rules() {
  local pool=$1
  valid_cidr "$pool" || die "invalid APPS_NETWORK_POOL '$pool' (expected an IPv4 CIDR)"
  command -v iptables >/dev/null || die "iptables is required"
  check_no_lockout "$pool"
  ipt -N "$CHAIN" 2>/dev/null || ipt -F "$CHAIN"
  # Replies to connections opened by the host, and loopback, are untouched.
  ipt -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  ipt -A "$CHAIN" -s "$pool" -d 169.254.0.0/16 -j DROP
  ipt -A "$CHAIN" -s "$pool" -m addrtype --dst-type LOCAL -j DROP
  # Docker creates DOCKER-USER at start; create it first if Docker is not up yet (Docker keeps
  # an existing chain and its rules).
  ipt -N DOCKER-USER 2>/dev/null || true
  unjump DOCKER-USER
  ipt -I DOCKER-USER 1 -j "$CHAIN"
  unjump INPUT
  ipt -I INPUT 1 -j "$CHAIN"
}

remove_rules() {
  command -v iptables >/dev/null || return 0
  unjump INPUT
  ipt -L DOCKER-USER -n >/dev/null 2>&1 && unjump DOCKER-USER
  if ipt -L "$CHAIN" -n >/dev/null 2>&1; then
    ipt -F "$CHAIN"
    ipt -X "$CHAIN"
  fi
}

case $ACTION in
  status)
    log "pool: $(pool_value)"
    systemctl is-enabled "$UNIT" 2>/dev/null | sed 's/^/unit: /' || echo "unit: not installed"
    iptables -S "$CHAIN" 2>/dev/null || echo "chain $CHAIN: absent"
    iptables -S INPUT 2>/dev/null | grep -- "-j $CHAIN" || echo "INPUT: no jump"
    iptables -S DOCKER-USER 2>/dev/null | grep -- "-j $CHAIN" || echo "DOCKER-USER: no jump"
    exit 0
    ;;
esac

[[ $EUID -eq 0 ]] || die "run as root (sudo $0 ...)"

case $ACTION in
  apply)
    apply_rules "$(pool_value)"
    exit 0
    ;;
  uninstall)
    if command -v systemctl >/dev/null; then
      systemctl disable --now "$UNIT" 2>/dev/null || true
      rm -f "$UNIT_FILE"
      systemctl daemon-reload 2>/dev/null || true
    fi
    remove_rules
    rm -f "$BIN" "$CONF"
    rmdir "$CONF_DIR" 2>/dev/null || true
    log "host firewall rules for the app pool removed"
    exit 0
    ;;
esac

# --- install ---------------------------------------------------------------------------------
pool=$(pool_value)
valid_cidr "$pool" || die "invalid APPS_NETWORK_POOL '$pool' (expected an IPv4 CIDR)"
install -d -m 0755 "$CONF_DIR"
umask 022
printf '# Written by scripts/install-host-security.sh\nAPPS_NETWORK_POOL=%s\n' "$pool" >"$CONF.tmp"
mv -f "$CONF.tmp" "$CONF"
install -m 0755 "${BASH_SOURCE[0]}" "$BIN"
apply_rules "$pool"
log "rules applied for the app pool $pool"

if command -v systemctl >/dev/null && [[ -d /run/systemd/system ]]; then
  cat >"$UNIT_FILE.tmp" <<EOF
# Written by scripts/install-host-security.sh: firewall of the AppHarbor app pool.
[Unit]
Description=AppHarbor host firewall (app pool -> host / metadata service)
After=network-pre.target docker.service
Wants=network-pre.target
# Re-run whenever Docker (re)starts: it re-creates its own chains.
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$BIN --apply

[Install]
WantedBy=multi-user.target docker.service
EOF
  mv -f "$UNIT_FILE.tmp" "$UNIT_FILE"
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1
  systemctl restart "$UNIT"
  log "installed $UNIT.service (re-applies the rules at boot and after each Docker restart)"
else
  warn "systemd not found: the rules are applied now but will not survive a reboot"
fi
log "check with: sudo $0 --status"
