## Unreleased: admin console

- **New `console` service** (`src/console/`, port 3100, published through the Cloudflare Tunnel behind a **Cloudflare Access** application): manage deployed apps (create from a GitHub repository, deploy, redeploy, restart, build and live logs, encrypted environment variables, delete), the built-in apps, platform health, backups, the PostgreSQL major upgrade, settings and the audit log.
- **Manual Docker stack updates** from the Platform page: per-component versions and digests, "Check for updates", "Update everything now" or per component (passkey step-up and confirmation), "Update anyway" with a second confirmation when the updater is paused, live progress (state, step, log tail, elapsed time, per-component result), history, and a header / dashboard badge when an update is available.
- **Security**: Cloudflare Access JWT verification, then passkeys (WebAuthn) with 5-minute step-up for sensitive actions, strict CSRF checks, rate limits with lockout, audit rows for every change, strict CSP without inline code, secrets encrypted with `TOKEN_ENCRYPTION_KEYS` and never returned (the GitHub token never reaches the browser).
- The console never touches Docker or the host: it writes database rows and enqueues `platform_jobs` (`deploy`, `restart`, `delete_app`, `platform_update`, `platform_backup`, `pg_major_upgrade`, ...).
- **Setup**: create the Access application, add the tunnel hostname `→ http://proxy:8080`, set `CONSOLE_HOSTNAME`, `PLATFORM_BASE_DOMAIN`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, run `docker compose up -d console`, then `docker compose exec console node dist/console/cli/bootstrap.js --email you@example.com --name "Your Name"` and open the one-time link. See "Admin console" in the README.

## Unreleased: deploy your own Shopify apps (Netlify-like)

- **New services `deployer` and `docker-guard`.** The deployer polls private GitHub repositories (read-only fine-grained token, stored encrypted in the console, never logged), builds each app (its own `Dockerfile`, e.g. Shopify's template, or a platform Node.js build), runs it on its own hostname (`<slug>.<PLATFORM_BASE_DOMAIN>`) and switches blue/green with zero downtime. Rollback, restart and soft delete are console jobs. A build or health failure keeps the current version serving. See README "Deploying your Shopify apps (Netlify-like)".
- **Security:** only `docker-guard` holds the Docker socket and forwards a strict allow-list of API calls (hardened app containers only: non-root, read-only root FS, no capabilities, limits, no mounts, no published ports). Each app gets its own network; Postgres and Redis join it as `pg` / `redis` with a per-app role/database and a Redis ACL user limited to `app:<slug>:*`. The proxy aborts requests coming from app networks. Secrets (token, app variables, generated passwords) are redacted from build, deploy and runtime logs. Environment variables go through the Docker API body (no env file on disk).
- **Proxy (Caddy):** the admin API moved to a unix socket shared with the deployer. New sites: deployed apps (generated file), console (`CONSOLE_HOSTNAME`), 404 for unknown hosts; the app-host keeps answering on `PUBLIC_URL`'s host. **Cloudflare:** add the public hostnames `*.<PLATFORM_BASE_DOMAIN>` and `CONSOLE_HOSTNAME` → `http://proxy:8080`, and a wildcard DNS record.
- **Migration 0004** (expand-only): deployment history and logs, per-app database / Redis user records, `writable_rootfs`.
- **Updates:** `deployer` and `docker-guard` are a platform component (`deployer`) of `scripts/auto-update.sh`; app containers keep running while the deployer is recreated.
- **Measured** (real Docker, E2E `test/e2e/deployer-e2e.sh`): first deploys in 8 s (Dockerfile) and 2.5 s (platform build); redeploy, rollback and restart under continuous load: 0 failed requests out of 10,354 (p99 ≤ 6 ms); a crashing commit and a non-building commit both left the previous version serving; orphan containers and networks removed 1 s after a deployer restart; an app over the memory budget is refused before anything starts.
- **Manual steps:** set `PLATFORM_BASE_DOMAIN`, `CONSOLE_HOSTNAME`, `DOCKER_GID`, `PG_PLATFORM_ADMIN_PASSWORD` in `.env`; add the `pg_hba.conf` rules and the host firewall rules from the README.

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
