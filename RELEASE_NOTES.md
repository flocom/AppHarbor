## Unreleased: the MCP server moves under /mcp of the console host

- **No dedicated MCP hostname any more.** The remote MCP server (claude.ai custom connector) is served at `https://CONSOLE_HOSTNAME/mcp`: the proxy sends exactly `/mcp`, `/mcp/*`, `/.well-known/oauth-authorization-server/mcp` and `/.well-known/oauth-protected-resource/mcp` of the console host to `mcp:3200`; everything else stays on the console. OAuth endpoints moved to `/mcp/oauth/*`; issuer and resource are `https://CONSOLE_HOSTNAME/mcp`. `MCP_HOSTNAME` is no longer read (a leftover value is ignored).
- **Action needed:** in Cloudflare Access, make those four paths (and only those) public with a second Self-hosted application with a Bypass policy, or with public path overrides (README "Control from claude.ai"), then reconnect the connector in claude.ai with the URL shown under **AI connectors**. Existing connectors are bound to the old resource and stop working. The tunnel/DNS entry for the old `mcp.<domain>` can be removed.
- **Security:** the console is unchanged behind the bypass (Access JWT + passkey session on every other path, tested); the proxy strips cookies and the Access JWT towards the MCP service and `Set-Cookie` from it. See SECURITY.md.

## Unreleased: CI, image and supply-chain hardening

- **The weekly dependency update now runs.** The workflow had no `schedule` trigger, so the Monday job never started. It runs every Monday at 03:23 UTC, only takes npm releases published at least 7 days earlier, commits `package.json` / `package-lock.json` only when the tests pass, and rebuilds the image (fresh `node:22-bookworm-slim` patches) even when no dependency changed.
- **Tags move only after the scan and the signature.** The image is pushed by digest, scanned by Trivy for **both** `linux/amd64` and `linux/arm64` (a CRITICAL finding blocks the release), signed with cosign, and only then tagged (`latest`, branch, `sha-<short>`, `v*`). Before, the tags were published first, so a server could pull an image that later failed the scan. SBOM and provenance attestations are attached. A CRITICAL finding without a fix can be accepted in `.trivyignore`, only with an `exp:` date.
- **Least privilege in CI:** no default token permissions, each job gets only what it needs; every action is pinned to a commit SHA (with its version in a comment) and upgraded off the deprecated Node 20 runtime; checkouts do not keep the token except in the job that commits; `npm ci --ignore-scripts`; `npm audit --omit=dev --audit-level=high` blocks the pipeline.
- **Image:** the image carries the commit it was built from (`APP_VERSION`, was always `dev`); `TZ=UTC` and `NODE_ENV=production` are set; the Dockerfile no longer pulls the `dockerfile:1.7` frontend from Docker Hub.
- **Entrypoint:** the "budget file not found" warning is no longer printed for one-off commands (CLI tools run through the image).
- **Dependencies:** `jose`, `@simplewebauthn/server`, `@simplewebauthn/browser` and `croner` held back to releases older than 7 days.
- **Docs:** new `SECURITY.md` (how to report a vulnerability, threat model summary). README: Quick start also pulls the app image explicitly (`docker compose pull budget`), servers must follow `:latest` / `:main` (images from other refs are signed with another identity and refused by the updater), the Node base image is tracked by tag (not by digest) and refreshed weekly.

## Unreleased: integration of the HA data layer, the console and the deployer

One stack: Patroni / etcd / Redis Sentinel / HAProxy, two Caddy proxies, two cloudflared connectors, blue/green app-host, worker, `console`, `deployer` and `docker-guard`.

- **Two proxies, one routing table.** `proxy` and `proxy-2` both load the deployer's Caddyfile; each has its own admin socket (`/run/caddy-admin/proxy-1.sock`, `proxy-2.sock`) on the shared `caddy-admin` volume and imports the same generated `apps.caddy`. The deployer reloads **every** instance after a deploy (`DEPLOYER_CADDY_ADMIN_SOCKETS`; an instance that is down is skipped, it reads the file when it starts; a refused config restores the previous file on all of them). `auto-update.sh`'s `caddy_reload` reloads both over their sockets. Both proxies carry the edge alias `proxy`, so the tunnel target `http://proxy:8080` round-robins over them (Docker DNS).
- **Per-app networks reach both proxies and both HAProxy fronts.** The deployer attaches every `role=proxy` container and every `appharbor.attach-aliases` front (`haproxy-1/2` as `pg` / `redis`) to each `appnet-<slug>` and re-checks every 15 s; the updater re-attaches a recreated proxy / HAProxy at once, copying its peer's networks. The old shared `data` network is gone: an app only sees its own network. Apps cannot reach the raw Patroni nodes, etcd, the Sentinels, the console, the app-host or other apps.
- **Every client uses `pg:5432` / `redis:6379`.** The deployer applies per-app Redis ACL users on each node (`REDIS_NODES=redis:6381,redis:6382`, `ACL SETUSER` + `ACL SAVE` on every node) and creates per-app databases with `platform_admin` (PostgreSQL 16 `CREATE DATABASE ... OWNER`: `platform_admin` is granted the app role `WITH SET TRUE` first). The HA bootstrap writes the `pg_hba.conf` rules restricting `appharbor_apps` before the generic rules: no manual step.
- **Memory budget:** `budget.env` gives the deployer `APPS_MEM_BUDGET_MB` and `REDIS_NODES` (it takes precedence over the environment); the console, deployer and docker-guard heaps are now reserved by the budget (`PLATFORM_EXTRA_RESERVED_MB` for anything else, default 0).
- **Updater:** components `app-host worker deployer console proxy postgres redis haproxy etcd cloudflared` (exactly the names a `platform_update` job accepts and the names of the `platform_status` rows). `docker-guard`, `deployer` and the `console` roll with the app tier, after the app-hosts and the worker; a console or deployer that was already unhealthy before the run is updated last, best effort, without rolling back the tier. The console understands every updater status (`updated`, `up-to-date`, `update-available`, `failed-rolled-back`, `skipped-bad`, `skipped-manual-pin`, `check-failed`, `not-deployed`, `failed`) and shows the `from -> to` versions (per component: after a selective update the services of the app tier may start from different images). The deployer's heartbeat now merges into its `platform_status` row instead of replacing it, so the image, digest and health the updater records for `deployer` stay visible; `console` and `deployer` rows are refreshed after an update like `app-host` and `worker`.
- **Backups in the console:** `pg-backup.sh` now publishes `last_success_at`; the console reads it (then `repository.last_backup_at`), so a failed run no longer counts as a recent backup.
- **Fewer manual steps:** `scripts/init-env.sh` creates `.env` (mode 0600) and generates every secret without overwriting existing values; `scripts/install-host-security.sh` (run by `install-autoupdate.sh`, `--uninstall` to remove) installs the app-pool firewall (no traffic to the host or to 169.254.169.254) and keeps it across reboots and Docker restarts with a systemd unit; `install-autoupdate.sh` writes `DOCKER_GID` to `.env` when missing.
- **Existing HA or deployer deployments:** `git pull`, `scripts/init-env.sh` (adds any missing secret), `docker compose up -d --remove-orphans` (removes the `data` network), `sudo scripts/install-autoupdate.sh`.

## Unreleased: admin console

- **New `console` service** (`src/console/`, port 3100, published through the Cloudflare Tunnel behind a **Cloudflare Access** application): manage deployed apps (create from a GitHub repository, deploy, redeploy, restart, build and live logs, encrypted environment variables, delete), the built-in apps, platform health, backups, the PostgreSQL major upgrade, settings and the audit log.
- **Manual Docker stack updates** from the Platform page: per-component versions and digests, "Check for updates", "Update everything now" or per component (passkey step-up and confirmation), "Update anyway" with a second confirmation when the updater is paused, live progress (state, step, log tail, elapsed time, per-component result), history, and a header / dashboard badge when an update is available.
- **Security**: Cloudflare Access JWT verification, then passkeys (WebAuthn) with 5-minute step-up for sensitive actions, strict CSRF checks, rate limits with lockout, audit rows for every change, strict CSP without inline code, secrets encrypted with `TOKEN_ENCRYPTION_KEYS` and never returned (the GitHub token never reaches the browser).
- The console never touches Docker or the host: it writes database rows and enqueues `platform_jobs` (`deploy`, `restart`, `delete_app`, `platform_update`, `platform_backup`, `platform_pg_major_upgrade`, ...).
- **Setup**: see the README "First-time setup" checklist (Access application, tunnel hostname `CONSOLE_HOSTNAME → http://proxy:8080`, `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD`, then `docker compose exec console node dist/console/cli/bootstrap.js --email you@example.com --name "Your Name"` and the one-time link).

## Unreleased: deploy your own Shopify apps (Netlify-like)

- **New services `deployer` and `docker-guard`.** The deployer polls private GitHub repositories (read-only fine-grained token, stored encrypted in the console, never logged), builds each app (its own `Dockerfile`, e.g. Shopify's template, or a platform Node.js build), runs it on its own hostname (`<slug>.<PLATFORM_BASE_DOMAIN>`) and switches blue/green with zero downtime. Rollback, restart and soft delete are console jobs. A build or health failure keeps the current version serving. See README "Deploying your Shopify apps (Netlify-like)".
- **Security:** only `docker-guard` holds the Docker socket and forwards a strict allow-list of API calls (hardened app containers only: non-root, read-only root FS, no capabilities, limits, no mounts, no published ports). Each app gets its own network; Postgres and Redis join it as `pg` / `redis` with a per-app role/database and a Redis ACL user limited to `app:<slug>:*`. The proxy aborts requests coming from app networks. Secrets (token, app variables, generated passwords) are redacted from build, deploy and runtime logs. Environment variables go through the Docker API body (no env file on disk).
- **Proxy (Caddy):** the admin API moved to a unix socket shared with the deployer (one socket per proxy instance, see below). New sites: deployed apps (generated file), console (`CONSOLE_HOSTNAME`), 404 for unknown hosts; the app-host keeps answering on `PUBLIC_URL`'s host. **Cloudflare:** add the public hostnames `*.<PLATFORM_BASE_DOMAIN>` and `CONSOLE_HOSTNAME` → `http://proxy:8080`, and a wildcard DNS record.
- **Migration 0004** (expand-only): deployment history and logs, per-app database / Redis user records, `writable_rootfs`.
- **Updates:** `deployer` and `docker-guard` are a platform component (`deployer`) of `scripts/auto-update.sh`; app containers keep running while the deployer is recreated.
- **Measured** (real Docker, E2E `test/e2e/deployer-e2e.sh`): first deploys in 8 s (Dockerfile) and 2.5 s (platform build); redeploy, rollback and restart under continuous load: 0 failed requests out of 10,354 (p99 ≤ 6 ms); a crashing commit and a non-building commit both left the previous version serving; orphan containers and networks removed 1 s after a deployer restart; an app over the memory budget is refused before anything starts.
- **Setup:** `PLATFORM_BASE_DOMAIN` and `CONSOLE_HOSTNAME` in `.env`; `DOCKER_GID`, the `pg_hba.conf` rules and the host firewall are now automatic (see the integration notes above).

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
