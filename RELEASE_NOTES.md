## Unreleased: high availability, platform updates, backups

**Action required on existing deployments:** add the new secrets to `.env` (`PG_SUPERUSER_PASSWORD`, `PG_REPLICATION_PASSWORD`, `PG_REWIND_PASSWORD`, `PATRONI_API_PASSWORD`, `PG_PLATFORM_ADMIN_PASSWORD`, `REDIS_MONITOR_PASSWORD`, `SENTINEL_PASSWORD`, `BACKUP_CIPHER_PASS`), run `sudo scripts/migrate-to-ha.sh --yes` once (about 30 s of downtime for a small database; reversible with `--rollback`, the old database volume is never modified), then `sudo scripts/install-autoupdate.sh` again. The auto-updater refuses to touch a stack that still runs the single-node layout.

- **PostgreSQL HA:** two Patroni nodes (`pg-1`, `pg-2`, official `postgres:16-bookworm` + Patroni 4 + pgBackRest) with etcd, synchronous replication (not strict), `pg_rewind`, failsafe mode. Clients use `pg:5432` (primary) or `pg-replica:5433` (read-only) through two HAProxy instances. Measured at 150 requests/s: 0 failed requests on a switchover and on a `kill -9` of the leader.
- **Redis HA:** `redis-1` / `redis-2` with three Sentinels behind HAProxy (`redis:6379` = the master; `redis:6381/6382` = each node, `REDIS_NODES`). ACL users persist in an ACL file per node and are copied from the peer at start. 0 failed requests on a Sentinel failover under load.
- **App resilience:** the PostgreSQL pool retries connections and statements a failover interrupts, only when that is provably safe (`src/db/retry.ts`, unit tested); ioredis reconnects on `READONLY`.
- **Edge:** two Caddy proxies (`proxy`, `proxy-2`) and two cloudflared connectors (`cloudflared-1`, `cloudflared-2`).
- **Platform updates:** `scripts/auto-update.sh` now also keeps etcd, HAProxy, Redis, PostgreSQL (minor versions only, never the major), Caddy and cloudflared up to date, one container at a time, with images pinned by tag and digest and automatic rollback. A full rolling update of all of them under 150 requests/s: 0 failed requests out of 34 482.
- **Manual updates from the console:** `platform_update` jobs (`{check_only?, components?, override_pause?}`) are picked up within ~15 s by a host job runner (`apphost-jobs.timer`, `FOR UPDATE SKIP LOCKED`, shared lock with the updater). Progress and per-component versions are published in `platform_status`.
- **Signed images:** the image published by CI is signed with cosign (keyless, GitHub OIDC; signing step in the default branch's CI workflow); the updater verifies the signature and the CI identity before deploying (`UPDATE_VERIFY_SIGNATURE=1` by default). `install-autoupdate.sh` installs cosign (arm64 / amd64).
- **Backups:** daily encrypted pgBackRest backups (full weekly, differential daily, retention), continuous WAL archiving with point-in-time recovery, optional off-site copy to S3, `scripts/pg-backup.sh restore-test` (tested restore into a throwaway container) and `restore` (disaster restore, ~11 s of database unavailability measured). Also available as a console job (`platform_backup`).
- **PostgreSQL major upgrades:** `scripts/pg-major-upgrade.sh --to 17` (or the `platform_pg_major_upgrade` job): backup, dump/restore into a new cluster next to the old one, row-count verification, automatic rollback. Causes downtime for writes (16 → 17 measured: ~8 s of failed database requests, 62 s in total for 50 MB).
- **Deployer integration:** `platform_admin` role (CREATEDB CREATEROLE, not superuser) with the group role `appharbor_apps` (each app can only connect to its own database), HAProxy attachable to per-app networks (label `appharbor.attach-aliases`), `budget.env` now also lists the memory left for deployed apps (`APPS_MEM_BUDGET_MB`), `REDIS_NODES` and the database endpoints. The budget accounts for every platform service.
- **Hardening:** every service has a health check, read-only root filesystems where possible, `cap_drop: ALL`, `no-new-privileges`, internal-only networks for the data tier, third-party images pinned by digest.

## Unreleased: zero-downtime automatic updates

- **CI** (`.github/workflows/ci.yml`): lint, format, typecheck, unit and integration tests (Postgres 16 + Redis 7) run once per push (no duplicate pull-request run, superseded runs cancelled, docs-only changes skipped). When the tests pass on the default branch or a `v*` tag, a multi-arch image (linux/arm64 + linux/amd64) is pushed to `ghcr.io/<owner>/appharbor` (`latest` and `<branch>` on the default branch, `sha-<short>`, semver for `v*` tags).
- **Blue/green behind Caddy:** `app-host` is now two identical services, `app-host-blue` and `app-host-green`, behind a new `proxy` service (Caddy) with health checks every second and retries. **The Cloudflare Tunnel public hostname must now point to `http://proxy:8080`** (was `http://app-host:3000`). Existing deployments: switch the tunnel target, then run `docker compose up -d --remove-orphans` once.
- **Auto-update** (`scripts/auto-update.sh`, `scripts/install-autoupdate.sh`): a systemd timer pulls the new image (or `git pull` + build), recreates the colours one at a time, then the worker. If a health check fails, it rolls back to the previous image and marks the new one bad. A full rollout and a rolled-back rollout under 200 requests/s both completed with 0 failed requests.
- The app answers 503 on `/healthz` / `/readyz` while draining only to the proxy's probe (`X-Drain-Probe` header), so clients never see the drain.
- `docker-compose.yml` uses `image: ${APP_IMAGE:-ghcr.io/flocom/appharbor:latest}` (`docker compose build` still builds it locally). The Dockerfile runs the build stages on the build platform, so multi-arch builds only emulate the small runtime stage.
- Migrations must stay backward compatible (expand/contract), because the previous colour keeps running for a few seconds after they are applied.

## Shopify App Host 1.0.0

One Docker stack that serves the backend of **N public Shopify apps**. Each app is declared by a single config file in `apps/`, so adding an app requires no code change.

### Download

- **[shopify-app-host-1.0.0.tar.gz](https://github.com/flocom/AppHarbor/archive/refs/tags/v1.0.0.tar.gz)** for Linux / Oracle ARM64
- **[shopify-app-host-1.0.0.zip](https://github.com/flocom/AppHarbor/archive/refs/tags/v1.0.0.zip)**
- Or clone: `git clone https://github.com/flocom/AppHarbor.git`

### Install (Ubuntu ARM64 + Docker)

```bash
curl -L https://github.com/flocom/AppHarbor/archive/refs/tags/v1.0.0.tar.gz | tar xz
cd AppHarbor-1.0.0
cp .env.example .env && chmod 600 .env   # fill in secrets, tunnel token, app client secrets
sudo scripts/install-slice.sh            # cap: MemoryHigh 35%, MemoryMax 40%, CPUQuota 50%
docker compose up -d
```

Add an app with `npm run app:new my-app`, then paste the printed URLs into the Partner Dashboard. The full guide is in the [README](https://github.com/flocom/AppHarbor#readme).

### What's included

- **Auth:** token exchange for **expiring offline tokens** with refresh-token rotation. Tokens are encrypted with AES-256-GCM using a rotatable key ring.
- **Webhooks:** HMAC-verified and deduplicated on `X-Shopify-Event-Id`. Each delivery is answered with 200 right away and processed in the background, with retries. Covers `app/uninstalled`, `app_subscriptions/update` and the 3 GDPR compliance topics, with an audit log.
- **App proxy:** signature-verified, accepts batched usage events into Redis, with rate limits per shop.
- **Billing:** **Shopify App Pricing** with no billing code. The active subscription is read and cached, and each plan maps to its limits.
- **Quota worker:** consolidates Redis into Postgres every 15 minutes. Every hour it compares usage with plan limits and writes or removes an **app-owned `$app` shop metafield**. Counters reset monthly, and GDPR purges run on schedule.
- **Admin front:** App Bridge + Polaris web components showing the plan, usage and a "Change plan" button.
- **Deployment:** Docker Compose (app-host, worker, Postgres 16, Redis 7 AOF, cloudflared) for **linux/arm64**, with no published ports. Resource sizing is derived from a percentage of the machine, enforced by the systemd slice.
- **Tests:** 62 (unit + integration against real Postgres/Redis with a simulated Shopify Admin API).
