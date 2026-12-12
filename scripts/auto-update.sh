#!/usr/bin/env bash
# Zero-downtime self-update of the Shopify App Host stack, and the host side of the console's
# "update the stack now" button. Run by systemd timers (scripts/install-autoupdate.sh);
# idempotent, never overlaps itself (one flock shared with backups and major upgrades).
#
#   scripts/auto-update.sh [--dry-run] [--force] [--check-only] [--components a,b,...]
#   scripts/auto-update.sh --jobs
#
#   (no mode)      timer run: check + update every component, then run queued console jobs
#   --jobs         only claim and run queued platform_jobs (poller, every ~15 s); silent when idle
#   --check-only   look for updates and publish them to platform_status; change nothing
#   --components   limit to some of: app-host worker deployer console mcp proxy postgres redis
#                  haproxy etcd cloudflared
#   --dry-run      like --check-only, plus show what would be done for the app tier
#   --force        redeploy even when up to date or marked bad, run even when paused
#
# Components and how each is updated (always one container at a time, `--no-deps`)
#   app-host / worker  APP_IMAGE (CI image, cosign-verified): blue then green (the proxy routes
#                      around the colour being replaced), then the worker. Rollback image kept
#                      as <repo>:rollback; a failed image is recorded as bad and skipped.
#   deployer / console / mcp services on APP_IMAGE roll with the app tier, after the app-hosts
#                      and the worker (docker-guard, deployer, the console, then the MCP server;
#                      console and mcp are single instances: a few seconds of unavailability
#                      while each is recreated; MCP clients retry). One
#                      that was ALREADY unhealthy before the run (e.g. console not configured
#                      yet) is updated last, best effort, and never triggers a rollback of the
#                      tier. Services with their own image (DEPLOYER_SERVICES below) are pulled
#                      + recreated and put back on their previous image if unhealthy.
#   proxy, haproxy, cloudflared  stateless pairs: one instance, wait healthy, then the other.
#                      A recreated proxy / HAProxy is re-attached to the deployed apps' networks
#                      (appnet-*) right away, copied from its peer, before the peer is touched.
#   redis              replica first, Sentinel failover, then the old master; Sentinels last.
#   postgres           Patroni: replica first, switchover, then the old leader. MINOR versions
#                      only: the major is never changed here (scripts/pg-major-upgrade.sh).
#   etcd               single member, recreated in place (Patroni rides it out: failsafe mode).
#   Platform images are pinned as repo:tag@sha256 (managed block in the env file, see
#   scripts/lib/platform.sh); a failed component is rolled back to its previous pin.
#
# Console jobs (platform_jobs, kind platform_*), claimed with FOR UPDATE SKIP LOCKED:
#   platform_update            {check_only?, components?, override_pause?}
#   platform_backup            scripts/pg-backup.sh backup
#   platform_pg_major_upgrade  {target_major} -> scripts/pg-major-upgrade.sh (DOWNTIME)
#   Progress goes to platform_status ('updater' row + one row per component); the job's
#   result is a JSON object per component. Secrets never appear in argv or logs (redacted).
#
# Configuration (environment, else the stack's .env file; the environment wins)
#   APP_IMAGE                image of budget/app-host/worker   (ghcr.io/flocom/appharbor:latest)
#   UPDATE_SOURCE            registry | git                    (registry)
#   UPDATE_VERIFY_SIGNATURE  cosign keyless check of APP_IMAGE (1)
#   UPDATE_SIGNATURE_REPO / UPDATE_SIGNATURE_BRANCH  expected CI identity (flocom/AppHarbor, main)
#   UPDATE_PLATFORM          also update the platform components (1)
#   UPDATE_HEALTH_TIMEOUT    seconds to wait for "healthy"     (120)
#   UPDATE_SETTLE_SECONDS    pause between the two members of a pair (5)
#   UPDATE_GIT_BRANCH / UPDATE_GIT_REMOTE  git mode           (checked-out branch, origin)
#   UPDATE_PULL_REPO         registry mode: also git pull --ff-only (1)
#   UPDATE_REGISTRY_MIRROR   fallback registry for Docker Hub images (mirror.gcr.io)
#   UPDATE_PRUNE             prune dangling images after an update (1)
#   UPDATE_STATE_DIR         lock, pause flag, bad images, logs (<repo>/.update-state)
#   APPHOST_ENV_FILE         file these settings are read from  (<repo>/.env)
#   UPDATE_SKIP_PULL         TESTING AID: deploy what is tagged locally (0)
#
# Pause automatic updates: `touch <state dir>/paused` (remove to resume). Console jobs are then
#   refused unless they carry override_pause: true.
#
# Exit codes: 0 updated / up to date / skipped / paused, 1 failure (rolled back), 2 usage.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=${APPHOST_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}

DRY_RUN=0
FORCE=0

# >>> deployer services (maintained by the deployer; the 'deployer' update component) >>>
DEPLOYER_SERVICES=(docker-guard deployer)
# <<< deployer services <<<

ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# Every message is redacted (values of the secret keys of the env file, URL passwords) before it
# reaches the journal or the log tail published to the console.
SECRET_VALUES=()
redact() {
  local s=$1 v
  for v in "${SECRET_VALUES[@]}"; do s=${s//"$v"/***}; done
  sed -E 's#(://[^:/@ ]*:)[^@/ ]+@#\1***@#g; s#((password|passwd|secret|token)[=:] *)[^ ,;]+#\1***#Ig' <<<"$s"
}
# redact_stream: redact every line of stdin (child script output kept in the log tail)
redact_stream() {
  local l
  while IFS= read -r l || [[ -n $l ]]; do redact "$l"; done
}
emit() {
  local line
  line=$(redact "$*")
  if [[ -n ${LOG_FILE:-} ]]; then printf '%s\n' "$line" >>"$LOG_FILE" 2>/dev/null || true; fi
  printf '%s\n' "$line"
}
log() { emit "$(ts) auto-update: $*"; }
warn() { emit "$(ts) auto-update: WARNING: $*" >&2; }
err() { emit "$(ts) auto-update: ERROR: $*" >&2; }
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
        UPDATE_PULL_REPO | UPDATE_STATE_DIR | UPDATE_SETTLE_SECONDS | UPDATE_SKIP_PULL | \
        UPDATE_VERIFY_SIGNATURE | UPDATE_SIGNATURE_BRANCH | UPDATE_SIGNATURE_REPO | UPDATE_PLATFORM | \
        UPDATE_REGISTRY_MIRROR | UPDATE_BUILD_CA_FILE | UPDATE_PRUNE | UPDATE_PUBLISH_STATUS | COSIGN_BIN) ;;
      *)
        # Remember secret values (never printed), only to redact them from logs.
        if [[ $key =~ (PASSWORD|PASS|SECRET|TOKEN|KEYS)$ ]]; then
          val=${val#\"}
          val=${val%\"}
          [[ ${#val} -ge 6 ]] && SECRET_VALUES+=("$val")
        fi
        continue
        ;;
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
# Registry (index/manifest) digest of a local image for REPO, which is what cosign verifies. On the
# classic image store the image ID is the config digest, never signed; on the containerd store the
# ID already is the index digest. Falls back to the ID when no RepoDigest matches.
repo_digest_of() {
  local d
  d=$(timeout 60 docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$1" 2>/dev/null |
    awk -v r="$2@" 'index($0, r) == 1 { print substr($0, length(r) + 1); exit }')
  printf '%s' "${d:-$1}"
}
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

# ready_via_proxy SERVICE: /readyz of an app-host (Postgres + Redis reachable), asked from a proxy.
ready_via_proxy() {
  local p
  for p in proxy proxy-2; do
    [[ -n $(container_of "$p") ]] || continue
    dc exec -T "$p" wget -q -O /dev/null -T 5 "http://$1:3000/readyz" 2>/dev/null
    return
  done
  return 1
}

# ready_gate SERVICE: /healthz only says the process serves HTTP. An image that cannot reach
# Postgres or Redis (wrong client config, missing variable, driver regression) passes it while
# failing most real requests: wait up to READY_TIMEOUT for /readyz. If it never gets ready, the
# image is blamed only when the other colour (previous image) is ready: when both fail it is an
# outage of the data layer, which neither a rollback nor a "bad image" mark would fix.
ready_gate() {
  local svc=$1 peer deadline=$((SECONDS + READY_TIMEOUT))
  while ((SECONDS < deadline)); do
    ready_via_proxy "$svc" && return 0
    sleep 2
  done
  case $svc in app-host-blue) peer=app-host-green ;; *) peer=app-host-blue ;; esac
  if ready_via_proxy "$peer"; then
    err "$svc is healthy but its /readyz failed for ${READY_TIMEOUT}s while $peer is ready: the new image cannot reach its data stores"
    show_logs "$svc"
    return 1
  fi
  warn "$svc: /readyz failing, but $peer is not ready either (data layer down?): not blaming the image"
}

# Every proxy must reach the new container by name (Docker DNS updated) and get 200 on
# /healthz; then give Caddy's 1s active health check time to put it back in rotation.
settle_behind_proxy() {
  local svc=$1 p i ok
  for p in proxy proxy-2; do
    [[ -n $(container_of "$p") ]] || continue
    ok=0
    for i in $(seq 1 15); do
      if dc exec -T "$p" wget -q -O /dev/null -T 3 "http://$svc:3000/healthz" 2>/dev/null; then
        ok=1
        break
      fi
      sleep 1
    done
    if ((!ok)); then
      err "$p cannot reach $svc:3000/healthz"
      return 1
    fi
  done
  sleep "$SETTLE"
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

recreate() {
  log "recreating $1"
  reap_leftovers "$1"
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
  case $svc in app-host-*) { settle_behind_proxy "$svc" && ready_gate "$svc"; } || return 1 ;; esac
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
  set_state rolling_back
  if [[ -z $OLD_REF ]]; then
    result_add "$(comp_of_service "$failed")" failed "no rollback point: manual action needed"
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
  result_add "$(comp_of_service "$failed")" failed-rolled-back "image $(short "$NEW_ID") failed at $failed, previous image restored"
  exit 1
}

# ---------------------------------------------------------------------------------------------
# Sources: git and registry
# ---------------------------------------------------------------------------------------------
is_git_checkout() { command -v git >/dev/null && git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; }

# Run git as the owner of the checkout (root running git would leave root-owned files behind).
# In a subshell with umask 022: the systemd units run with UMask=0077, and a file git rewrites
# under it would become 0600, unreadable by the non-root containers that bind-mount it (Caddyfile
# for caddy, haproxy.cfg for haproxy, the redis scripts): the next reload or restart would fail.
git_repo() (
  umask 022
  local owner home
  owner=$(stat -c %U "$REPO_DIR")
  if [[ $EUID -eq 0 && $owner != root && $owner != UNKNOWN ]] && command -v runuser >/dev/null; then
    home=$(getent passwd "$owner" | cut -d: -f6)
    # Bounded: a hung remote (network outage, stuck TLS) must never hold the updater lock.
    timeout "${UPDATE_GIT_TIMEOUT:-300}" runuser -u "$owner" -- env HOME="${home:-/}" GIT_TERMINAL_PROMPT=0 git -C "$REPO_DIR" "$@"
  else
    GIT_TERMINAL_PROMPT=0 timeout "${UPDATE_GIT_TIMEOUT:-300}" git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" "$@"
  fi
)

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
          timeout 3600 docker compose build app-host-blue || die "building $APP_IMAGE failed (or took more than 1 hour)"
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
      if ! timeout 900 docker pull --quiet "$APP_IMAGE" >/dev/null; then
        # Recorded, or the console's last result would just lack the app tier.
        result_add app-host check-failed "docker pull failed (registry unreachable or rate-limited); retried next run"
        die "docker pull $APP_IMAGE failed (registry down? private package without docker login?)"
      fi
      ;;
    *) die "UPDATE_SOURCE must be 'registry' or 'git' (got '$SOURCE')" ;;
  esac
}

# ---------------------------------------------------------------------------------------------
# Caddy: graceful config reload of every proxy instance. Each instance's admin API listens on its
# own UNIX socket (CADDY_ADMIN_SOCKET in its environment, see docker/caddy/Caddyfile); the same
# sockets are used by the deployer after each deploy.
# ---------------------------------------------------------------------------------------------
caddy_reload() {
  local svc rc=0
  for svc in proxy proxy-2; do
    [[ -n $(container_of "$svc") ]] || continue
    # shellcheck disable=SC2016 # expanded inside the container
    dc exec -T "$svc" sh -c 'exec caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile --address "unix/${CADDY_ADMIN_SOCKET:-/run/caddy-admin/admin.sock}"' || rc=1
  done
  return $rc
}

# ---------------------------------------------------------------------------------------------
# Keyless signature of the app image (cosign / Sigstore): only images signed by the CI workflow
# of the default branch are deployed.
# ---------------------------------------------------------------------------------------------
verify_signature() {
  local ref=$1 cosign identity out
  [[ $VERIFY_SIG == 1 ]] || {
    warn "UPDATE_VERIFY_SIGNATURE=0: deploying $ref WITHOUT signature verification"
    return 0
  }
  cosign=${COSIGN_BIN:-cosign}
  if ! command -v "$cosign" >/dev/null; then
    err "cosign is not installed (scripts/install-autoupdate.sh installs it); refusing to deploy an unverified image"
    return 1
  fi
  identity="https://github.com/${UPDATE_SIGNATURE_REPO:-flocom/AppHarbor}/.github/workflows/ci.yml@refs/heads/${UPDATE_SIGNATURE_BRANCH:-main}"
  log "verifying the signature of $ref (identity $identity)"
  if out=$(timeout 180 "$cosign" verify --certificate-identity "$identity" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com "$ref" 2>&1 >/dev/null) ||
    out=$(timeout 180 "$cosign" verify --new-bundle-format=false --certificate-identity "$identity" \
      --certificate-oidc-issuer https://token.actions.githubusercontent.com "$ref" 2>&1 >/dev/null); then
    log "signature OK"
    return 0
  fi
  err "signature verification FAILED for $ref: $(tail -n 2 <<<"$out" | tr '\n' ' ' | cut -c1-300)"
  # 2 = definitive (unsigned / signed by someone else): the image is marked bad.
  # 1 = could not verify (network, Rekor/Fulcio/TUF unreachable): refused this time, retried later.
  if grep -qiE 'no signatures found|no matching signatures|none of the expected identities|expected .* got|certificate identity' <<<"$out"; then
    return 2
  fi
  return 1
}

comp_of_service() {
  case $1 in
    app-host-* | budget) echo app-host ;;
    proxy | proxy-2) echo proxy ;;
    docker-guard) echo deployer ;;
    *) echo "$1" ;;
  esac
}

# Control-plane services (deployer, docker-guard, console, mcp) that are not healthy BEFORE the
# run: their failure says nothing about the new image, so they must not roll back the tier.
is_control_plane() { case $1 in deployer | docker-guard | console | mcp) return 0 ;; *) return 1 ;; esac; }
already_unhealthy() {
  local cid=$1 h
  [[ -n $cid ]] || return 1
  h=$(docker inspect -f '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null)
  case $h in running/healthy | running/none | running/starting) return 1 ;; *) return 0 ;; esac
}

# Old single-node layout (services `postgres` + `redis`)? Then the stack must be migrated first.
legacy_layout() {
  [[ -n $(dc ps -a -q postgres 2>/dev/null) && -z $(dc ps -a -q pg-1 2>/dev/null) ]]
}

# ---------------------------------------------------------------------------------------------
# App tier: app-host-blue/green, worker (+ deployer/console/mcp when they use APP_IMAGE).
# Runs in a subshell (rollback/die exit it); results go to RESULTS_FILE.
# ---------------------------------------------------------------------------------------------
app_update() {
  local check_only=$1
  shift
  local want=("$@") svc cid comp

  local blue_cid
  blue_cid=$(container_of app-host-blue)
  if [[ -z $blue_cid ]]; then
    warn "app-host-blue does not exist: the stack is not deployed. Start it once with: docker compose up -d --remove-orphans"
    result_add app-host not-deployed ""
    return 0
  fi

  if [[ $check_only == 1 ]]; then
    local c
    for c in app-host worker deployer console mcp; do
      printf '%s\n' "${want[@]}" | grep -q "^${APP_SERVICES[$c]%% *}$" || continue
      set_step "$c: checking for a new image"
      check_app "$c"
      case $? in
        0)
          publish_component "$c"
          if [[ ${CHK_AVAIL[$c]} == 1 ]]; then result_add "$c" update-available "$(short "${CHK_CUR_DIGEST[$c]}") -> $(short "${CHK_NEW_DIGEST[$c]}")"; else result_add "$c" up-to-date ""; fi
          ;;
        2) result_add "$c" not-deployed "" ;;
        *)
          publish_component "$c" 0
          result_add "$c" check-failed "${CHK_NOTE[$c]}"
          ;;
      esac
    done
    return 0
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

  set_step "app: fetching $APP_IMAGE"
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
    result_add app-host skipped-bad "$(short "$NEW_ID") failed before"
    return 0
  fi

  if [[ $NEW_ID != "$OLD_ID" && $SOURCE == registry ]]; then
    set_step "app: verifying the signature of $(short "$NEW_ID")"
    local sig_rc=0
    verify_signature "$REPO@$(repo_digest_of "$NEW_ID" "$REPO")" || sig_rc=$?
    if ((sig_rc != 0)); then
      if ((sig_rc == 2)) && [[ $DRY_RUN != 1 ]]; then mark_bad "$NEW_ID" "signature-verification-failed"; fi
      restore_tag
      result_add app-host failed "signature verification failed: image $(short "$NEW_ID") refused"
      return 1
    fi
  elif [[ $NEW_ID != "$OLD_ID" ]]; then
    log "UPDATE_SOURCE=$SOURCE: image built locally from the checkout, no registry signature to verify"
  fi

  # What changed?
  local todo=() besteffort=() proxy_recreate=0 caddy_reload_needed=0 budget_rerun=0 reasons=()
  # Image each service runs before the roll: after a selective update (console job with a
  # component list) the services of the app tier no longer all run OLD_ID.
  local -A prev_img=()
  for svc in "${want[@]}"; do
    [[ $DRY_RUN == 1 ]] || reap_leftovers "$svc"
    cid=$(container_of "$svc")
    [[ -n $cid ]] && prev_img[$svc]=$(image_of_container "$cid")
    if is_control_plane "$svc" && already_unhealthy "$cid"; then
      besteffort+=("$svc")
      reasons+=("$svc already unhealthy (updated last, no rollback)")
    elif [[ $FORCE == 1 ]]; then
      todo+=("$svc")
    elif [[ -z $cid ]]; then
      todo+=("$svc")
      reasons+=("$svc missing")
    elif [[ $(docker inspect -f '{{.State.Status}}' "$cid" 2>/dev/null) != running ]]; then
      # Stopped by an interrupted run (or by hand): an up-to-date image does not make it serve.
      todo+=("$svc")
      reasons+=("$svc not running")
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
  for svc in proxy proxy-2; do
    cid=$(container_of "$svc")
    if [[ -n $cid && $(running_hash "$cid") != "$(desired_hash "$svc")" ]]; then
      proxy_recreate=1
      reasons+=("$svc definition changed")
    fi
  done
  local caddy_sha
  caddy_sha=$(file_sha "$CADDYFILE")
  if [[ ! -f $CADDY_SHA_FILE ]]; then
    # First run: the running proxy was started from the current file.
    [[ $DRY_RUN == 1 ]] || printf '%s\n' "$caddy_sha" >"$CADDY_SHA_FILE"
  elif [[ $(cat "$CADDY_SHA_FILE") != "$caddy_sha" && $proxy_recreate == 0 ]]; then
    caddy_reload_needed=1
    reasons+=("Caddyfile changed")
  fi

  if [[ ${#todo[@]} -eq 0 && ${#besteffort[@]} -eq 0 && $proxy_recreate == 0 && $caddy_reload_needed == 0 ]]; then
    log "app tier up to date ($(short "$NEW_ID"))"
    for svc in "${want[@]}"; do comp=$(comp_of_service "$svc"); grep -q "^$comp	" "$RESULTS_FILE" 2>/dev/null || result_add "$comp" up-to-date "$(short "$NEW_ID")"; done
    return 0
  fi
  [[ $FORCE == 1 ]] && reasons+=("--force")
  log "update needed: ${reasons[*]}"
  log "plan: budget=$budget_rerun services=[${todo[*]}] best-effort=[${besteffort[*]}] proxy_recreate=$proxy_recreate caddy_reload=$caddy_reload_needed"
  if [[ $DRY_RUN == 1 ]]; then
    log "[dry-run] stopping here"
    for svc in "${todo[@]}" "${besteffort[@]}"; do result_add "$(comp_of_service "$svc")" update-available "dry run"; done
    return 0
  fi
  set_state updating

  # Rollback point.
  if [[ -z $OLD_REF && $NEW_ID != "$OLD_ID" && $FORCE == 0 ]]; then
    result_add app-host failed "no rollback point (running image untagged); re-run with --force to accept"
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

  # Proxies first: they must already route correctly (health probe, retries) while the colours
  # roll. Recreated one at a time (the other one keeps serving cloudflared).
  if [[ $proxy_recreate == 1 ]]; then
    for svc in proxy proxy-2; do
      [[ -n $(container_of "$svc") ]] || continue
      set_step "proxy: recreating $svc (definition changed)"
      recreate "$svc"
      wait_healthy "$svc" 60 || die "$svc is not healthy after recreation: docker compose logs $svc"
      reattach_app_networks "$svc" || warn "$svc: re-attaching the app networks failed (the deployer retries within 15 s)"
      sleep "$SETTLE"
    done
  elif [[ $caddy_reload_needed == 1 ]]; then
    log "Caddyfile changed: graceful reload"
    if ! caddy_reload; then
      die "caddy reload failed (invalid Caddyfile?); the proxy keeps running the previous config"
    fi
  fi

  local done_list=()
  for svc in "${todo[@]}"; do
    set_step "app: rolling $svc onto $(short "$NEW_ID")"
    if ! update_service "$svc"; then
      # Roll back the failed one first, then the ones already updated (most recent first).
      local rev=() i
      for ((i = ${#done_list[@]} - 1; i >= 0; i--)); do rev+=("${done_list[i]}"); done
      rollback "$svc" "${rev[@]}"
    fi
    done_list+=("$svc")
  done

  # Services that were already unhealthy: recreate them on the new image, report, never roll back.
  for svc in "${besteffort[@]}"; do
    set_step "app: recreating $svc (was unhealthy before the update)"
    if recreate "$svc" && wait_healthy "$svc" "$HEALTH_TIMEOUT"; then
      done_list+=("$svc")
    else
      show_logs "$svc"
      result_add "$(comp_of_service "$svc")" failed "$svc was unhealthy before the update and still is (configuration?): docker compose logs $svc"
    fi
  done

  printf '%s\n' "$caddy_sha" >"$CADDY_SHA_FILE"
  printf '%s %s\n' "$NEW_ID" "$(ts)" >"$STATE_DIR/deployed"
  docker tag "$APP_IMAGE" "$REPO:current"
  for svc in "${want[@]}"; do
    comp=$(comp_of_service "$svc")
    grep -q "^$comp	" "$RESULTS_FILE" 2>/dev/null && continue
    if printf '%s\n' "${done_list[@]}" | grep -qx "$svc"; then
      result_add "$comp" updated "$(short "${prev_img[$svc]:-$OLD_ID}") -> $(short "$NEW_ID")"
    else
      result_add "$comp" up-to-date "$(short "$NEW_ID")"
    fi
  done
  log "app tier updated: running $(short "$NEW_ID") (rollback image: $rollback_ref)"
}

# ---------------------------------------------------------------------------------------------
# One run: app tier then platform components, with progress published to platform_status.
# run_all CHECK_ONLY COMPONENT...
# ---------------------------------------------------------------------------------------------
run_all() {
  local check_only=$1 comp svc app_svcs=() own_svcs=() plat=() rc=0
  shift
  for comp in "$@"; do
    if [[ -n ${APP_SERVICES[$comp]:-} ]]; then
      for svc in ${APP_SERVICES[$comp]}; do
        service_exists "$svc" || continue
        # deployer/console/mcp services built from APP_IMAGE roll with the app tier; the others
        # (own image, e.g. docker-guard) are pulled and recreated on their own.
        if [[ $comp == deployer || $comp == console || $comp == mcp ]] && [[ $(svc_config "$svc" image) != "$APP_IMAGE" ]]; then
          own_svcs+=("$comp:$svc")
          continue
        fi
        app_svcs+=("$svc")
      done
      local any=0
      for svc in ${APP_SERVICES[$comp]}; do service_exists "$svc" && any=1; done
      ((any)) || result_add "$comp" not-deployed ""
    elif [[ -n ${COMP_SERVICES[$comp]:-} ]]; then
      plat+=("$comp")
    fi
  done

  UPD_STARTED=$(ts) UPD_FINISHED='' UPD_STATE=checking
  updater_publish
  heartbeat_start

  if ((${#app_svcs[@]})); then
    (app_update "$check_only" "${app_svcs[@]}") || rc=1
  fi
  if ((${#own_svcs[@]})); then
    own_image_update "$check_only" "${own_svcs[@]}" || rc=1
  fi
  if ((${#plat[@]})) && [[ ${UPDATE_PLATFORM:-1} == 1 ]]; then
    if [[ $DRY_RUN == 1 ]]; then check_only=1; fi
    platform_run "$check_only" "${plat[@]}" || rc=1
  fi
  # Refresh what the console shows for the app tier after an update.
  if [[ $check_only != 1 ]]; then
    for comp in app-host worker deployer console mcp; do
      printf '%s\n' "$@" | grep -qx "$comp" || continue
      check_app "$comp" >/dev/null 2>&1 && publish_component "$comp"
    done
  fi

  heartbeat_stop
  results_failed && rc=1
  UPD_LAST_RESULT=$(results_json)
  UPD_FINISHED=$(ts)
  UPD_STEP=$([[ $rc == 0 ]] && echo "finished" || echo "finished with failures")
  UPD_STATE=${FINAL_STATE:-idle}
  updater_publish
  if [[ $check_only != 1 && ${UPDATE_PRUNE:-1} == 1 ]] && grep -q $'\tupdated\t' "$RESULTS_FILE" 2>/dev/null; then
    docker image prune -f >/dev/null 2>&1 || true
  fi
  return $rc
}

# ---------------------------------------------------------------------------------------------
# Host job runner: platform_jobs rows with kind platform_* (enqueued by the console) are claimed
# with FOR UPDATE SKIP LOCKED and executed here. Secrets never travel through jobs or argv.
# ---------------------------------------------------------------------------------------------
claim_job() {
  psql_leader <<'SQL'
SET log_statement = 'none';
UPDATE platform_jobs j SET status = 'running', started_at = now()
 WHERE j.id = (SELECT id FROM platform_jobs
                WHERE status = 'queued' AND kind LIKE 'platform\_%'
                ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
RETURNING j.id,
  -- Every column below is constrained to characters that can never contain psql's field
  -- separator (|) or a newline, so the row cannot be re-split into other fields by a crafted
  -- payload (defence in depth: the kind CHECK constraint is owned by the console's own role).
  CASE WHEN j.kind ~ '^platform_[a-z_]{1,40}$' THEN j.kind ELSE 'invalid' END,
  coalesce(j.payload->>'check_only', '') = 'true',
  coalesce(j.payload->>'override_pause', '') = 'true',
  coalesce((SELECT string_agg(c, ',') FROM jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(j.payload->'components') = 'array' THEN j.payload->'components' ELSE '[]'::jsonb END) c
     WHERE c ~ '^[a-z][a-z-]{0,19}$'), ''),
  coalesce(CASE WHEN j.payload->>'target_major' ~ '^[0-9]{2}$' THEN j.payload->>'target_major' END, ''),
  -- malformed "components": refuse the job rather than silently widening it to "everything"
  CASE WHEN coalesce(jsonb_typeof(j.payload->'components'), 'null') NOT IN ('array', 'null') THEN 'not-an-array'
       WHEN jsonb_typeof(j.payload->'components') = 'array' AND jsonb_array_length(j.payload->'components') = 0 THEN 'empty'
       WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(j.payload->'components') e
                     WHERE jsonb_typeof(j.payload->'components') = 'array'
                       AND (jsonb_typeof(e) <> 'string' OR e #>> '{}' !~ '^[a-z][a-z-]{0,19}$')) THEN 'invalid-name'
       ELSE '' END;
SQL
}

finish_job() {
  local id=$1 status=$2 json=$3 t i
  t=$(dq_tag)
  for i in $(seq 1 20); do
    psql_leader >/dev/null <<SQL && return 0
SET log_statement = 'none';
UPDATE platform_jobs SET status = '$status', finished_at = now(), result = \$$t\$$json\$$t\$::jsonb WHERE id = $id;
SQL
    sleep 3
  done
  err "could not record the result of job $id"
  return 1
}

# Jobs left 'running' while nobody holds the lock were interrupted (host reboot, killed run).
fail_orphaned_jobs() {
  psql_leader >/dev/null <<'SQL' || true
UPDATE platform_jobs SET status = 'failed', finished_at = now(),
       result = '{"error":"interrupted (the updater stopped while running this job)"}'::jsonb
 WHERE status = 'running' AND kind LIKE 'platform\_%';
SQL
}

run_job() {
  local id=$1 kind=$2 check_only=$3 override=$4 comps_csv=$5 target=$6 bad=${7:-} comps=() c status rc=0 json
  [[ $id =~ ^[0-9]+$ ]] || return 1
  : >"$RESULTS_FILE"
  : >"$LOG_FILE"
  UPD_JOB=$id
  log "job $id: $kind check_only=$check_only components=${comps_csv:-all}"
  case $kind in
    platform_update)
      if [[ -n $bad ]]; then
        log "job $id refused: malformed components ($bad)"
        finish_job "$id" failed "{\"error\":$(json_str "payload.components must be a non-empty array of: ${ALL_COMPONENTS[*]} ($bad)")}"
        return 1
      fi
      if [[ -n $comps_csv ]]; then
        IFS=',' read -r -a comps <<<"$comps_csv"
        for c in "${comps[@]}"; do
          if ! printf '%s\n' "${ALL_COMPONENTS[@]}" | grep -qxF -- "$c"; then
            finish_job "$id" failed "{\"error\":$(json_str "unknown component: $c")}"
            return 1
          fi
        done
      else
        comps=("${ALL_COMPONENTS[@]}")
      fi
      if [[ $check_only != t && -e $STATE_DIR/paused && $override != t ]]; then
        log "job $id refused: updates are paused"
        finish_job "$id" failed '{"error":"updates are paused on the host (remove the pause or set override_pause: true)","paused":true}'
        return 1
      fi
      [[ $check_only == t ]] && check_only=1 || check_only=0
      run_all "$check_only" "${comps[@]}" || rc=1
      json="{\"check_only\":$(json_bool "$check_only"),\"components\":$(results_json)}"
      ;;
    platform_backup)
      UPD_STARTED=$(ts) UPD_STATE=updating
      set_step "backup: running"
      updater_publish
      heartbeat_start
      APPHOST_LOCK_HELD=1 "$SCRIPT_DIR/pg-backup.sh" backup > >(redact_stream >>"$LOG_FILE") 2>&1 || rc=1
      heartbeat_stop
      json="{\"backup\":$(json_str "$(tail -n 5 "$LOG_FILE" | tr '\n' ' ')")}"
      ;;
    platform_pg_major_upgrade)
      if [[ -z $target ]]; then
        finish_job "$id" failed '{"error":"payload.target_major (e.g. \"17\") is required"}'
        return 1
      fi
      UPD_STARTED=$(ts) UPD_STATE=updating
      set_step "postgres: major upgrade to $target"
      updater_publish
      heartbeat_start
      APPHOST_LOCK_HELD=1 "$SCRIPT_DIR/pg-major-upgrade.sh" --to "$target" --yes > >(redact_stream >>"$LOG_FILE") 2>&1 || rc=1
      heartbeat_stop
      json="{\"target_major\":$(json_str "$target"),\"log\":$(json_str "$(tail -n 8 "$LOG_FILE" | tr '\n' ' ')")}"
      ;;
    *)
      finish_job "$id" failed '{"error":"unknown job kind"}'
      return 1
      ;;
  esac
  status='done'
  ((rc == 0)) || status=failed
  UPD_STATE=idle UPD_FINISHED=$(ts) UPD_LAST_RESULT=$json
  [[ -e $STATE_DIR/paused ]] && UPD_STATE=paused
  updater_publish
  finish_job "$id" "$status" "$json"
  UPD_JOB=null
  return $rc
}

run_jobs() {
  local row id kind check_only override comps target bad n=0
  fail_orphaned_jobs
  while ((n < 10)); do
    row=$(claim_job) || return 0
    [[ -n $row ]] || return 0
    IFS='|' read -r id kind check_only override comps target bad <<<"$row"
    # Second line of defence: every field must have the exact shape claim_job produces before
    # anything derived from a console payload reaches a command line.
    if ! [[ $id =~ ^[0-9]+$ && $kind =~ ^(platform_[a-z_]{1,40}|invalid)$ && $check_only =~ ^[tf]$ &&
      $override =~ ^[tf]$ && $comps =~ ^[a-z,-]*$ && $target =~ ^([0-9]{2})?$ && $bad =~ ^[a-z-]*$ ]]; then
      err "refusing a malformed job row"
      if [[ $id =~ ^[0-9]+$ ]]; then finish_job "$id" failed '{"error":"malformed job row"}' || true; fi
      n=$((n + 1))
      continue
    fi
    run_job "$id" "$kind" "$check_only" "$override" "$comps" "$target" "$bad" || true
    n=$((n + 1))
  done
}

# ---------------------------------------------------------------------------------------------
main() {
  local mode=timer check_only=0 comps_csv=''
  while [[ $# -gt 0 ]]; do
    case $1 in
      --dry-run | -n) DRY_RUN=1 ;;
      --force | -f) FORCE=1 ;;
      --jobs) mode='jobs' ;;
      --check-only) check_only=1 ;;
      --components)
        comps_csv=${2:-}
        shift
        ;;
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
  READY_TIMEOUT=30 # app-host /readyz after /healthz (ready_gate)
  VERIFY_SIG=${UPDATE_VERIFY_SIGNATURE:-1}
  STATE_DIR=${UPDATE_STATE_DIR:-$REPO_DIR/.update-state}
  BAD_FILE=$STATE_DIR/bad-images
  CADDY_SHA_FILE=$STATE_DIR/caddyfile.sha256
  CADDYFILE=$REPO_DIR/docker/caddy/Caddyfile
  [[ $HEALTH_TIMEOUT =~ ^[0-9]+$ ]] || die "UPDATE_HEALTH_TIMEOUT must be a number of seconds"

  command -v docker >/dev/null || die "docker not found"
  docker info >/dev/null 2>&1 || die "cannot talk to the Docker daemon (root or docker group needed)"
  docker compose version >/dev/null 2>&1 || die "the docker compose plugin is missing"

  mkdir -p "$STATE_DIR"
  chmod 0700 "$STATE_DIR" 2>/dev/null || true
  # One lock for the timer run and the job poller: they never overlap.
  exec 9>"$STATE_DIR/lock"
  if ! flock -n 9; then
    [[ $mode == jobs ]] || log "another update is already running; nothing to do"
    exit 0
  fi
  # Restores and major upgrades hold this lock while they flag the database as in maintenance:
  # a flag found now is left over from a killed run.
  rm -f "$STATE_DIR/db-maintenance"
  # 0600 env files holding secrets (scripts/lib/hostops.sh secret_env_file) are removed by an
  # EXIT trap; a run killed with SIGKILL leaves them behind. Nobody else can be using them now.
  rm -f "$STATE_DIR"/.env.??????
  LOG_FILE=$STATE_DIR/last-run.log
  RESULTS_FILE=$STATE_DIR/last-run.results
  : >"$RESULTS_FILE"

  # shellcheck source=lib/platform.sh
  source "$SCRIPT_DIR/lib/platform.sh"
  APP_SERVICES[deployer]="${DEPLOYER_SERVICES[*]}"

  if legacy_layout; then
    [[ $mode == jobs ]] && exit 0
    warn "this stack still runs the single-node layout (service 'postgres'): run scripts/migrate-to-ha.sh once; no update until then"
    exit 0
  fi

  if [[ $mode == jobs ]]; then
    # Nothing to do (and nothing logged) when no job is queued: this runs every 15 seconds.
    run_jobs
    exit 0
  fi

  : >"$LOG_FILE"
  local comps=()
  if [[ -n $comps_csv ]]; then IFS=',' read -r -a comps <<<"$comps_csv"; else comps=("${ALL_COMPONENTS[@]}"); fi
  if [[ -e $STATE_DIR/paused && $FORCE == 0 ]]; then
    log "updates are paused ($STATE_DIR/paused exists): only checking for new versions"
    check_only=1
    FINAL_STATE=paused
  fi
  [[ $DRY_RUN == 1 ]] && log "dry run: nothing that runs will be changed"
  log "checking for updates (source=$SOURCE image=$APP_IMAGE components=${comps[*]})"
  local rc=0
  run_all "$check_only" "${comps[@]}" || rc=1
  log "summary: $(tr '\t\n' ' ;' <"$RESULTS_FILE")"
  # WAL archiving / pg_wal / disk space: alerts on the console's backup card and in the journal.
  [[ $DRY_RUN == 1 ]] || storage_alerts || true
  # Console jobs queued while this run held the lock start now instead of at the next poll.
  [[ $DRY_RUN == 1 ]] || run_jobs || true
  exit $rc
}

# Everything is in functions and main is called on the last line, so bash has parsed the whole
# script before running it: a `git pull` that rewrites this file mid-run cannot break it.
main "$@"
