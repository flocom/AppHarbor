# syntax=docker/dockerfile:1.7
#
# PostgreSQL + Patroni (HA) + pgBackRest, built on the OFFICIAL postgres image (Debian).
# Used by the pg-1 / pg-2 services of docker-compose.yml.
#
#   docker compose build pg-1     # builds ${PATRONI_IMAGE} from ${PG_BASE_IMAGE}
#
# * PG_BASE_IMAGE is pinned by tag AND digest (docker-compose.yml / .env). scripts/auto-update.sh
#   watches the floating tag of the same major (postgres:16-bookworm), rebuilds this image when
#   its digest moves (a new 16.x minor or a Debian security update) and rolls it out replica first,
#   then a planned switchover. A Postgres MAJOR is never changed automatically (see
#   scripts/pg-major-upgrade.sh).
# * The -bookworm suffix is deliberate: the plain `postgres:16` tag follows the newest Debian
#   release, and a glibc change under an existing data directory can silently change collation
#   order. The cluster is initialised with the C.UTF-8 locale (code point order, stable across glibc
#   versions) as a second line of defence.
# * Python packages are pinned (PATRONI_VERSION / PSYCOPG_VERSION) and installed in an isolated
#   virtualenv; the runtime user is the unprivileged `postgres` (uid 999).

ARG PG_BASE_IMAGE=postgres:16-bookworm
FROM ${PG_BASE_IMAGE}

ARG PATRONI_VERSION=4.1.5
ARG PSYCOPG_VERSION=3.3.10

ENV PATRONI_VENV=/opt/patroni \
    PATH=/opt/patroni/bin:$PATH \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# pgbackrest comes from the PGDG apt repository already configured in the official image,
# so its version always matches the server packages.
# Optional build secret `build_ca`: an extra CA bundle for pip behind a TLS-intercepting proxy
# (docker build --secret id=build_ca,src=ca.pem). Not needed, and absent, on a normal host.
RUN --mount=type=secret,id=build_ca,required=false \
    set -eux; \
    if [ -s /run/secrets/build_ca ]; then export PIP_CERT=/run/secrets/build_ca; fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends python3 python3-venv pgbackrest ca-certificates; \
    python3 -m venv "$PATRONI_VENV"; \
    "$PATRONI_VENV/bin/pip" install "patroni[etcd3]==${PATRONI_VERSION}" "psycopg[binary]==${PSYCOPG_VERSION}"; \
    apt-get purge -y --auto-remove python3-venv || true; \
    rm -rf /var/lib/apt/lists/* /root/.cache; \
    patroni --version; pgbackrest version; \
    # Mount points of the per-node data volume, the shared backup repository and the runtime
    # (tmpfs) directory, owned by postgres so fresh named volumes inherit the ownership.
    mkdir -p /var/lib/postgresql/data /var/lib/pgbackrest /run/patroni /run/pgbackrest /var/run/postgresql; \
    chown -R postgres:postgres /var/lib/postgresql /var/lib/pgbackrest /run/patroni /run/pgbackrest /var/run/postgresql; \
    chmod 0700 /var/lib/postgresql/data /var/lib/pgbackrest /run/patroni /run/pgbackrest

COPY --chmod=0755 entrypoint.sh /usr/local/bin/patroni-entrypoint.sh
COPY --chmod=0755 post-bootstrap.sh /usr/local/lib/patroni/post-bootstrap.sh
COPY --chmod=0755 pgha.py /usr/local/bin/pgha

USER postgres
WORKDIR /var/lib/postgresql
EXPOSE 5432 8008
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/patroni-entrypoint.sh"]
