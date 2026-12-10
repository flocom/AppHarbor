# shellcheck shell=bash
# Helpers shared by scripts/pg-backup.sh and scripts/pg-major-upgrade.sh (sourced after
# scripts/lib/platform.sh; the caller sets SCRIPT_NAME, ENV_FILE and STATE_DIR first).
# Never sources the env file.

ts() { date -u +%FT%TZ; }
emit() { printf '%s %s: %s\n' "$(ts)" "${SCRIPT_NAME:-apphost}" "$*" >&2; }
log() { emit "$*"; }
warn() { emit "WARNING: $*"; }
err() { emit "ERROR: $*"; }
die() {
  err "$*"
  exit 1
}
dc() { docker compose "$@"; }
container_of() { dc ps -a -q "$1" 2>/dev/null | head -n 1; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null; }
image_repo() {
  local ref=${1%%@*} last
  last=${ref##*/}
  if [[ $last == *:* ]]; then printf '%s' "${ref%:*}"; else printf '%s' "$ref"; fi
}
short() {
  local id=${1#sha256:}
  printf '%s' "${id:0:12}"
}

# env_value KEY: last KEY=value of the env file (the environment wins), quotes stripped. Never
# sources the file.
env_value() {
  local key=$1 line val=
  if [[ -n ${!key:-} ]]; then
    printf '%s' "${!key}"
    return 0
  fi
  [[ -r $ENV_FILE ]] || return 0
  line=$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 || true)
  val=${line#*=}
  val=${val%$'\r'}
  if [[ $val == \"*\" || $val == \'*\' ]]; then val=${val:1:${#val}-2}; fi
  printf '%s' "$val"
}

TMP_FILES=()
cleanup() {
  local f
  for f in "${TMP_FILES[@]}"; do rm -f "$f"; done
}
trap cleanup EXIT

# secret_env_file VAR KEY=VALUE...: write a 0600 env file for `docker run --env-file` and store
# its path in VAR. Must NOT be called as $(secret_env_file ...): in a command substitution the
# registration in TMP_FILES happens in a subshell, the EXIT trap never sees it and the file (with
# the backup passphrase / S3 keys in it) stays on disk.
secret_env_file() {
  local __var=$1 __f
  shift
  [[ $__var =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || return 1
  __f=$(umask 077 && mktemp "$STATE_DIR/.env.XXXXXX")
  chmod 0600 "$__f"
  TMP_FILES+=("$__f")
  printf '%s\n' "$@" >"$__f"
  printf -v "$__var" '%s' "$__f"
}

lock() {
  [[ ${APPHOST_LOCK_HELD:-0} == 1 ]] && return 0 # called by auto-update.sh, which holds it
  exec 9>"$STATE_DIR/lock"
  log "waiting for the updater lock"
  flock -w "${LOCK_TIMEOUT_S:-7200}" 9 || die "the updater lock is busy (an update is running): try again later"
  # Secret env files left by a run killed with SIGKILL (the EXIT trap could not remove them).
  rm -f "$STATE_DIR"/.env.??????
}

leader_exec() { dc exec -T -u postgres "$PG_LEADER" "$@"; }

# The stanza and major of the running cluster (from the leader's environment).
cluster_facts() {
  pg_leader </dev/null || die "no PostgreSQL leader (is the cluster running?)"
  STANZA=$(leader_exec printenv BACKUP_STANZA </dev/null | tr -d '\r')
  PG_MAJOR=$(leader_exec printenv PG_MAJOR </dev/null | tr -d '\r')
  SCOPE=$(leader_exec printenv PATRONI_SCOPE </dev/null | tr -d '\r')
  [[ $STANZA =~ ^[a-z0-9-]+$ && $PG_MAJOR =~ ^[0-9]+$ && $SCOPE =~ ^[a-z0-9-]+$ ]] || die "cannot read the cluster settings from $PG_LEADER"
}

mount_name() { # mount_name CONTAINER DESTINATION
  docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$2\"}}{{.Name}}{{end}}{{end}}" "$1"
}
