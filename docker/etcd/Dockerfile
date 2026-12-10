# syntax=docker/dockerfile:1.7
#
# etcd (Patroni's DCS) with a self-healing supervisor (etcd-guard.sh). Used by the etcd service
# of docker-compose.yml.
#
# * The etcd binaries come unchanged from the OFFICIAL image (ETCD_IMAGE, pinned by tag and
#   digest, watched by scripts/auto-update.sh). That image is distroless (no shell), so the
#   supervisor runs on the PostgreSQL base image (PG_BASE_IMAGE, Debian, already pinned, present
#   on the host and kept up to date by the updater): no extra image to pin or download.
# * Why a supervisor: a single etcd member whose data is corrupted (power loss, disk error)
#   panics or hangs at every start, and Patroni then has no DCS. The data etcd holds is entirely
#   re-created by Patroni (leader key, config, initialize, members) from the running cluster, so
#   the safe automatic repair is to set the broken data aside and start an empty member. See
#   etcd-guard.sh.
ARG ETCD_IMAGE=quay.io/coreos/etcd:v3.6.8
ARG PG_BASE_IMAGE=postgres:16-bookworm

FROM ${ETCD_IMAGE} AS etcd

FROM ${PG_BASE_IMAGE}
COPY --from=etcd /usr/local/bin/etcd /usr/local/bin/etcdctl /usr/local/bin/etcdutl /usr/local/bin/
COPY --chmod=0755 etcd-guard.sh /usr/local/bin/etcd-guard
# The official image runs etcd as root; keep it (the data volume is root-owned). No capability
# is needed (cap_drop: ALL in docker-compose.yml).
USER root
ENTRYPOINT ["/usr/local/bin/etcd-guard"]
CMD ["etcd"]
