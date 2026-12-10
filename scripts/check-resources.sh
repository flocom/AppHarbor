#!/usr/bin/env bash
# Show what the Shopify App Host stack is allowed to use and what it actually uses.
#
#   scripts/check-resources.sh
#
# Prints: the shopify-apps.slice limits and live usage, a systemd-cgtop snapshot of the
# slice, per-container usage (docker stats), and the budget.env computed by the `budget`
# container. Needs access to the Docker socket (root or the docker group) for the last parts.
set -uo pipefail

SLICE=shopify-apps.slice
PROJECT=${COMPOSE_PROJECT_NAME:-shopify-app-host}
BUDGET_VOLUME=${PROJECT}_budget
IMAGE=${APP_IMAGE:-ghcr.io/flocom/appharbor:latest}

section() { printf '\n=== %s ===\n' "$*"; }

human_bytes() {
  local b=$1
  if [[ $b =~ ^[0-9]+$ ]]; then
    awk -v b="$b" 'BEGIN { printf "%.0f MB", b / 1048576 }'
  else
    printf '%s' "$b"
  fi
}

section "slice $SLICE"
if ! command -v systemctl >/dev/null; then
  echo "systemctl not available"
elif ! systemctl cat "$SLICE" >/dev/null 2>&1; then
  echo "$SLICE is not installed — run: sudo scripts/install-slice.sh"
else
  systemctl --no-pager status "$SLICE" 2>/dev/null | head -n 12
  echo
  declare -A p
  while IFS='=' read -r k v; do p[$k]=$v; done < <(systemctl show "$SLICE" \
    -p MemoryHigh -p MemoryMax -p MemoryCurrent -p CPUQuotaPerSecUSec -p CPUWeight \
    -p CPUUsageNSec -p TasksCurrent -p ControlGroup)
  printf '  %-16s %s\n' \
    "MemoryCurrent" "$(human_bytes "${p[MemoryCurrent]:-?}")" \
    "MemoryHigh" "$(human_bytes "${p[MemoryHigh]:-?}")" \
    "MemoryMax" "$(human_bytes "${p[MemoryMax]:-?}")" \
    "CPUQuota/sec" "${p[CPUQuotaPerSecUSec]:-?}" \
    "CPUWeight" "${p[CPUWeight]:-?}" \
    "CPUUsage total" "$(awk -v n="${p[CPUUsageNSec]:-0}" 'BEGIN { printf "%.1f s", n / 1e9 }')" \
    "Tasks" "${p[TasksCurrent]:-?}" \
    "ControlGroup" "${p[ControlGroup]:-?}"

  cg=${p[ControlGroup]:-}
  if [[ -n $cg && -r /sys/fs/cgroup$cg/memory.events ]]; then
    echo
    echo "  memory.events (high = throttled, oom_kill = processes killed at MemoryMax):"
    sed 's/^/    /' "/sys/fs/cgroup$cg/memory.events"
  fi

  section "systemd-cgtop (one snapshot)"
  if command -v systemd-cgtop >/dev/null && [[ -n $cg ]]; then
    # --depth=3 shows the slice and each docker-<id>.scope under it.
    systemd-cgtop -b -n 1 --depth=3 -m "$cg" 2>/dev/null || systemd-cgtop -b -n 1 "$cg"
  else
    echo "systemd-cgtop not available"
  fi
fi

if ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
  section "docker"
  echo "Docker not reachable (not installed, not running, or no permission on the socket)."
  exit 0
fi

section "docker"
echo "  cgroup driver : $(docker info --format '{{.CgroupDriver}}')  (must be: systemd)"
echo "  cgroup version: $(docker info --format '{{.CgroupVersion}}')"

section "containers of project '$PROJECT'"
mapfile -t ids < <(docker ps -q --filter "label=com.docker.compose.project=$PROJECT")
if [[ ${#ids[@]} -eq 0 ]]; then
  echo "no running containers"
else
  docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.PIDs}}' "${ids[@]}"
  echo
  for id in "${ids[@]}"; do
    docker inspect --format '  {{.Name}}  cgroup_parent={{.HostConfig.CgroupParent}}  oom_score_adj={{.HostConfig.OomScoreAdj}}  health={{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}' "$id"
  done
fi

section "budget ($BUDGET_VOLUME:/budget.env)"
if ! docker volume inspect "$BUDGET_VOLUME" >/dev/null 2>&1; then
  echo "volume $BUDGET_VOLUME does not exist yet (start the stack once: docker compose up -d)"
elif docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker run --rm --network none --entrypoint cat -v "$BUDGET_VOLUME:/run/budget:ro" "$IMAGE" /run/budget/budget.env ||
    echo "budget.env not found in $BUDGET_VOLUME (did the budget container succeed? docker compose logs budget)"
else
  docker run --rm --network none -v "$BUDGET_VOLUME:/b:ro" busybox:stable cat /b/budget.env
fi
