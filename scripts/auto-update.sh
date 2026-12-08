#!/usr/bin/env bash
# Zero-downtime self-update of the Shopify App Host stack. Safe to run from a systemd timer
# every few minutes (see scripts/install-autoupdate.sh); idempotent, never overlaps itself.
#
#   scripts/auto-update.sh [--dry-run] [--force]
#
#   --dry-run  check for a new version and print what would be done; change nothing that runs
#              (the registry is still queried, the local image tag is restored afterwards)
#   --force    redeploy even when everything is up to date or the image is marked bad, and
#              run even when updates are paused (also a handy rolling restart, e.g. after
#              editing .env)
#
# Flow
#   1. Fetch the new version
#        UPDATE_SOURCE=registry (default): optionally `git pull --ff-only` the deploy checkout
#          (UPDATE_PULL_REPO=1, so docker-compose.yml / Caddyfile changes arrive too; a git
#          failure is only a warning), then `docker pull $APP_IMAGE` (the image built by CI).
#        UPDATE_SOURCE=git: `git fetch` + `git pull --ff-only` of UPDATE_GIT_BRANCH, then
#          `docker compose build` when the checked-out commit changed.
#   2. Compare the image ID used by the running app-host-blue with the new one, and the compose
#      config hash of every managed service with its running container, and the Caddyfile
#      checksum with the last deployed one. Nothing changed -> "up to date", exit 0.
#      An image previously marked bad (failed rollout) is skipped.
#   3. Tag the running image as <repo>:rollback (it is also kept as <repo>:current between
#      runs: with the containerd image store an untagged image cannot be referenced), re-run
#      the one-shot `budget` container.
#   4. Rolling update, one service at a time, each with `--no-deps` (never touches anything
#      else): app-host-blue, then app-host-green (compose stops the old container with
#      SIGTERM -> it drains while Caddy routes everything to the other colour), each must
#      become healthy within UPDATE_HEALTH_TIMEOUT; then the worker. The proxy goes first if it
#      changed (graceful `caddy reload` if only the Caddyfile changed, recreate if its compose
#      definition did), so it already routes with the new rules while the colours roll.
#   5. On a failed health check: the local tag is pointed back at the previous image, the
#      failed service (and any service already updated in this run) is recreated on it, the
#      new image ID is recorded as bad, exit 1. A colour that was not reached yet is not touched.
#   6. `docker image prune -f` (dangling images only; the :rollback tag is kept).
#
#   Never runs `docker compose down`, never touches postgres, redis, cloudflared or volumes.
#
# Configuration (environment, else the stack's .env file; the environment wins)
#   APP_IMAGE              image of budget/app-host/worker   (ghcr.io/flocom/appharbor:latest)
#   UPDATE_SOURCE          registry | git                     (registry)
#   UPDATE_HEALTH_TIMEOUT  seconds to wait for "healthy"     (120)
#   UPDATE_GIT_BRANCH      branch to follow                   (the checked-out branch)
#   UPDATE_GIT_REMOTE      remote to pull from                (origin)
#   UPDATE_PULL_REPO       registry mode: also git pull       (1)
#   UPDATE_STATE_DIR       lock, bad-image list, checksums    (<repo>/.update-state)
#   UPDATE_SETTLE_SECONDS  pause after a colour is healthy so the proxy's 1s health check
#                          puts it back in rotation before the next one stops (5)
#   APPHOST_ENV_FILE       file these settings are read from  (<repo>/.env)
#   UPDATE_SKIP_PULL       TESTING AID: 1 = do not git pull / docker pull, deploy whatever is
#                          tagged $APP_IMAGE locally (offline tests of the rollout)  (0)
#
# Pause updates: `touch <state dir>/paused` (remove the file to resume), or
#   `sudo systemctl disable --now apphost-autoupdate.timer`.
#
# Exit codes: 0 updated / up to date / skipped / paused, 1 failure (rolled back), 2 usage.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=${APPHOST_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}

DRY_RUN=0
FORCE=0

ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() { printf '%s auto-update: %s\n' "$(ts)" "$*"; }
warn() { printf '%s auto-update: WARNING: %s\n' "$(ts)" "$*" >&2; }
err() { printf '%s auto-update: ERROR: %s\n' "$(ts)" "$*" >&2; }
die() {
  err "$*"
  exit 1
}

usage() {
  sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
  exit "${1:-0}"
}

dc() { docker compose "$@"; }

# Read the whitelisted keys from the env file without sourcing it (values may contain shell
# metacharacters). A variable already set in the environment wins.
load_env_file() {
  local file=$1 line key val
  [[ -r $file ]] || return 0
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*(export[[:space:]]+)?([A-Z_][A-Z0-9_]*)=(.*)$ ]] || continue
    key=${BASH_REMATCH[2]}
    val=${BASH_REMATCH[3]}
    case $key in
      APP_IMAGE | UPDATE_SOURCE | UPDATE_HEALTH_TIMEOUT | UPDATE_GIT_BRANCH | UPDATE_GIT_REMOTE | \
        UPDATE_PULL_REPO | UPDATE_STATE_DIR | UPDATE_SETTLE_SECONDS | UPDATE_SKIP_PULL) ;;
      *) continue ;;
    esac
    [[ -n ${!key+x} ]] && continue
    # Strip matching surrounding quotes, or an unquoted trailing comment.
    if [[ $val =~ ^\"(.*)\"[[:space:]]*$ || $val =~ ^\'(.*)\'[[:space:]]*$ ]]; then
      val=${BASH_REMATCH[1]}
    else
      val=${val%%[[:space:]]#*}
      val=${val%"${val##*[![:space:]]}"}
    fi
    export "$key=$val"
  done <"$file"
}

# ---------------------------------------------------------------------------------------------
# Docker helpers
# ---------------------------------------------------------------------------------------------
container_of() { dc ps -a -q "$1" 2>/dev/null | head -n 1; }
image_of_container() { docker inspect -f '{{.Image}}' "$1" 2>/dev/null; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null; }
running_hash() { docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$1" 2>/dev/null; }
desired_hash() { dc config --hash "$1" 2>/dev/null | awk -v s="$1" '$1 == s { print $2 }'; }
short() { local id=${1#sha256:}; printf '%s' "${id:0:12}"; }

# <registry/repo>:<tag>[@digest] -> <registry/repo> (a registry port is not a tag).
image_repo() {
  local ref=${1%%@*} last
  last=${ref##*/}
  if [[ $last == *:* ]]; then printf '%s' "${ref%:*}"; else printf '%s' "$ref"; fi
}

file_sha() { if [[ -r $1 ]]; then sha256sum "$1" | awk '{ print $1 }'; else echo none; fi; }

# wait_healthy SERVICE TIMEOUT_SECONDS
wait_healthy() {
  local svc=$1 timeout=$2 start now cid state status health restarts last=''
  start=$(date +%s)
  while :; do
    now=$(date +%s)
    cid=$(container_of "$svc")
    if [[ -n $cid ]]; then
      state=$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}' "$cid" 2>/dev/null || echo 'missing none 0')
      read -r status health restarts <<<"$state"
      if [[ $state != "$last" ]]; then
        log "  $svc: status=$status health=$health restarts=$restarts ($((now - start))s)"
        last=$state
      fi
      case $status/$health in
        running/healthy | running/none)
          return 0
          ;;
        */unhealthy)
          err "$svc reported unhealthy"
          return 1
          ;;
        exited/* | dead/*)
          err "$svc exited (status=$status)"
          return 1
          ;;
      esac
      if [[ $restarts -gt 0 ]]; then
        err "$svc is restarting (crash loop, restarts=$restarts)"
        return 1
      fi
    fi
    if ((now - start >= timeout)); then
      err "$svc not healthy after ${timeout}s"
      return 1
    fi
    sleep 2
  done
}

show_logs() { dc logs --no-color --tail 30 "$1" 2>&1 | sed 's/^/    | /' >&2 || true; }

# The proxy must reach the new container by name (Docker DNS updated) and get 200 on /healthz;
# then give Caddy's 1s active health check time to put it back in rotation.
settle_behind_proxy() {
  local svc=$1 i
  [[ -n $(container_of proxy) ]] || return 0
  for i in $(seq 1 15); do
    if dc exec -T proxy wget -q -O /dev/null -T 3 "http://$svc:3000/healthz" 2>/dev/null; then
      sleep "$SETTLE"
      return 0
    fi
    sleep 1
  done
  err "the proxy cannot reach $svc:3000/healthz"
  return 1
}

run_budget() {
  local cid rc
  log "re-running the budget init container"
  dc up -d --no-deps --force-recreate budget >/dev/null 2>&1 || return 1
  cid=$(container_of budget)
  [[ -n $cid ]] || return 1
  rc=$(docker wait "$cid")
  if [[ $rc != 0 ]]; then
    show_logs budget
    return 1
  fi
}

# --- AppHarbor deployer (owned by the deployer; keep this block minimal) -------------------
# Services of the platform component "deployer" (a platform_update job may list it in
# `components`). They are rolled like the worker: recreate, then wait for the healthcheck.
# docker-guard first: the deployer only talks to Docker through it.
DEPLOYER_SERVICES=(docker-guard deployer)

# Graceful reload of the proxy configuration (Caddy admin API on its UNIX socket). The deployer
# reloads the same way after each deploy (it rewrites the generated apps file first).
caddy_reload() {
  dc exec -T proxy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
}
# --- end AppHarbor deployer ------------------------------------------------------------------

recreate() {
  log "recreating $1"
  dc up -d --no-deps --force-recreate "$1"
}

# update_service SERVICE -> 0 if recreated and healthy
update_service() {
  local svc=$1
  recreate "$svc" || return 1
  if ! wait_healthy "$svc" "$HEALTH_TIMEOUT"; then
    show_logs "$svc"
    return 1
  fi
  case $svc in app-host-*) settle_behind_proxy "$svc" || return 1 ;; esac
  log "$svc is healthy on $(short "$NEW_ID")"
}

is_bad() { [[ -f $BAD_FILE ]] && grep -q "^$1 " "$BAD_FILE"; }

mark_bad() {
  printf '%s %s %s\n' "$1" "$(ts)" "$2" >>"$BAD_FILE"
  warn "image $(short "$1") marked bad: it will be skipped until a newer image is published (or --force)"
}

# Point the local APP_IMAGE tag back at the running image (OLD_REF) so that what
# `docker compose up` would start is always what is running.
restore_tag() {
  [[ -n ${OLD_REF:-} && -n $(image_id "$OLD_REF") ]] || return 0
  [[ $(image_id "$APP_IMAGE") == "$(image_id "$OLD_REF")" ]] && return 0
  docker tag "$OLD_REF" "$APP_IMAGE"
}

# rollback FAILED_SERVICE [UPDATED_SERVICES...]  (services are recreated in that order)
rollback() {
  local failed=$1 svc
  err "rollout of $(short "$NEW_ID") failed at $failed: rolling back to $(short "$OLD_ID")"
  if [[ -z $OLD_REF ]]; then
    [[ $NEW_ID != "$OLD_ID" ]] && mark_bad "$NEW_ID" "failed-at=$failed"
    die "no rollback point (the previous image has no tag): fix the services by hand"
  fi
  docker tag "$OLD_REF" "$APP_IMAGE"
  run_budget || warn "budget re-run on the previous image failed"
  for svc in "$@"; do
    [[ $svc == budget ]] && continue # one-shot: already re-run above
    if recreate "$svc" && wait_healthy "$svc" "$HEALTH_TIMEOUT"; then
      case $svc in app-host-*) settle_behind_proxy "$svc" || true ;; esac
      log "$svc rolled back to $(short "$OLD_ID")"
    else
      err "$svc did not come back on the previous image either: manual action needed (docker compose logs $svc)"
    fi
  done
  if [[ $NEW_ID != "$OLD_ID" ]]; then
    mark_bad "$NEW_ID" "failed-at=$failed"
  else
    err "the image did not change (configuration change only): fix docker-compose.yml/.env and re-run"
  fi
  exit 1
}

# ---------------------------------------------------------------------------------------------
# Sources: git and registry
# ---------------------------------------------------------------------------------------------
is_git_checkout() { command -v git >/dev/null && git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; }

# Run git as the owner of the checkout (root running git would leave root-owned files behind).
git_repo() {
  local owner home
  owner=$(stat -c %U "$REPO_DIR")
  if [[ $EUID -eq 0 && $owner != root && $owner != UNKNOWN ]] && command -v runuser >/dev/null; then
    home=$(getent passwd "$owner" | cut -d: -f6)
    runuser -u "$owner" -- env HOME="${home:-/}" git -C "$REPO_DIR" "$@"
  else
    git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" "$@"
  fi
}

# git_update -> 0 updated or already current, 1 failure
git_update() {
  local branch remote before after
  branch=${UPDATE_GIT_BRANCH:-$(git_repo rev-parse --abbrev-ref HEAD)}
  remote=${UPDATE_GIT_REMOTE:-origin}
  if [[ $branch == HEAD ]]; then
    err "the checkout is on a detached HEAD: set UPDATE_GIT_BRANCH"
    return 1
  fi
  git_repo fetch --quiet "$remote" "$branch" || return 1
  before=$(git_repo rev-parse HEAD)
  after=$(git_repo rev-parse FETCH_HEAD)
  if [[ $before == "$after" ]]; then
    log "git: $branch is current ($(git_repo rev-parse --short HEAD))"
    return 0
  fi
  if [[ $DRY_RUN == 1 ]]; then
    log "[dry-run] git: $(git_repo rev-list --count "HEAD..FETCH_HEAD") new commit(s) on $remote/$branch, would fast-forward"
    return 0
  fi
  git_repo merge --ff-only --quiet FETCH_HEAD || return 1
  log "git: $branch fast-forwarded ${before:0:7} -> ${after:0:7}"
}

fetch_sources() {
  if [[ $SKIP_PULL == 1 ]]; then
    log "UPDATE_SKIP_PULL=1: not pulling (testing aid); deploying the local $APP_IMAGE"
    return 0
  fi
  case $SOURCE in
    git)
      is_git_checkout || die "UPDATE_SOURCE=git but $REPO_DIR is not a git checkout (or git is missing)"
      git_update || die "git pull --ff-only failed (local changes or diverged branch?)"
      local head
      head=$(git_repo rev-parse HEAD)
      if [[ $FORCE == 1 || -z $(image_id "$APP_IMAGE") || $(cat "$STATE_DIR/built-commit" 2>/dev/null) != "$head" ]]; then
        if [[ $DRY_RUN == 1 ]]; then
          log "[dry-run] would build $APP_IMAGE from ${head:0:7}"
        else
          log "building $APP_IMAGE from ${head:0:7}"
          dc build app-host-blue
          printf '%s\n' "$head" >"$STATE_DIR/built-commit"
        fi
      fi
      ;;
    registry)
      if [[ $PULL_REPO == 1 ]]; then
        if is_git_checkout; then
          git_update || warn "git pull of the deploy checkout failed; continuing with the image update"
        else
          log "not a git checkout (or git missing): compose file updates must be copied by hand"
        fi
      fi
      log "pulling $APP_IMAGE"
      docker pull --quiet "$APP_IMAGE" >/dev/null || die "docker pull $APP_IMAGE failed (registry down? private package without docker login?)"
      ;;
    *) die "UPDATE_SOURCE must be 'registry' or 'git' (got '$SOURCE')" ;;
  esac
}

# ---------------------------------------------------------------------------------------------
main() {
  while [[ $# -gt 0 ]]; do
    case $1 in
      --dry-run | -n) DRY_RUN=1 ;;
      --force | -f) FORCE=1 ;;
      -h | --help) usage 0 ;;
      *)
        err "unknown argument: $1"
        usage 2
        ;;
    esac
    shift
  done

  cd "$REPO_DIR"
  load_env_file "${APPHOST_ENV_FILE:-$REPO_DIR/.env}"
  export APP_IMAGE=${APP_IMAGE:-ghcr.io/flocom/appharbor:latest}
  export COMPOSE_ANSI=never
  SOURCE=${UPDATE_SOURCE:-registry}
  HEALTH_TIMEOUT=${UPDATE_HEALTH_TIMEOUT:-120}
  HEALTH_TIMEOUT=${HEALTH_TIMEOUT%s}
  PULL_REPO=${UPDATE_PULL_REPO:-1}
  SKIP_PULL=${UPDATE_SKIP_PULL:-0}
  SETTLE=${UPDATE_SETTLE_SECONDS:-5}
  STATE_DIR=${UPDATE_STATE_DIR:-$REPO_DIR/.update-state}
  BAD_FILE=$STATE_DIR/bad-images
  CADDY_SHA_FILE=$STATE_DIR/caddyfile.sha256
  CADDYFILE=$REPO_DIR/docker/caddy/Caddyfile
  [[ $HEALTH_TIMEOUT =~ ^[0-9]+$ ]] || die "UPDATE_HEALTH_TIMEOUT must be a number of seconds"

  command -v docker >/dev/null || die "docker not found"
  docker info >/dev/null 2>&1 || die "cannot talk to the Docker daemon (root or docker group needed)"
  docker compose version >/dev/null 2>&1 || die "the docker compose plugin is missing"

  mkdir -p "$STATE_DIR"
  exec 9>"$STATE_DIR/lock"
  if ! flock -n 9; then
    log "another update is already running; nothing to do"
    exit 0
  fi
  if [[ -e $STATE_DIR/paused && $FORCE == 0 ]]; then
    log "updates are paused ($STATE_DIR/paused exists); remove it to resume"
    exit 0
  fi

  [[ $DRY_RUN == 1 ]] && log "dry run: nothing that runs will be changed"
  log "checking for updates (source=$SOURCE image=$APP_IMAGE)"

  local blue_cid
  blue_cid=$(container_of app-host-blue)
  if [[ -z $blue_cid ]]; then
    warn "app-host-blue does not exist: the stack is not deployed. Start it once with: docker compose up -d --remove-orphans"
    exit 0
  fi
  OLD_ID=$(image_of_container "$blue_cid")

  # Keep a name on the running image before the pull/build moves APP_IMAGE: with the containerd
  # image store an image that loses its last tag can no longer be referenced (nor rolled back to).
  REPO=$(image_repo "$APP_IMAGE")
  OLD_REF=$REPO:current
  if [[ $(image_id "$OLD_REF") != "$OLD_ID" ]]; then
    if [[ $(image_id "$APP_IMAGE") == "$OLD_ID" ]]; then
      [[ $DRY_RUN == 1 ]] || docker tag "$APP_IMAGE" "$OLD_REF"
    else
      warn "the running image $(short "$OLD_ID") has no tag (pulled/built by hand?): a failed rollout could not be rolled back"
      OLD_REF=
    fi
  fi

  fetch_sources

  NEW_ID=$(image_id "$APP_IMAGE")
  [[ -n $NEW_ID ]] || die "image $APP_IMAGE not found locally after the update step"

  # Never leave the local tag pointing at an image that is not running when we stop early.
  if [[ $DRY_RUN == 1 ]]; then
    trap 'restore_tag || true' EXIT
  fi

  if [[ $NEW_ID != "$OLD_ID" ]] && is_bad "$NEW_ID" && [[ $FORCE == 0 ]]; then
    log "image $(short "$NEW_ID") is marked bad (failed rollout earlier); staying on $(short "$OLD_ID")"
    restore_tag
    exit 0
  fi

  # What changed?
  local svc cid todo=() proxy_recreate=0 caddy_reload=0 budget_rerun=0 reasons=()
  for svc in app-host-blue app-host-green worker "${DEPLOYER_SERVICES[@]}"; do # deployer: see DEPLOYER_SERVICES
    cid=$(container_of "$svc")
    if [[ $FORCE == 1 ]]; then
      todo+=("$svc")
    elif [[ -z $cid ]]; then
      todo+=("$svc")
      reasons+=("$svc missing")
    elif [[ $(image_of_container "$cid") != "$NEW_ID" ]]; then
      todo+=("$svc")
      reasons+=("$svc image $(short "$(image_of_container "$cid")") -> $(short "$NEW_ID")")
    elif [[ $(running_hash "$cid") != "$(desired_hash "$svc")" ]]; then
      todo+=("$svc")
      reasons+=("$svc configuration changed")
    fi
  done
  cid=$(container_of budget)
  if [[ $FORCE == 1 || -z $cid || $(image_of_container "$cid") != "$NEW_ID" || $(running_hash "$cid") != "$(desired_hash budget)" ]]; then
    budget_rerun=1
  fi
  cid=$(container_of proxy)
  if [[ -n $cid && $(running_hash "$cid") != "$(desired_hash proxy)" ]]; then
    proxy_recreate=1
    reasons+=("proxy definition changed")
  fi
  local caddy_sha
  caddy_sha=$(file_sha "$CADDYFILE")
  if [[ ! -f $CADDY_SHA_FILE ]]; then
    # First run: the running proxy was started from the current file.
    [[ $DRY_RUN == 1 ]] || printf '%s\n' "$caddy_sha" >"$CADDY_SHA_FILE"
  elif [[ $(cat "$CADDY_SHA_FILE") != "$caddy_sha" && $proxy_recreate == 0 ]]; then
    caddy_reload=1
    reasons+=("Caddyfile changed")
  fi

  if [[ ${#todo[@]} -eq 0 && $proxy_recreate == 0 && $caddy_reload == 0 ]]; then
    log "up to date ($(short "$NEW_ID"))"
    exit 0
  fi
  [[ $FORCE == 1 ]] && reasons+=("--force")
  log "update needed: ${reasons[*]}"
  log "plan: budget=$budget_rerun services=[${todo[*]}] proxy_recreate=$proxy_recreate caddy_reload=$caddy_reload"
  if [[ $DRY_RUN == 1 ]]; then
    log "[dry-run] stopping here"
    exit 0
  fi

  # Rollback point.
  if [[ -z $OLD_REF && $NEW_ID != "$OLD_ID" && $FORCE == 0 ]]; then
    die "refusing to roll out $(short "$NEW_ID") without a rollback point; re-run with --force to accept"
  fi
  local rollback_ref=$REPO:rollback
  if [[ -n $OLD_REF && $NEW_ID != "$OLD_ID" ]]; then
    docker tag "$OLD_REF" "$rollback_ref"
    log "previous image $(short "$OLD_ID") tagged $rollback_ref"
  fi

  if [[ $budget_rerun == 1 ]] && ! run_budget; then
    err "the budget container failed on the new image"
    rollback budget
  fi

  # Proxy first: it must already route correctly (health probe, retries) while the colours roll.
  if [[ $proxy_recreate == 1 ]]; then
    warn "the proxy definition in docker-compose.yml changed: recreating the proxy (sub-second gap for new connections)"
    recreate proxy
    wait_healthy proxy 60 || die "proxy is not healthy after recreation: docker compose logs proxy"
  elif [[ $caddy_reload == 1 ]]; then
    log "Caddyfile changed: graceful reload"
    if ! caddy_reload; then
      die "caddy reload failed (invalid Caddyfile?); the proxy keeps running the previous config"
    fi
  fi

  local done_list=()
  for svc in "${todo[@]}"; do
    if ! update_service "$svc"; then
      # Roll back the failed one first, then the ones already updated (most recent first).
      local rev=() i
      for ((i = ${#done_list[@]} - 1; i >= 0; i--)); do rev+=("${done_list[i]}"); done
      rollback "$svc" "${rev[@]}"
    fi
    done_list+=("$svc")
  done

  printf '%s\n' "$caddy_sha" >"$CADDY_SHA_FILE"
  printf '%s %s\n' "$NEW_ID" "$(ts)" >"$STATE_DIR/deployed"
  docker tag "$APP_IMAGE" "$REPO:current"

  docker image prune -f >/dev/null 2>&1 || true
  log "update complete: running $(short "$NEW_ID") (rollback image: $rollback_ref)"
}

# Everything is in functions and main is called on the last line, so bash has parsed the whole
# script before running it: a `git pull` that rewrites this file mid-run cannot break it.
main "$@"
exit $?
