# shellcheck shell=bash disable=SC2034,SC2119,SC2120
# Platform (data / edge services) part of scripts/auto-update.sh: image pins, update checks,
# zero-downtime rolling procedures, the platform_status / platform_jobs bridge with the console.
# Sourced by auto-update.sh (needs its dc, log, warn, err, wait_healthy, container_of, ...).
#
# Components (console names) and the services they cover:
#   etcd        etcd                                 ETCD_IMAGE         new patch releases (tags)
#   haproxy     haproxy-1 haproxy-2                  HAPROXY_IMAGE      floating tag 3.2-alpine
#   redis       redis-1 redis-2 sentinel-1..3        REDIS_IMAGE        floating tag 7-bookworm
#   postgres    pg-1 pg-2                            PG_BASE_IMAGE      floating tag 16-bookworm
#   proxy       proxy proxy-2 (Caddy)                CADDY_IMAGE        floating tag 2-alpine
#   cloudflared cloudflared-1 cloudflared-2          CLOUDFLARED_IMAGE  newest release (tags)
# A floating tag never crosses a major version (16-bookworm stays on PostgreSQL 16, 7-bookworm on
# Redis 7, ...); the tag-based ones only accept releases of the same major (etcd: same minor).
# A PostgreSQL MAJOR upgrade is never automatic (scripts/pg-major-upgrade.sh).
#
# Pins: `repo:tag@sha256:digest`, defaults in docker-compose.yml, overridden by the block below
# in the env file (written atomically, mode kept). A key set by the operator OUTSIDE the block is
# a manual pin: that component is reported but never updated automatically.

PIN_BEGIN='# >>> image pins managed by scripts/auto-update.sh (do not edit inside) >>>'
PIN_END='# <<< image pins managed by scripts/auto-update.sh <<<'

PLATFORM_COMPONENTS=(etcd haproxy redis postgres proxy cloudflared)
declare -A COMP_SERVICES=(
  [etcd]='etcd'
  [haproxy]='haproxy-1 haproxy-2'
  [redis]='redis-1 redis-2 sentinel-1 sentinel-2 sentinel-3'
  [postgres]='pg-1 pg-2'
  [proxy]='proxy proxy-2'
  [cloudflared]='cloudflared-1 cloudflared-2'
)
declare -A COMP_VAR=(
  [etcd]=ETCD_IMAGE [haproxy]=HAPROXY_IMAGE [redis]=REDIS_IMAGE
  [postgres]=PG_BASE_IMAGE [proxy]=CADDY_IMAGE [cloudflared]=CLOUDFLARED_IMAGE
)
declare -A COMP_TRACK=(
  [etcd]=patch [haproxy]=float [redis]=float [postgres]=float [proxy]=float [cloudflared]=newest
)
declare -A COMP_VERSION_ENV=(
  [haproxy]=HAPROXY_VERSION [redis]=REDIS_VERSION [postgres]=PG_VERSION [proxy]=CADDY_VERSION
)
# Image services of the app tier (APP_IMAGE, or their own image for deployer/console/mcp).
APP_COMPONENTS=(app-host worker deployer console mcp)
declare -A APP_SERVICES=([app-host]='app-host-blue app-host-green' [worker]='worker' [deployer]='deployer' [console]='console' [mcp]='mcp')
ALL_COMPONENTS=("${APP_COMPONENTS[@]}" "${PLATFORM_COMPONENTS[@]}")

# ---------------------------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------------------------
json_str() {
  local s
  s=$(printf '%s' "$1" | tr -d '\000-\010\013\014\016-\037')
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/}
  s=${s//$'\t'/\\t}
  printf '"%s"' "$s"
}
json_bool() { if [[ $1 == 1 || $1 == true ]]; then printf true; else printf false; fi; }

ref_repo() { image_repo "$1"; }
ref_tag() {
  local r=${1%%@*} last
  last=${r##*/}
  if [[ $last == *:* ]]; then printf '%s' "${last##*:}"; else printf latest; fi
}
ref_digest() { [[ $1 == *@sha256:* ]] && printf '%s' "sha256:${1##*@sha256:}"; }

# Docker Hub official images are also served by mirror.gcr.io (used when Docker Hub rate-limits).
mirror_ref() {
  local ref=$1 repo
  [[ ${UPDATE_REGISTRY_MIRROR-mirror.gcr.io} ]] || return 1
  repo=$(ref_repo "$ref")
  case $repo in
    */*/*) return 1 ;; # explicit registry (quay.io/..., ghcr.io/...): no mirror
    */*) printf '%s/%s' "${UPDATE_REGISTRY_MIRROR-mirror.gcr.io}" "${ref}" ;;
    *) printf '%s/library/%s' "${UPDATE_REGISTRY_MIRROR-mirror.gcr.io}" "${ref}" ;;
  esac
}

# remote_digest REF -> sha256:... of the tag in the registry (no pull)
remote_digest() {
  local ref=${1%%@*} out m attempt
  m=$(mirror_ref "$ref") || m=
  # Registries rate-limit (Docker Hub answers 429): retry with backoff, alternating with the mirror.
  for attempt in 1 2 3; do
    out=$(timeout 60 docker buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}' 2>/dev/null) &&
      [[ $out == sha256:* ]] && {
      printf '%s' "$out"
      return 0
    }
    if [[ -n $m ]]; then
      out=$(timeout 60 docker buildx imagetools inspect "$m" --format '{{.Manifest.Digest}}' 2>/dev/null) &&
        [[ $out == sha256:* ]] && {
        printf '%s' "$out"
        return 0
      }
    fi
    ((attempt < 3)) && sleep $((attempt * 5))
  done
  return 1
}

# remote_env_value REF@digest VAR -> value of an ENV of the image config (version display)
remote_env_value() {
  local ref=$1 var=$2 out m
  out=$(timeout 60 docker buildx imagetools inspect "$ref" --format '{{json .Image}}' 2>/dev/null) ||
    { m=$(mirror_ref "$ref") && out=$(timeout 60 docker buildx imagetools inspect "$m" --format '{{json .Image}}' 2>/dev/null); } || return 1
  grep -o "\"$var=[^\"]*\"" <<<"$out" | head -n 1 | sed "s/^\"$var=//; s/\"$//"
}

# registry_tags REPO -> one tag per line (Docker Hub, quay.io, ghcr.io; anonymous token auth)
registry_tags() {
  local repo=$1 host path token url hdr
  case $repo in
    */*/*) host=${repo%%/*} path=${repo#*/} ;;
    */*) host=registry-1.docker.io path=$repo ;;
    *) host=registry-1.docker.io path=library/$repo ;;
  esac
  hdr=$(curl -fsS -m 20 -o /dev/null -D - "https://$host/v2/" 2>/dev/null || curl -sS -m 20 -o /dev/null -D - "https://$host/v2/" 2>/dev/null)
  if [[ $hdr =~ [Ww]ww-[Aa]uthenticate:\ Bearer\ realm=\"([^\"]+)\"(,service=\"([^\"]+)\")? ]]; then
    local realm=${BASH_REMATCH[1]} service=${BASH_REMATCH[3]} auth
    # Parsed without a pipeline: `grep | head -n 1` under the updater's pipefail + errexit died of
    # SIGPIPE on Docker Hub's answer (a ~5 KB `token` plus the same `access_token`), so every
    # tag-tracked Docker Hub component (cloudflared) always read as "registry unreachable".
    auth=$(curl -fsS -m 20 -G "$realm" --data-urlencode "service=$service" --data-urlencode "scope=repository:$path:pull" 2>/dev/null) || auth=
    [[ $auth =~ \"(token|access_token)\":\"([^\"]+)\" ]] && token=${BASH_REMATCH[2]}
  fi
  # Registries page the list (quay.io: 100 tags per page) and announce the next page in a
  # `Link: <...>; rel="next"` header; follow it (bounded).
  url="/v2/$path/tags/list?n=1000"
  local attempt body page=0 hdrs
  hdrs=$(mktemp) || return 0
  while [[ -n $url ]] && ((page < 50)); do
    page=$((page + 1))
    body=
    for attempt in 1 2 3; do
      body=$(curl -fsS -m 60 -D "$hdrs" ${token:+-H "Authorization: Bearer $token"} "https://$host$url" 2>/dev/null) && break
      body=
      ((attempt < 3)) && sleep $((attempt * 5))
    done
    [[ -n $body ]] || break
    grep -o '"tags":\[[^]]*\]' <<<"$body" | sed 's/^"tags":\[//; s/\]$//' | tr ',' '\n' | tr -d '"'
    url=$(tr -d '\r' <"$hdrs" | sed -n 's/^[Ll]ink: *<\([^>]*\)>; *rel="next".*/\1/p' | tail -n 1)
    [[ $url == /* ]] || url=
  done
  rm -f "$hdrs"
}

# newest_tag CURRENT_TAG SCOPE TAGS... -> highest tag of the same major (patch: same minor)
newest_tag() {
  local cur=$1 scope=$2 v prefix major minor best
  shift 2
  v=${cur#v}
  prefix=${cur%%[0-9]*}
  major=${v%%.*}
  minor=$(cut -d. -f2 <<<"$v")
  best=$(printf '%s\n' "$@" | grep -E "^${prefix}[0-9]+\.[0-9]+\.[0-9]+$" | while read -r t; do
    local tv=${t#"$prefix"}
    case $scope in
      patch) [[ ${tv%%.*} == "$major" && $(cut -d. -f2 <<<"$tv") == "$minor" ]] && echo "$t" ;;
      minor) [[ ${tv%%.*} == "$major" ]] && echo "$t" ;;
      *) echo "$t" ;;
    esac
  done | sort -V | tail -n 1)
  printf '%s' "${best:-$cur}"
}

# ---------------------------------------------------------------------------------------------
# Effective configuration and pins
# ---------------------------------------------------------------------------------------------
CONFIG_JSON=
config_json() {
  [[ -n $CONFIG_JSON ]] || CONFIG_JSON=$(dc config --format json 2>/dev/null)
  printf '%s' "$CONFIG_JSON"
}
config_reset() { CONFIG_JSON=; }
service_exists() {
  local all
  all=$(dc config --services 2>/dev/null)
  grep -qx -- "$1" <<<"$all"
}

# svc_config SERVICE KEY: a value from the service's own block of `docker compose config`
# (the output also lists its dependencies, so the block is located first).
svc_config() {
  local svc=$1 key=$2
  dc config "$svc" 2>/dev/null | awk -v s="  $svc:" -v k="$key" '
    $0 == s { f = 1; next }
    f && /^  [^ ]/ { exit }
    f { line = $0; sub(/^ +/, "", line); if (index(line, k ": ") == 1) { print substr(line, length(k) + 3); exit } }' | tr -d "'\""
}

# Effective (interpolated) pin of a component, from `docker compose config`.
current_pin() {
  local comp=$1 svc
  svc=${COMP_SERVICES[$comp]%% *}
  case $comp in
    postgres) svc_config "$svc" PG_BASE_IMAGE ;; # built locally on this base
    etcd) svc_config "$svc" ETCD_IMAGE ;;        # built locally from these binaries
    *) svc_config "$svc" image ;;
  esac
}

env_file_path() { printf '%s' "${APPHOST_ENV_FILE:-$REPO_DIR/.env}"; }

# Is VAR set by the operator outside the managed block?
pinned_manually() {
  local var=$1 file inblock=0 line
  file=$(env_file_path)
  [[ -r $file ]] || return 1
  while IFS= read -r line; do
    [[ $line == "$PIN_BEGIN" ]] && inblock=1 && continue
    [[ $line == "$PIN_END" ]] && inblock=0 && continue
    ((inblock)) && continue
    [[ $line =~ ^[[:space:]]*(export[[:space:]]+)?$var= ]] && return 0
  done <"$file"
  return 1
}

# write_pin VAR VALUE: set VAR inside the managed block (created at the end of the file).
write_pin() {
  [[ $2 =~ ^[a-z0-9./:_-]+@sha256:[0-9a-f]{64}$ ]] || {
    err "refusing to write an invalid pin for $1"
    return 1
  }
  write_managed "$1" "$2"
}

# write_managed VAR VALUE: set VAR inside the managed block of the env file (atomic, keeps the
# file mode). Callers validate VALUE.
write_managed() {
  local var=$1 val=$2 file tmp line inblock=0 done=0
  file=$(env_file_path)
  [[ $var =~ ^[A-Z][A-Z0-9_]*$ && $val != *$'\n'* ]] || return 1
  tmp=$(mktemp "$file.XXXXXX")
  chmod --reference="$file" "$tmp" 2>/dev/null || chmod 600 "$tmp"
  {
    if [[ -r $file ]]; then
      while IFS= read -r line || [[ -n $line ]]; do
        if [[ $line == "$PIN_BEGIN" ]]; then
          inblock=1
        elif [[ $line == "$PIN_END" ]]; then
          ((done)) || printf '%s=%s\n' "$var" "$val"
          done=1 inblock=0
        elif ((inblock)) && [[ $line == "$var="* ]]; then
          printf '%s=%s\n' "$var" "$val"
          done=1
          continue
        fi
        printf '%s\n' "$line"
      done <"$file"
    fi
    if ((!done)); then
      printf '%s\n%s=%s\n%s\n' "$PIN_BEGIN" "$var" "$val" "$PIN_END"
    fi
  } >"$tmp"
  mv -f "$tmp" "$file"
  config_reset
}

# ---------------------------------------------------------------------------------------------
# Version checks
# ---------------------------------------------------------------------------------------------
declare -A CHK_CUR_REF CHK_CUR_DIGEST CHK_CUR_VER CHK_NEW_REF CHK_NEW_DIGEST CHK_NEW_VER CHK_AVAIL CHK_NOTE

# running_version SERVICE COMPONENT -> version of the image the container runs
running_version() {
  local cid=$1 comp=$2 var envs
  var=${COMP_VERSION_ENV[$comp]:-}
  if [[ -n $var ]]; then
    envs=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$cid" 2>/dev/null)
    grep -m1 "^$var=" <<<"$envs" | cut -d= -f2-
    return 0
  fi
  docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$cid" 2>/dev/null | grep -v '^<no value>$' || true
}

# check_component COMP: fills CHK_* (never changes anything)
check_component() {
  local comp=$1 pin repo tag digest cid new_tag new_digest var
  pin=$(current_pin "$comp")
  CHK_CUR_REF[$comp]=$pin
  CHK_AVAIL[$comp]=0
  CHK_NOTE[$comp]=
  repo=$(ref_repo "$pin")
  tag=$(ref_tag "$pin")
  digest=$(ref_digest "$pin")
  CHK_CUR_DIGEST[$comp]=$digest
  cid=$(container_of "${COMP_SERVICES[$comp]%% *}")
  CHK_CUR_VER[$comp]=$([[ -n $cid ]] && running_version "$cid" "$comp")
  [[ -n ${CHK_CUR_VER[$comp]} ]] || CHK_CUR_VER[$comp]=$tag
  if [[ -z $digest ]]; then
    CHK_NOTE[$comp]="pin has no digest"
  fi
  case ${COMP_TRACK[$comp]} in
    float)
      new_tag=$tag
      # Redis moved from the musl (-alpine) to the glibc (-bookworm) image of the same tag (see
      # docker-compose.yml: Sentinel never failed over a master whose container stayed down):
      # an existing -alpine pin is rolled onto the -bookworm image like any other update.
      if [[ $comp == redis && $tag == *-alpine ]]; then new_tag=${tag%-alpine}-bookworm; fi
      new_digest=$(remote_digest "$repo:$new_tag") || {
        CHK_NOTE[$comp]="registry unreachable"
        return 1
      }
      ;;
    patch | minor | newest)
      local tags
      mapfile -t tags < <(registry_tags "$repo")
      if ((${#tags[@]} == 0)); then
        CHK_NOTE[$comp]="registry unreachable"
        return 1
      fi
      new_tag=$(newest_tag "$tag" "${COMP_TRACK[$comp]}" "${tags[@]}")
      if [[ $new_tag == "$tag" && -n $digest ]]; then
        new_digest=$digest
      else
        new_digest=$(remote_digest "$repo:$new_tag") || {
          CHK_NOTE[$comp]="registry unreachable"
          return 1
        }
      fi
      ;;
  esac
  # Belt and braces: never cross the PostgreSQL major automatically.
  if [[ $comp == postgres && ${new_tag%%[!0-9]*} != "${tag%%[!0-9]*}" ]]; then
    CHK_NOTE[$comp]="major change refused"
    return 1
  fi
  CHK_NEW_REF[$comp]="$repo:$new_tag@$new_digest"
  CHK_NEW_DIGEST[$comp]=$new_digest
  if [[ $new_digest != "$digest" ]]; then
    CHK_AVAIL[$comp]=1
    var=${COMP_VERSION_ENV[$comp]:-}
    CHK_NEW_VER[$comp]=$([[ -n $var ]] && remote_env_value "$repo:$new_tag@$new_digest" "$var")
    [[ -n ${CHK_NEW_VER[$comp]} ]] || CHK_NEW_VER[$comp]=$new_tag
  else
    CHK_NEW_VER[$comp]=${CHK_CUR_VER[$comp]}
  fi
  if pinned_manually "${COMP_VAR[$comp]}"; then CHK_NOTE[$comp]="pinned manually in the env file"; fi
  return 0
}

# check_app COMP: app-tier service images (APP_IMAGE unless the service has its own image)
check_app() {
  local comp=$1 svc ref cid cur new
  svc=${APP_SERVICES[$comp]%% *}
  CHK_AVAIL[$comp]=0
  CHK_NOTE[$comp]=
  if ! service_exists "$svc"; then
    CHK_NOTE[$comp]="not deployed"
    return 2
  fi
  ref=$(svc_config "$svc" image)
  CHK_CUR_REF[$comp]=$ref
  cid=$(container_of "$svc")
  cur=$([[ -n $cid ]] && image_of_container "$cid")
  CHK_CUR_DIGEST[$comp]=$cur
  CHK_CUR_VER[$comp]=$([[ -n $cid ]] && docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$cid" 2>/dev/null | grep -v '^<no value>$')
  if [[ ${UPDATE_SKIP_PULL:-0} == 1 || ${UPDATE_SOURCE:-registry} == git ]]; then
    new=$(image_id "$ref")
  else
    new=$(remote_digest "$ref") || {
      CHK_NOTE[$comp]="registry unreachable"
      return 1
    }
  fi
  CHK_NEW_REF[$comp]=$ref
  CHK_NEW_DIGEST[$comp]=$new
  CHK_NEW_VER[$comp]=$(ref_tag "$ref")
  [[ -n $new && $new != "$cur" ]] && CHK_AVAIL[$comp]=1
  return 0
}

component_health() {
  local comp=$1 svc cid h worst=healthy n=0 services
  if [[ -n ${APP_SERVICES[$comp]:-} ]]; then services=${APP_SERVICES[$comp]}; else services=${COMP_SERVICES[$comp]}; fi
  for svc in $services; do
    cid=$(container_of "$svc")
    [[ -n $cid ]] || continue
    n=$((n + 1))
    h=$(docker inspect -f '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null)
    case $h in running/healthy | running/none) ;; running/starting) [[ $worst == healthy ]] && worst=starting ;; *) worst=unhealthy ;; esac
  done
  ((n > 0)) || worst=absent
  printf '%s' "$worst"
}

# ---------------------------------------------------------------------------------------------
# Database bridge (platform_status / platform_jobs) through the current primary, as the local
# superuser over the unix socket (peer auth). SQL goes on stdin: nothing in argv, nothing logged.
# ---------------------------------------------------------------------------------------------
PG_LEADER=
pg_leader() {
  local n l
  for n in pg-1 pg-2; do
    [[ -n $(container_of "$n") ]] || continue
    l=$(timeout 10 docker compose exec -T "$n" pgha leader </dev/null 2>/dev/null) && [[ $l == pg-[12] ]] && {
      PG_LEADER=$l
      return 0
    }
  done
  return 1
}

# psql_leader [psql args] < SQL
# The SQL is buffered so it can be replayed once on a fresh leader (cached leader demoted by a
# switchover, container recreated).
psql_leader() {
  local sql attempt
  sql=$(cat)
  for attempt in 1 2; do
    [[ -n ${PG_LEADER:-} ]] || pg_leader </dev/null || return 1
    printf '%s\n' "$sql" | timeout "${PSQL_TIMEOUT:-20}" docker compose exec -T -u postgres "$PG_LEADER" \
      psql -X -q -At -v ON_ERROR_STOP=1 -h /var/run/postgresql -d apphost "$@" 2>/dev/null && return 0
    PG_LEADER=
  done
  # The statement failed (not the leader lookup): keep a leader for the caller's next command.
  pg_leader </dev/null || true
  return 1
}

dq_tag() { printf 'q%s' "$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"; }

# status_put COMPONENT JSON_OBJECT: merge into platform_status (keys written by others survive)
# While a restore / major upgrade rebuilds the database (flag file db-maintenance in the state
# directory), nothing else may write to it: status updates are skipped.
db_maintenance() { [[ -n ${STATE_DIR:-} && -e $STATE_DIR/db-maintenance ]]; }

status_put() {
  local comp=$1 json=$2 t
  db_maintenance && [[ ${DB_MAINTENANCE_OWNER:-0} != 1 ]] && return 0
  t=$(dq_tag)
  [[ $json != *"\$$t\$"* ]] || return 1
  psql_leader >/dev/null <<SQL
SET log_statement = 'none';
INSERT INTO platform_status (component, state, updated_at)
VALUES (\$$t\$${comp}\$$t\$, \$$t\$${json}\$$t\$::jsonb, now())
ON CONFLICT (component) DO UPDATE
  SET state = platform_status.state || excluded.state, updated_at = now();
SQL
}

publish_component() {
  local comp=$1 checked=${2:-1} json avail note
  json="{\"current_version\":$(json_str "${CHK_CUR_VER[$comp]:-}"),\"current_digest\":$(json_str "${CHK_CUR_DIGEST[$comp]:-}"),\"current_ref\":$(json_str "${CHK_CUR_REF[$comp]:-}")"
  if ((checked)); then
    avail=${CHK_AVAIL[$comp]:-0} note=${CHK_NOTE[$comp]:-}
    # An image that already failed (rollout rolled back, signature refused) is skipped by every
    # run until a newer one is published: do not show it to the operator as an update to apply.
    if [[ $avail == 1 ]] && { platform_is_bad "${CHK_NEW_REF[$comp]:-}" || platform_is_bad "${CHK_NEW_DIGEST[$comp]:-}"; }; then
      avail=0 note="newest image $(short "${CHK_NEW_DIGEST[$comp]:-}") failed before (rolled back or refused): skipped until a newer one is published"
    fi
    json+=",\"available_version\":$(json_str "${CHK_NEW_VER[$comp]:-}"),\"available_digest\":$(json_str "${CHK_NEW_DIGEST[$comp]:-}"),\"update_available\":$(json_bool "$avail"),\"last_checked_at\":$(json_str "$(ts)"),\"check_note\":$(json_str "$note")"
  else
    # check failed: keep the last known "available" info, record why and when
    json+=",\"check_note\":$(json_str "check failed: ${CHK_NOTE[$comp]:-unknown}"),\"last_check_failed_at\":$(json_str "$(ts)")"
  fi
  json+=",\"health\":$(json_str "$(component_health "$comp")")}"
  status_put "$comp" "$json" || true
}

# ---------------------------------------------------------------------------------------------
# Updater progress (platform_status component `updater`), refreshed every few seconds by a
# background heartbeat while a run is in progress.
# ---------------------------------------------------------------------------------------------
UPD_STATE=idle UPD_STEP='' UPD_JOB=null UPD_STARTED='' UPD_FINISHED='' UPD_LAST_RESULT=null
HEARTBEAT_PID=

updater_json() {
  local tail_json='[]' line first=1
  if [[ -r ${LOG_FILE:-} ]]; then
    tail_json='['
    while IFS= read -r line; do
      ((first)) || tail_json+=','
      tail_json+=$(json_str "$line")
      first=0
    done < <(tail -n "${UPDATE_LOG_TAIL_LINES:-100}" "$LOG_FILE")
    tail_json+=']'
  fi
  printf '{"state":%s,"job_id":%s,"step":%s,"started_at":%s,"finished_at":%s,"last_result":%s,"log_tail":%s}' \
    "$(json_str "$UPD_STATE")" "$UPD_JOB" "$(json_str "$UPD_STEP")" "$(json_str "$UPD_STARTED")" \
    "$(json_str "$UPD_FINISHED")" "$UPD_LAST_RESULT" "$tail_json"
}

# The heartbeat reads the state from a file (it runs in a subshell).
updater_save() { printf '%s\n%s\n%s\n%s\n%s\n' "$UPD_STATE" "$UPD_STEP" "$UPD_JOB" "$UPD_STARTED" "$UPD_FINISHED" >"$STATE_DIR/updater.state"; }
updater_publish() {
  updater_save
  [[ ${UPDATE_PUBLISH_STATUS:-1} == 1 ]] || return 0
  PSQL_TIMEOUT=8 status_put updater "$(updater_json)" || true
}
set_step() {
  UPD_STEP=$1
  log "step: $1"
  updater_save
}
set_state() {
  UPD_STATE=$1
  updater_publish
}

heartbeat_start() {
  [[ ${UPDATE_PUBLISH_STATUS:-1} == 1 ]] || return 0
  (
    trap 'exit 0' TERM
    while sleep "${UPDATE_HEARTBEAT_SECONDS:-4}"; do
      {
        IFS= read -r UPD_STATE
        IFS= read -r UPD_STEP
        IFS= read -r UPD_JOB
        IFS= read -r UPD_STARTED
        IFS= read -r UPD_FINISHED
      } <"$STATE_DIR/updater.state" 2>/dev/null || continue
      PSQL_TIMEOUT=6 status_put updater "$(updater_json)" >/dev/null 2>&1 || true
    done
  ) &
  HEARTBEAT_PID=$!
}
heartbeat_stop() {
  [[ -n $HEARTBEAT_PID ]] || return 0
  kill "$HEARTBEAT_PID" 2>/dev/null || true
  wait "$HEARTBEAT_PID" 2>/dev/null || true
  HEARTBEAT_PID=
}

# ---------------------------------------------------------------------------------------------
# Results of a run (one line per component: name<TAB>status<TAB>detail)
#   status: updated | up-to-date | update-available | failed-rolled-back | failed |
#           skipped-bad | skipped-manual-pin | not-deployed | check-failed
# ---------------------------------------------------------------------------------------------
result_add() { printf '%s\t%s\t%s\n' "$1" "$2" "${3:-}" >>"$RESULTS_FILE"; }
results_json() {
  local comp status detail first=1 out='{'
  [[ -r $RESULTS_FILE ]] || {
    printf '{}'
    return
  }
  while IFS=$'\t' read -r comp status detail; do
    ((first)) || out+=','
    out+="$(json_str "$comp"):{\"status\":$(json_str "$status"),\"detail\":$(json_str "$detail")}"
    first=0
  done <"$RESULTS_FILE"
  printf '%s}' "$out"
}
results_failed() { [[ -r $RESULTS_FILE ]] && cut -f2 "$RESULTS_FILE" | grep -q '^failed'; }

# ---------------------------------------------------------------------------------------------
# Image fetch
# ---------------------------------------------------------------------------------------------
# fetch_image REF (repo:tag@digest): pull, falling back to the mirror for Docker Hub images; the
# local image ends up resolvable under REF (what compose starts).
fetch_image() {
  local ref=$1 m digest
  [[ -n $(image_id "$ref") ]] && return 0
  timeout 600 docker pull --quiet "$ref" >/dev/null 2>&1 && return 0
  m=$(mirror_ref "${ref%%@*}") || return 1
  digest=$(ref_digest "$ref")
  timeout 600 docker pull --quiet "${m%:*}@$digest" >/dev/null 2>&1 || return 1
  docker tag "${m%:*}@$digest" "${ref%%@*}" || return 1
  [[ -n $(image_id "$ref") ]]
}

# Services of the deployer / console / mcp components that do not use APP_IMAGE (own image, e.g.
# docker-guard): pull the tag, recreate when the image or the compose definition changed, wait
# healthy; on failure the previous image is put back under the tag and the service recreated.
# own_image_update CHECK_ONLY COMP:SVC...
own_image_update() {
  local check_only=$1 item comp svc img cid cur new rc=0
  shift
  for item in "$@"; do
    comp=${item%%:*} svc=${item#*:}
    img=$(svc_config "$svc" image)
    cid=$(container_of "$svc")
    if [[ -z $img || -z $cid ]]; then
      result_add "$comp" not-deployed "$svc"
      continue
    fi
    set_step "$comp: $svc ($img)"
    cur=$(image_of_container "$cid")
    if [[ $img != *@sha256:* && $SKIP_PULL != 1 ]]; then
      [[ -n $(image_id "$img") && $(image_id "$img") == "$cur" ]] && docker tag "$cur" "$(image_repo "$img"):rollback" 2>/dev/null
      timeout 600 docker pull --quiet "$img" >/dev/null 2>&1 || {
        result_add "$comp" check-failed "$svc: cannot pull $img"
        continue
      }
    fi
    new=$(image_id "$img")
    if [[ $new == "$cur" && $(running_hash "$cid") == "$(desired_hash "$svc")" && $FORCE != 1 ]]; then
      result_add "$comp" up-to-date "$svc"
      continue
    fi
    if [[ $check_only == 1 || $DRY_RUN == 1 ]]; then
      result_add "$comp" update-available "$svc: $(short "$cur") -> $(short "$new")"
      continue
    fi
    if recreate_wait "$svc"; then
      result_add "$comp" updated "$svc: $(short "$cur") -> $(short "$new")"
    else
      rc=1
      if [[ $new != "$cur" ]] && docker tag "$cur" "$img" 2>/dev/null && recreate_wait "$svc"; then
        result_add "$comp" failed-rolled-back "$svc: $(short "$new") unhealthy, back on $(short "$cur")"
      else
        result_add "$comp" failed "$svc: unhealthy after the update"
      fi
    fi
  done
  return "$rc"
}

# ---------------------------------------------------------------------------------------------
# Rolling procedures. Each returns 0 when every service runs the new image and is healthy.
# ---------------------------------------------------------------------------------------------
# reap_leftovers SERVICE: `docker compose up --force-recreate` creates the new container under a
# temporary name (<12 hex>_<name>), stops and removes the old one, then renames and starts the new
# one. An updater killed in between (systemd stop or timeout, kill -9, reboot) leaves that
# temporary container behind, never started; container_of may then pick it, so the service read
# as "up to date" while it was down, and the next recreate left it in "created" (healthy never).
reap_leftovers() {
  local cid name
  for cid in $(dc ps -a -q "$1" 2>/dev/null); do
    name=$(docker inspect -f '{{.Name}}' "$cid" 2>/dev/null) || continue
    [[ $name =~ ^/[0-9a-f]{12}_ ]] || continue
    warn "$1: removing ${name#/}, left over by an interrupted recreation"
    docker rm -f "$cid" >/dev/null 2>&1 || true
  done
}

recreate_wait() {
  local svc=$1 timeout=${2:-$HEALTH_TIMEOUT}
  log "recreating $svc"
  reap_leftovers "$svc"
  dc up -d --no-deps --force-recreate "$svc" >/dev/null 2>&1 || return 1
  wait_healthy "$svc" "$timeout" || {
    show_logs "$svc"
    return 1
  }
}

# The deployer attaches both proxies and both HAProxy fronts to every deployed app's network
# (appnet-<slug>). A recreated container loses those attachments; the deployer restores them on
# its next tick (<= 15 s), but this does it at once, before the peer is touched, by copying the
# peer's appnet-* networks. Aliases come from the container's own appharbor.attach-aliases label.
pair_peer() {
  case $1 in
    proxy) echo proxy-2 ;;
    proxy-2) echo proxy ;;
    haproxy-1) echo haproxy-2 ;;
    haproxy-2) echo haproxy-1 ;;
  esac
}
reattach_app_networks() {
  local svc=$1 peer cid pcid net aliases a args rc=0
  peer=$(pair_peer "$svc")
  [[ -n $peer ]] || return 0
  cid=$(container_of "$svc")
  pcid=$(container_of "$peer")
  [[ -n $cid && -n $pcid ]] || return 0
  aliases=$(docker inspect -f '{{index .Config.Labels "appharbor.attach-aliases"}}' "$cid" 2>/dev/null)
  args=()
  for a in ${aliases//,/ }; do [[ $a =~ ^[a-z0-9-]+$ ]] && args+=(--alias "$a"); done
  for net in $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$pcid" 2>/dev/null); do
    [[ $net == appnet-* ]] || continue
    docker inspect -f "{{if index .NetworkSettings.Networks \"$net\"}}yes{{end}}" "$cid" 2>/dev/null | grep -q yes && continue
    docker network connect "${args[@]}" "$net" "$cid" >/dev/null 2>&1 || rc=1
  done
  return $rc
}

# Stateless pairs (haproxy, proxy, cloudflared): one at a time, the partner must be healthy
# first; a pause after each lets clients notice the replacement (DNS, health checks).
roll_pair() {
  local comp=$1 svc other settle=${2:-5}
  for svc in ${COMP_SERVICES[$comp]}; do
    for other in ${COMP_SERVICES[$comp]}; do
      [[ $other == "$svc" ]] && continue
      wait_healthy "$other" 60 >/dev/null || {
        err "$other is not healthy: not touching $svc"
        return 1
      }
    done
    set_step "$comp: replacing $svc"
    recreate_wait "$svc" || return 1
    reattach_app_networks "$svc" || warn "$svc: re-attaching the app networks failed (the deployer retries within 15 s)"
    sleep "$settle"
  done
}

roll_etcd() {
  # Single member: Patroni's failsafe_mode keeps the primary serving while etcd is down for the
  # few seconds of the restart (verified: no failed request at 150 req/s).
  set_step "etcd: restarting the single member (Patroni failsafe mode covers the gap)"
  recreate_wait etcd 120 || return 1
  local n
  for n in pg-1 pg-2; do
    [[ -n $(container_of "$n") ]] && dc exec -T "$n" pgha wait-healthy 2 120 </dev/null >/dev/null 2>&1 && return 0
  done
  err "the PostgreSQL cluster is not healthy after the etcd restart"
  return 1
}

redis_cli_node() {
  local node=$1
  shift
  dc exec -T "$node" redis-cli -h 127.0.0.1 "$@" </dev/null 2>/dev/null | tr -d '\r'
}
redis_master() { dc exec -T "${1:-sentinel-1}" redis-cli -p 26379 sentinel get-master-addr-by-name apphost </dev/null 2>/dev/null | head -n 1 | tr -d '\r'; }

# wait until NODE is a replica in sync with MASTER: link up, and NODE has applied everything
# MASTER had when it was read just before. The two are read by separate `docker compose exec`
# calls, a few hundred ms apart: under live writes (and Sentinel's hello messages every 2 s) the
# master's offset has moved on by then, so an equality test never passed on a busy master.
redis_wait_sync() {
  local node=$1 master=$2 timeout=${3:-120} start mo ro link info
  start=$(date +%s)
  while (($(date +%s) - start < timeout)); do
    mo=$(redis_cli_node "$master" info replication | awk -F: '/^master_repl_offset:/ { print $2 }')
    info=$(redis_cli_node "$node" info replication)
    link=$(awk -F: '/^master_link_status:/ { print $2 }' <<<"$info")
    ro=$(awk -F: '/^slave_repl_offset:/ { print $2 }' <<<"$info")
    if [[ $link == up && $mo =~ ^[0-9]+$ && $ro =~ ^[0-9]+$ ]] && ((ro >= mo)); then return 0; fi
    sleep 1
  done
  err "$node did not catch up with $master within ${timeout}s"
  return 1
}

redis_wait_master() {
  local want=$1 timeout=${2:-60} start
  start=$(date +%s)
  while (($(date +%s) - start < timeout)); do
    [[ $(redis_master) == "$want" ]] && [[ $(redis_cli_node "$want" info replication | awk -F: '/^role:/ { print $2 }') == master ]] && return 0
    sleep 1
  done
  return 1
}

roll_redis() {
  local master replica s
  master=$(redis_master)
  [[ $master == redis-[12] ]] || {
    err "cannot determine the Redis master from the Sentinels"
    return 1
  }
  if [[ $master == redis-1 ]]; then replica=redis-2; else replica=redis-1; fi
  set_step "redis: replacing replica $replica"
  recreate_wait "$replica" || return 1
  redis_wait_sync "$replica" "$master" 180 || return 1

  set_step "redis: planned failover $master -> $replica"
  # Pause writes on the master so the replica has every acknowledged write before it is promoted;
  # clients just wait (the pause ends when the old master is reconfigured as a replica, their
  # retried commands then reach the new master through HAProxy).
  redis_cli_node "$master" client pause 10000 write >/dev/null
  redis_wait_sync "$replica" "$master" 10 || {
    redis_cli_node "$master" client unpause >/dev/null
    return 1
  }
  dc exec -T sentinel-1 redis-cli -p 26379 sentinel failover apphost </dev/null >/dev/null 2>&1 || {
    redis_cli_node "$master" client unpause >/dev/null
    return 1
  }
  if ! redis_wait_master "$replica" 30; then
    redis_cli_node "$master" client unpause >/dev/null
    err "Sentinel did not promote $replica"
    return 1
  fi
  redis_cli_node "$master" client unpause >/dev/null || true
  sleep 3 # HAProxy: 2 failed checks at 500 ms mark the old master down

  set_step "redis: replacing old master $master (now a replica)"
  recreate_wait "$master" || return 1
  redis_wait_sync "$master" "$replica" 180 || return 1

  for s in sentinel-1 sentinel-2 sentinel-3; do
    set_step "redis: replacing $s"
    recreate_wait "$s" 60 || return 1
    local ok=0
    for _ in $(seq 1 30); do
      if [[ $(redis_master "$s") == "$replica" ]] &&
        dc exec -T "$s" redis-cli -p 26379 sentinel master apphost </dev/null 2>/dev/null | tr -d '\r' | grep -A1 -x num-other-sentinels | tail -n 1 | grep -qx 2; then
        ok=1
        break
      fi
      sleep 1
    done
    ((ok)) || {
      err "$s does not see the master and its 2 peers"
      return 1
    }
  done
}

pgha_on() {
  local node=$1
  shift
  dc exec -T "$node" pgha "$@" </dev/null
}

roll_postgres() {
  local leader replica
  PG_LEADER=
  pg_leader </dev/null || {
    err "no PostgreSQL leader"
    return 1
  }
  leader=$PG_LEADER
  if [[ $leader == pg-1 ]]; then replica=pg-2; else replica=pg-1; fi
  pgha_on "$leader" wait-healthy 2 60 >/dev/null || {
    err "the cluster is not healthy (2 members streaming): not starting"
    return 1
  }
  # While a member restarts the primary must not wait for it: synchronous mode is switched
  # off around each restart and back on once the member streams again (no commit ever blocks,
  # and the switchover below only happens with a synchronous standby that has every commit).
  set_step "postgres: replacing replica $replica"
  pgha_on "$leader" set-sync off 30 >/dev/null || return 1
  recreate_wait "$replica" 600 || return 1
  pgha_on "$leader" wait-streaming "$replica" 600 >/dev/null || return 1
  pgha_on "$leader" set-sync on 30 >/dev/null || return 1
  pgha_on "$leader" wait-sync "$replica" 120 >/dev/null || return 1

  set_step "postgres: switchover $leader -> $replica"
  pgha_on "$replica" switchover "$leader" "$replica" 120 >/dev/null || return 1
  PG_LEADER=$replica

  set_step "postgres: replacing old primary $leader (now a replica)"
  pgha_on "$replica" set-sync off 30 >/dev/null || return 1
  recreate_wait "$leader" 600 || return 1
  pgha_on "$replica" wait-streaming "$leader" 600 >/dev/null || return 1
  pgha_on "$replica" set-sync on 30 >/dev/null || return 1
  pgha_on "$replica" wait-sync "$leader" 120 >/dev/null || return 1
}

# local_build_tag REF PREFIX: print a local-only tag of REF (repo:tag@sha256:...), which must be
# present locally. BuildKit resolves a `name@digest` FROM against the registry even when the
# image is already local (and Docker Hub rate-limits): builds use such a tag instead, same bytes.
# Docker resolves `name@digest` locally only for an image pulled with that digest, so a found
# image IS the pinned one, on the classic image store (where the image ID is the config digest,
# never the manifest digest) as on the containerd store.
local_build_tag() {
  local ref=$1 prefix=$2 digest tag
  digest=$(ref_digest "$ref")
  [[ -n $digest && -n $(image_id "$ref") ]] || return 1
  tag="$prefix:${digest#sha256:}"
  tag=${tag:0:${#prefix}+25}
  docker tag "$ref" "$tag" >/dev/null || return 1
  printf '%s' "$tag"
}

# The etcd image is built locally: the official binaries (ETCD_IMAGE) on the PostgreSQL base
# image, under the etcd-guard supervisor (docker/etcd/).
build_etcd() {
  local etcd_ref=$1 base img local_etcd local_base rc=0
  img=$(svc_config etcd image)
  base=$(svc_config etcd PG_BASE_IMAGE)
  set_step "etcd: building $img from $etcd_ref"
  fetch_image "$base" || {
    err "etcd: cannot pull the base image $base"
    return 1
  }
  local_etcd=$(local_build_tag "$etcd_ref" apphost-etcd-bin) || {
    err "etcd: $etcd_ref is not present locally with the pinned digest"
    return 1
  }
  local_base=$(local_build_tag "$base" apphost-etcd-base) || {
    err "etcd: base image $base is not present locally with the pinned digest"
    docker rmi "$local_etcd" >/dev/null 2>&1
    return 1
  }
  DOCKER_BUILDKIT=1 timeout 900 docker build -q --build-arg "ETCD_IMAGE=$local_etcd" --build-arg "PG_BASE_IMAGE=$local_base" \
    --label "org.opencontainers.image.base.name=$etcd_ref" -t "$img" "$REPO_DIR/docker/etcd" >/dev/null || rc=1
  docker rmi "$local_etcd" "$local_base" >/dev/null 2>&1 || true
  return $rc
}

# The PostgreSQL image is built locally on top of the pinned official image.
build_patroni() {
  local base=$1 img local_base rc=0
  img=${2:-$(svc_config pg-1 image)}
  set_step "postgres: building $img on $base"
  local_base=$(local_build_tag "$base" apphost-patroni-base) || {
    err "postgres: base image $base is not present locally with the pinned digest"
    return 1
  }
  local secret=()
  [[ -n ${UPDATE_BUILD_CA_FILE:-} && -r ${UPDATE_BUILD_CA_FILE:-} ]] && secret=(--secret "id=build_ca,src=$UPDATE_BUILD_CA_FILE")
  DOCKER_BUILDKIT=1 timeout 1800 docker build -q "${secret[@]}" --build-arg "PG_BASE_IMAGE=$local_base" \
    --label "org.opencontainers.image.base.name=$base" -t "$img" "$REPO_DIR/docker/patroni" >/dev/null || rc=1
  docker rmi "$local_base" >/dev/null 2>&1 || true
  return $rc
}

# update_component COMP: pin -> fetch -> roll; on failure restore the previous pin and roll back.
update_component() {
  local comp=$1 old_ref new_ref var img old_img_ref=
  old_ref=${CHK_CUR_REF[$comp]}
  new_ref=${CHK_NEW_REF[$comp]}
  var=${COMP_VAR[$comp]}
  set_step "$comp: ${CHK_CUR_VER[$comp]} -> ${CHK_NEW_VER[$comp]}"
  fetch_image "$new_ref" || {
    err "$comp: cannot pull $new_ref"
    result_add "$comp" failed "pull failed"
    return 1
  }
  if [[ $comp == postgres || $comp == etcd ]]; then
    if [[ $comp == postgres ]]; then img=$(svc_config pg-1 image); else img=$(svc_config etcd image); fi
    old_img_ref=$(image_repo "$img"):rollback
    [[ -n $(image_id "$img") ]] && docker tag "$img" "$old_img_ref"
    if [[ $comp == postgres ]]; then build_patroni "$new_ref"; else build_etcd "$new_ref"; fi || {
      err "$comp: image build failed"
      [[ -n $(image_id "$old_img_ref") ]] && docker tag "$old_img_ref" "$img"
      result_add "$comp" failed "build failed"
      return 1
    }
  fi
  write_pin "$var" "$new_ref" || return 1
  local rc=0
  case $comp in
    etcd) roll_etcd || rc=1 ;;
    redis) roll_redis || rc=1 ;;
    postgres) roll_postgres || rc=1 ;;
    haproxy) roll_pair haproxy 5 || rc=1 ;;
    proxy) roll_pair proxy 5 || rc=1 ;;
    cloudflared) roll_pair cloudflared 10 || rc=1 ;;
  esac
  if ((rc == 0)); then
    log "$comp updated to ${CHK_NEW_VER[$comp]} ($new_ref)"
    result_add "$comp" updated "${CHK_CUR_VER[$comp]} -> ${CHK_NEW_VER[$comp]}"
    # The previous image was the rollback target of this run only: drop it, or every platform
    # update leaves 50-650 MB behind for good (`image prune` keeps digest-referenced images).
    # Docker refuses while a container still uses it; it can be pulled again by its digest.
    if [[ $old_ref != "$new_ref" && $old_ref == *@sha256:* ]]; then docker image rm "$old_ref" >/dev/null 2>&1 || true; fi
    return 0
  fi
  set_state rolling_back
  err "$comp: rollout failed, rolling back to $old_ref"
  write_pin "$var" "$old_ref" || true
  [[ -n $old_img_ref && -n $(image_id "$old_img_ref") ]] && docker tag "$old_img_ref" "$img"
  local back=0
  case $comp in
    etcd) roll_etcd || back=1 ;;
    redis) roll_redis || back=1 ;;
    postgres) roll_postgres || back=1 ;;
    *) roll_pair "$comp" 5 || back=1 ;;
  esac
  echo "$new_ref $(ts) component=$comp" >>"$BAD_FILE"
  if ((back == 0)); then
    result_add "$comp" failed-rolled-back "kept ${CHK_CUR_VER[$comp]}; $new_ref marked bad"
  else
    result_add "$comp" failed "rollback incomplete: manual action needed"
  fi
  set_state updating
  return 1
}

platform_is_bad() { [[ -f $BAD_FILE ]] && grep -q "^$1 " "$BAD_FILE"; }

# Idempotent database roles that clusters bootstrapped by an older post-bootstrap.sh lack
# (the group role of per-app roles). Runs as the local superuser through the unix socket.
ensure_db_roles() {
  psql_leader >/dev/null <<'SQL' || warn "could not check the database roles"
SET log_statement = 'none';
SELECT 'CREATE ROLE appharbor_apps NOLOGIN'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'appharbor_apps') \gexec
SELECT 'GRANT appharbor_apps TO platform_admin WITH ADMIN OPTION'
 WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_admin')
   AND NOT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                    WHERE g.rolname = 'appharbor_apps' AND u.rolname = 'platform_admin' AND m.admin_option) \gexec
SELECT format('GRANT pg_use_reserved_connections TO %I', r.rolname)
  FROM pg_roles r
 WHERE r.rolname IN ('apphost', 'platform_admin')
   AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pg_use_reserved_connections')
   AND NOT pg_has_role(r.rolname, 'pg_use_reserved_connections', 'MEMBER') \gexec
SQL
}

# platform_run CHECK_ONLY COMPONENTS... : check (and update) the platform components.
platform_run() {
  local check_only=$1 comp
  shift
  [[ $check_only == 1 || ${DRY_RUN:-0} == 1 ]] || ensure_db_roles
  for comp in "$@"; do
    [[ -n ${COMP_SERVICES[$comp]:-} ]] || continue
    if [[ -z $(container_of "${COMP_SERVICES[$comp]%% *}") ]]; then
      result_add "$comp" not-deployed ""
      continue
    fi
    set_step "$comp: checking for a new image"
    if ! check_component "$comp"; then
      warn "$comp: check failed (${CHK_NOTE[$comp]})"
      result_add "$comp" check-failed "${CHK_NOTE[$comp]}"
      publish_component "$comp" 0
      continue
    fi
    publish_component "$comp"
    if [[ ${CHK_AVAIL[$comp]} != 1 ]]; then
      result_add "$comp" up-to-date "${CHK_CUR_VER[$comp]}"
      continue
    fi
    log "$comp: ${CHK_CUR_VER[$comp]} -> ${CHK_NEW_VER[$comp]} available (${CHK_NEW_REF[$comp]})"
    if [[ $check_only == 1 ]]; then
      result_add "$comp" update-available "${CHK_CUR_VER[$comp]} -> ${CHK_NEW_VER[$comp]}"
      continue
    fi
    if [[ -n ${CHK_NOTE[$comp]} ]]; then
      result_add "$comp" skipped-manual-pin "${CHK_NOTE[$comp]}"
      continue
    fi
    if platform_is_bad "${CHK_NEW_REF[$comp]}" && [[ $FORCE == 0 ]]; then
      result_add "$comp" skipped-bad "${CHK_NEW_REF[$comp]} failed before"
      continue
    fi
    set_state updating
    update_component "$comp" || true
    config_reset
    check_component "$comp" >/dev/null 2>&1 && publish_component "$comp"
  done
  if [[ $check_only != 1 && ${DRY_RUN:-0} != 1 && " $* " == *' haproxy '* ]]; then
    haproxy_cfg_sync || result_add haproxy failed "haproxy.cfg changed but was not applied (see the updater log); the running configuration is kept"
  fi
}

# haproxy.cfg is bind-mounted as a directory (docker/haproxy): a `git pull` changes the file the
# running instances see, but HAProxy keeps the configuration it loaded at start, and a platform
# update recreates HAProxy only when its IMAGE changes. A changed file is applied here: checked
# inside every instance first (`haproxy -c`: a refused file keeps the running configuration), then
# a hitless reload (SIGUSR2 to the master process: the listening sockets pass to the new workers,
# established sessions finish on the old ones), one instance at a time. No state yet (first run
# after an upgrade) counts as changed: one extra reload is harmless.
haproxy_cfg_sync() {
  local cfg=$REPO_DIR/docker/haproxy/haproxy.cfg state=$STATE_DIR/haproxy-cfg.sha256 sha svc svcs=()
  sha=$(file_sha "$cfg")
  [[ $sha != none ]] || return 0
  [[ -f $state && $(cat "$state") == "$sha" ]] && return 0
  for svc in ${COMP_SERVICES[haproxy]}; do [[ -n $(container_of "$svc") ]] && svcs+=("$svc"); done
  ((${#svcs[@]})) || return 0
  for svc in "${svcs[@]}"; do
    if ! dc exec -T "$svc" haproxy -c -q -f /usr/local/etc/haproxy/haproxy.cfg </dev/null >/dev/null 2>&1; then
      err "haproxy.cfg changed but $svc refuses it (haproxy -c): the running configuration is kept"
      return 1
    fi
  done
  for svc in "${svcs[@]}"; do
    set_step "haproxy: reloading $svc (haproxy.cfg changed)"
    dc kill -s USR2 "$svc" >/dev/null 2>&1 || {
      err "haproxy: the reload of $svc failed"
      return 1
    }
    sleep 2
    wait_healthy "$svc" 60 >/dev/null || {
      err "$svc is not healthy after the reload: docker compose logs $svc"
      return 1
    }
  done
  printf '%s\n' "$sha" >"$state"
  log "haproxy.cfg changed: ${svcs[*]} reloaded (hitless)"
}

# ---------------------------------------------------------------------------------------------
# Storage alerts, checked at every timer run (paused or not) and shown on the console's backup
# card (platform_status 'backup': `health` + `error`; `last_error` stays pg-backup's own).
#   * WAL archiving failing (pgBackRest repository full/broken): point-in-time recovery stops,
#     and pg_wal grows until archive-push-queue-max (2 GiB), after which WAL is dropped from the
#     archive (PostgreSQL itself keeps running: bounded by design);
#   * pg_wal itself large (a lagging replica slot, bounded by max_slot_wal_keep_size);
#   * the Docker data filesystem almost full (PostgreSQL / Redis / etcd stop on ENOSPC).
# ---------------------------------------------------------------------------------------------
storage_alerts() {
  local row='' failed='' last_failed='' last_ok='' failing=f wal_mb='' msgs=() json docker_root free_pct='' m
  local q='' q_at='' q_reason='' q_epoch dcs_repair=null
  local n info used='' maxm='' redis_pct='' redis_json=null
  row=$(PSQL_TIMEOUT=15 psql_leader 2>/dev/null <<'SQL'
SET log_statement = 'none';
SELECT failed_count,
       coalesce(to_char(last_failed_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), ''),
       coalesce(to_char(last_archived_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), ''),
       coalesce(last_failed_time > coalesce(last_archived_time, '-infinity'::timestamptz), false),
       (SELECT coalesce(sum(size), 0) / 1048576 FROM pg_ls_waldir())::bigint
  FROM pg_stat_archiver;
SQL
  ) || row=
  if [[ $row =~ ^([0-9]+)\|([0-9TZ:-]*)\|([0-9TZ:-]*)\|([tf])\|([0-9]+)$ ]]; then
    failed=${BASH_REMATCH[1]} last_failed=${BASH_REMATCH[2]} last_ok=${BASH_REMATCH[3]}
    failing=${BASH_REMATCH[4]} wal_mb=${BASH_REMATCH[5]}
    [[ $failing == t ]] && msgs+=("WAL archiving is FAILING (last failure $last_failed, last success ${last_ok:-never}): no point-in-time recovery past that point; check the pgbackrest volume and the disk space")
    ((wal_mb > ${ALERT_PG_WAL_MB:-6144})) && msgs+=("pg_wal holds ${wal_mb} MB on the primary (lagging replica or archiving backlog)")
  fi
  docker_root=$(timeout 10 docker info -f '{{.DockerRootDir}}' 2>/dev/null) || docker_root=
  if [[ -n $docker_root && -d $docker_root ]]; then
    free_pct=$(df -P "$docker_root" 2>/dev/null | awk 'NR == 2 { sub(/%/, "", $5); print 100 - $5 }')
    if [[ $free_pct =~ ^[0-9]+$ ]]; then
      ((free_pct < ${ALERT_DISK_FREE_PCT:-10})) && msgs+=("only ${free_pct}% free on the Docker data filesystem ($docker_root)")
    else
      free_pct=
    fi
  fi
  # etcd-guard (docker/etcd/) sets corrupted etcd data aside and starts an empty member on its
  # own. No action is needed, but a repair in the last 7 days is reported (disk health hint).
  q=$([[ -n $(container_of etcd) ]] && dc exec -T etcd tail -n 1 /var/lib/etcd/guard/quarantine.log </dev/null 2>/dev/null | tr -d '\r')
  if [[ $q =~ ^([0-9]{8})T([0-9]{2})([0-9]{2})([0-9]{2})Z\ (.+)$ ]]; then
    q_at="${BASH_REMATCH[1]:0:4}-${BASH_REMATCH[1]:4:2}-${BASH_REMATCH[1]:6:2}T${BASH_REMATCH[2]}:${BASH_REMATCH[3]}:${BASH_REMATCH[4]}Z"
    q_reason=${BASH_REMATCH[5]:0:300}
    q_epoch=$(date -u -d "$q_at" +%s 2>/dev/null) || q_epoch=0
    if (($(date +%s) - q_epoch < 7 * 86400)); then
      warn "etcd data was corrupted and automatically reset at $q_at ($q_reason); check the disk (dmesg, SMART)"
      dcs_repair="{\"at\":$(json_str "$q_at"),\"reason\":$(json_str "$q_reason")}"
    fi
  fi
  # Redis runs with maxmemory-policy noeviction (rate-limit counters and sessions must never be
  # evicted) and there is no per-app quota: at maxmemory EVERY write fails, for the platform as
  # well as for the apps. Alert early (ALERT_REDIS_MEM_PCT, default 80) on the master.
  for n in redis-1 redis-2; do
    [[ -n $(container_of "$n") ]] || continue
    info=$(redis_cli_node "$n" INFO memory 2>/dev/null; redis_cli_node "$n" INFO replication 2>/dev/null)
    grep -q '^role:master' <<<"$info" || continue
    used=$(sed -n 's/^used_memory:\([0-9]*\).*/\1/p' <<<"$info")
    maxm=$(sed -n 's/^maxmemory:\([0-9]*\).*/\1/p' <<<"$info")
    if [[ $used =~ ^[0-9]+$ && $maxm =~ ^[0-9]+$ ]] && ((maxm > 0)); then
      redis_pct=$((used * 100 / maxm))
      redis_json="{\"node\":$(json_str "$n"),\"used_mb\":$((used / 1048576)),\"max_mb\":$((maxm / 1048576)),\"used_pct\":$redis_pct}"
      ((redis_pct >= ${ALERT_REDIS_MEM_PCT:-80})) &&
        msgs+=("Redis uses ${redis_pct}% of its maxmemory on $n ($((used / 1048576)) of $((maxm / 1048576)) MB): at 100% every write fails (noeviction), platform included; find the app filling it (redis-cli --bigkeys) or raise the memory budget")
    fi
    break
  done
  for m in "${msgs[@]}"; do err "storage alert: $m"; done
  json="{\"storage_checked_at\":$(json_str "$(ts)"),\"wal_archive\":{\"failing\":$(json_bool "$([[ $failing == t ]] && echo 1)"),\"failed_count\":${failed:-null},\"last_failed_at\":$(json_str "$last_failed"),\"last_archived_at\":$(json_str "$last_ok"),\"pg_wal_mb\":${wal_mb:-null}},\"disk_free_pct\":${free_pct:-null},\"dcs_repair\":$dcs_repair,\"redis_memory\":$redis_json"
  if ((${#msgs[@]})); then
    json+=",\"health\":\"failing\",\"error\":$(json_str "$(printf '%s; ' "${msgs[@]}")")}"
  else
    json+=",\"health\":null,\"error\":null}"
  fi
  status_put backup "$json" || true
  return 0
}
