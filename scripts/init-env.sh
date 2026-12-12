#!/usr/bin/env bash
# Create or complete .env: generates every random secret the stack needs and never overwrites a
# value that is already set.
#
#   scripts/init-env.sh [--domain DOMAIN] [--env-file PATH]
#
# - --domain example.com fills in the three hostnames from ONE domain (only those still unset):
#     PLATFORM_BASE_DOMAIN=example.com     apps at https://<slug>.example.com
#     PUBLIC_URL=https://hub.example.com   the app-host
#     CONSOLE_HOSTNAME=console.example.com the admin console (behind Cloudflare Access), and the
#                                          MCP server for claude.ai at https://console.example.com/mcp
#                                          (those paths only bypass Access, see the README)
#   Everything is then one level under the domain: a single tunnel public hostname
#   (*.example.com) and a single wildcard DNS record serve all of it, covered by the free
#   Cloudflare certificate.
# - .env missing: copied from .env.example, mode 0600.
# - Each secret below that is absent, empty or still a placeholder of .env.example
#   ("change-me...", "REPLACE_WITH...") gets a fresh random value:
#     POSTGRES_PASSWORD REDIS_PASSWORD PG_SUPERUSER_PASSWORD PG_REPLICATION_PASSWORD
#     PG_REWIND_PASSWORD PATRONI_API_PASSWORD PG_PLATFORM_ADMIN_PASSWORD REDIS_MONITOR_PASSWORD
#     SENTINEL_PASSWORD BACKUP_CIPHER_PASS    (64 hex characters each)
#     TOKEN_ENCRYPTION_KEYS                   (k1:<base64 of 32 random bytes>)
# - DOCKER_GID: the group of /var/run/docker.sock when the value is absent or empty, or when
#   .env was just created from the example.
# - Secrets are never printed. At the end the script lists what must be copied off the host and
#   what is still to fill in by hand.
# Re-running it is safe: a complete .env is left unchanged.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
ENV_FILE=$REPO_DIR/.env
DOMAIN=
EXAMPLE=$REPO_DIR/.env.example
DOCKER_SOCK=${DOCKER_SOCK:-/var/run/docker.sock}

HEX_SECRETS=(POSTGRES_PASSWORD REDIS_PASSWORD PG_SUPERUSER_PASSWORD PG_REPLICATION_PASSWORD
  PG_REWIND_PASSWORD PATRONI_API_PASSWORD PG_PLATFORM_ADMIN_PASSWORD REDIS_MONITOR_PASSWORD
  SENTINEL_PASSWORD BACKUP_CIPHER_PASS)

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
    --domain)
      [[ $# -ge 2 ]] || die "--domain needs a domain, e.g. --domain example.com"
      DOMAIN=$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')
      [[ $DOMAIN =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] ||
        die "--domain: '$2' is not a bare domain (no scheme, no path), e.g. example.com"
      shift
      ;;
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

rand_hex() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
rand_b64() { head -c 32 /dev/urandom | base64 | tr -d '\n'; }

# Current value of VAR in the env file (last assignment wins, like docker compose), unquoted.
get_var() {
  local v
  v=$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1)
  v=${v%\"}
  v=${v#\"}
  v=${v%\'}
  v=${v#\'}
  printf '%s' "$v"
}

placeholder() { [[ -z $1 || $1 == change-me* || $1 == *REPLACE_WITH* ]]; }

# set_var VAR VALUE: replace every VAR= line (or append one), keeping mode 0600.
set_var() {
  local tmp
  tmp=$(mktemp "$ENV_FILE.XXXXXX")
  chmod 600 "$tmp"
  if grep -q "^$1=" "$ENV_FILE"; then
    VAR=$1 VAL=$2 awk 'BEGIN { k = ENVIRON["VAR"] "=" } index($0, k) == 1 { print k ENVIRON["VAL"]; next } { print }' "$ENV_FILE" >"$tmp"
  else
    cat "$ENV_FILE" >"$tmp"
    printf '%s=%s\n' "$1" "$2" >>"$tmp"
  fi
  mv -f "$tmp" "$ENV_FILE"
}

umask 077
created=0
if [[ ! -e $ENV_FILE ]]; then
  [[ -r $EXAMPLE ]] || die "$EXAMPLE not found"
  install -m 0600 "$EXAMPLE" "$ENV_FILE"
  created=1
  log "created $ENV_FILE from .env.example (mode 0600)"
fi
[[ -f $ENV_FILE && ! -L $ENV_FILE ]] || die "$ENV_FILE is not a regular file"
chmod 600 "$ENV_FILE"

generated=()
for var in "${HEX_SECRETS[@]}"; do
  if placeholder "$(get_var "$var")"; then
    set_var "$var" "$(rand_hex)"
    generated+=("$var")
  fi
done
if placeholder "$(get_var TOKEN_ENCRYPTION_KEYS)"; then
  set_var TOKEN_ENCRYPTION_KEYS "k1:$(rand_b64)"
  generated+=(TOKEN_ENCRYPTION_KEYS)
fi

unset_host() { local v; v=$(get_var "$1"); [[ -z $v || $v == *example.com* ]]; }
if [[ -n $DOMAIN ]]; then
  for pair in "PLATFORM_BASE_DOMAIN=$DOMAIN" "PUBLIC_URL=https://hub.$DOMAIN" "CONSOLE_HOSTNAME=console.$DOMAIN"; do
    var=${pair%%=*}
    if unset_host "$var"; then
      set_var "$var" "${pair#*=}"
      log "$pair"
    else
      log "$var already set ($(get_var "$var")): kept"
    fi
  done
fi

gid=
[[ -S $DOCKER_SOCK ]] && gid=$(stat -c %g "$DOCKER_SOCK" 2>/dev/null || true)
cur_gid=$(get_var DOCKER_GID)
if [[ -n $gid ]]; then
  if [[ -z $cur_gid || $created == 1 ]]; then
    [[ $cur_gid == "$gid" ]] || set_var DOCKER_GID "$gid"
    log "DOCKER_GID=$gid (group of $DOCKER_SOCK)"
  elif [[ $cur_gid != "$gid" ]]; then
    warn "DOCKER_GID=$cur_gid in $ENV_FILE but $DOCKER_SOCK belongs to group $gid (docker-guard cannot reach Docker): fix it by hand"
  fi
elif [[ -z $cur_gid ]]; then
  warn "$DOCKER_SOCK not found: set DOCKER_GID by hand (stat -c %g /var/run/docker.sock)"
fi

if ((${#generated[@]})); then
  log "generated: ${generated[*]}"
else
  log "every secret was already set: nothing generated"
fi

cat <<EOF

Back up OFF this host (password manager / sealed storage), now and after every change:
  - TOKEN_ENCRYPTION_KEYS  every stored token (GitHub token, shop tokens) is unreadable without it
  - BACKUP_CIPHER_PASS     the encrypted backups cannot be restored without it
  - the whole $ENV_FILE    (the passwords are needed to restore a backup onto a new host)
EOF

todo=()
for var in PUBLIC_URL PLATFORM_BASE_DOMAIN CONSOLE_HOSTNAME CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD CLOUDFLARE_TUNNEL_TOKEN; do
  v=$(get_var "$var")
  if [[ -z $v || $v == *example.com* || $v == yourteam.* || $v == paste-* ]]; then todo+=("$var"); fi
done
if ((${#todo[@]})); then
  printf '\nStill to fill in by hand in %s:\n' "$ENV_FILE"
  printf '  - %s\n' "${todo[@]}"
fi
