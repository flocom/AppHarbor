#!/usr/bin/env bash
# Run the integration test suite against a throwaway Postgres + Redis
# (docker-compose.test.yml), then tear the stack down — even on failure or Ctrl-C.
#
#   scripts/test-integration.sh [extra vitest args...]
#   KEEP_TEST_STACK=1 scripts/test-integration.sh   # leave the containers running afterwards
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
COMPOSE=(docker compose -f "$ROOT/docker-compose.test.yml")

cleanup() {
  local rc=$?
  if [[ ${KEEP_TEST_STACK:-0} == 1 ]]; then
    echo "KEEP_TEST_STACK=1: leaving the test stack running (stop it with: ${COMPOSE[*]} down -v)" >&2
  else
    "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

"${COMPOSE[@]}" up -d --wait --wait-timeout 120

export TEST_DATABASE_URL=postgres://apphost:apphost@127.0.0.1:55432/apphost_test
export TEST_REDIS_URL=redis://127.0.0.1:56379/0
export NODE_ENV=test

cd "$ROOT"
npm run test:integration -- "$@"
