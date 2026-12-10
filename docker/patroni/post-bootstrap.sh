#!/bin/bash
# Patroni post_bootstrap hook: runs ONCE, on the node that initialises a new cluster, while
# PostgreSQL is up and before replicas are created. Patroni has already created the superuser,
# the replication and the rewind roles.
#
# Creates:
#   * role `apphost` (LOGIN, password APPHOST_DB_PASSWORD) and database `apphost` owned by it
#     (the app-host / worker DATABASE_URL user);
#   * role `platform_admin` (LOGIN CREATEDB CREATEROLE, NOT superuser, password
#     PG_PLATFORM_ADMIN_PASSWORD) used by the deployer to create one database + role per app;
#   * group role `appharbor_apps` (NOLOGIN), platform_admin has ADMIN OPTION on it (app roles);
#   * the pgBackRest stanza (so WAL archiving works from the first segment).
#
# Passwords never appear on a command line: psql reads them from the environment (\getenv) and
# statement logging is disabled for the session.
set -euo pipefail

log() { printf '{"level":"info","component":"post-bootstrap","msg":"%s"}\n' "$*"; }

: "${APPHOST_DB_PASSWORD:?APPHOST_DB_PASSWORD must be set}"
: "${PG_PLATFORM_ADMIN_PASSWORD:?PG_PLATFORM_ADMIN_PASSWORD must be set}"

log "creating roles apphost, platform_admin and database apphost"
psql -v ON_ERROR_STOP=1 -X -q -h /var/run/postgresql -U postgres -d postgres <<'SQL'
SET log_statement = 'none';
SET log_min_duration_statement = -1;
\getenv apphost_pw APPHOST_DB_PASSWORD
\getenv admin_pw PG_PLATFORM_ADMIN_PASSWORD
SELECT format('CREATE ROLE apphost LOGIN PASSWORD %L', :'apphost_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'apphost') \gexec
SELECT format('ALTER ROLE apphost LOGIN PASSWORD %L', :'apphost_pw') \gexec
SELECT format('CREATE ROLE platform_admin LOGIN CREATEDB CREATEROLE NOSUPERUSER NOREPLICATION NOBYPASSRLS PASSWORD %L', :'admin_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_admin') \gexec
SELECT format('ALTER ROLE platform_admin LOGIN CREATEDB CREATEROLE NOSUPERUSER NOREPLICATION NOBYPASSRLS PASSWORD %L', :'admin_pw') \gexec
-- Group of every per-app role (created by the deployer as platform_admin). pg_hba lets its
-- members connect only to the database of the same name (`host sameuser +appharbor_apps`).
-- PostgreSQL 16: a CREATEROLE role can only add members to roles it has ADMIN OPTION on.
SELECT 'CREATE ROLE appharbor_apps NOLOGIN'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'appharbor_apps') \gexec
GRANT appharbor_apps TO platform_admin WITH ADMIN OPTION;
-- PostgreSQL 16+: the platform's roles may use the reserved_connections slots (entrypoint.sh), so
-- deployed apps exhausting the ordinary slots never lock the platform out.
GRANT pg_use_reserved_connections TO apphost, platform_admin;
SELECT 'CREATE DATABASE apphost OWNER apphost ENCODING ''UTF8'' TEMPLATE template0'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'apphost') \gexec
-- Nobody but the owner (and the superuser) may connect to a database by default: per-app
-- databases created by platform_admin follow the same rule (REVOKE CONNECT ... FROM PUBLIC).
REVOKE CONNECT, TEMPORARY ON DATABASE apphost FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE apphost TO apphost;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
psql -v ON_ERROR_STOP=1 -X -q -h /var/run/postgresql -U postgres -d apphost <<'SQL'
-- pgcrypto-free UUIDs: gen_random_uuid() is core since PG13. The schema belongs to the app role.
ALTER SCHEMA public OWNER TO apphost;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO apphost;
SQL

if [[ -n ${PGBACKREST_CONFIG:-} ]]; then
  stanza=${BACKUP_STANZA:-apphost-pg${PG_MAJOR}}
  if pgbackrest --stanza="$stanza" stanza-create >/tmp/stanza-create.log 2>&1; then
    log "pgBackRest stanza $stanza ready"
  else
    # Never fail the bootstrap for this (Patroni would wipe and retry the whole cluster):
    # scripts/pg-backup.sh re-checks the stanza before every backup and reports the problem.
    printf '{"level":"error","component":"post-bootstrap","msg":"pgBackRest stanza-create failed (WAL archiving will retry)","detail":"%s"}\n' \
      "$(tr -d '\000-\037"\134' </tmp/stanza-create.log | cut -c1-500)" >&2
  fi
fi
log "post-bootstrap done"
