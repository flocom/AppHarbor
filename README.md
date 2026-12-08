# Shopify App Host

**One Docker stack that serves the backend of N public Shopify apps (App Store). Each app is one
config file. Adding an app requires no code change.**

[![Download ZIP](https://img.shields.io/badge/download-ZIP-2ea44f?style=for-the-badge)](https://github.com/flocom/AppHarbor/archive/refs/heads/main.zip)
[![Download tar.gz](https://img.shields.io/badge/download-tar.gz-2ea44f?style=for-the-badge)](https://github.com/flocom/AppHarbor/archive/refs/heads/main.tar.gz)
[![Releases](https://img.shields.io/github/v/release/flocom/AppHarbor?label=release&style=for-the-badge)](https://github.com/flocom/AppHarbor/releases)

- Token exchange with **expiring offline tokens** + refresh-token rotation, encrypted at rest (AES-256-GCM, key ring)
- Webhooks (HMAC, dedup on `X-Shopify-Event-Id`, 200-fast + background processing + retries), the 3 GDPR compliance topics
- App proxy (signature verified) with batched usage ingestion into Redis, per-shop rate limits
- **Shopify App Pricing** — zero billing code: the active subscription is read and cached, plans map to limits
- Quota worker: Redis → Postgres consolidation, hourly enforcement through an **app-owned `$app` shop metafield** read by your theme extension / Function, monthly reset, GDPR purges with audit log
- Runs on Oracle Cloud ARM64 behind Cloudflare Tunnel, capped by a **systemd slice expressed as a percentage of the machine**
- **Zero-downtime automatic updates**: CI tests and publishes a multi-arch image to GHCR, a systemd timer rolls it out blue/green behind Caddy, with automatic rollback

---

## Contents

1. [Quick start](#quick-start)
2. [Architecture](#architecture)
3. [Adding an app, step by step](#adding-an-app-step-by-step)
4. [App config reference](#app-config-reference)
5. [HTTP routes](#http-routes)
6. [Billing, quotas and the blocking metafield](#billing-quotas-and-the-blocking-metafield)
7. [Deploying on Oracle Cloud + Cloudflare Tunnel](#deploying-on-oracle-cloud--cloudflare-tunnel)
8. [Automatic updates (zero downtime)](#automatic-updates-zero-downtime)
9. [Admin console](#admin-console)
10. [Deploying your Shopify apps (Netlify-like)](#deploying-your-shopify-apps-netlify-like)
11. [Resource caps](#resource-caps)
12. [Backups and restore](#backups-and-restore)
13. [Key rotation](#key-rotation)
14. [Security model](#security-model)
15. [Development and tests](#development-and-tests)
16. [Troubleshooting](#troubleshooting)
17. [Assumptions and Shopify doc uncertainties](#assumptions-and-shopify-doc-uncertainties)

---

## Quick start

```bash
git clone https://github.com/flocom/AppHarbor.git shopify-app-host && cd shopify-app-host
```

Or without git:

```bash
curl -L https://github.com/flocom/AppHarbor/archive/refs/heads/main.tar.gz | tar xz && cd AppHarbor-*
```

```bash
cp .env.example .env && chmod 600 .env    # fill in passwords, TOKEN_ENCRYPTION_KEYS, tunnel token, app secrets
```

```bash
sudo scripts/install-slice.sh             # systemd slice: MemoryHigh 35%, MemoryMax 40%, CPUQuota 50%
```

```bash
docker compose pull && docker compose up -d     # image built by CI (ghcr.io/flocom/appharbor:latest)
```

Or build the image from your checkout instead of pulling it (same image name, see `APP_IMAGE`):

```bash
docker compose build && docker compose up -d
```

```bash
docker compose ps && docker compose logs -f app-host-blue app-host-green
```

```bash
sudo scripts/install-autoupdate.sh        # optional: zero-downtime automatic updates (systemd timer)
```

---

## Architecture

```
                 Shopify admin (App Bridge iframe)    Storefront (theme extension)       Shopify platform
                          │  session token                 │ /apps/<subpath>/usage        │ webhooks
                          ▼                                ▼ (app proxy, signed)          ▼ (HMAC)
   Internet ──► Cloudflare edge ──► cloudflared (tunnel, no open port)
                                            │
                                            ▼
                              proxy (Caddy :8080, health checks + retries)
                                    │                         │
                                    ▼                         ▼
              ┌──── app-host-blue ───── = ───── app-host-green (Hono, Node 22, N cluster workers each) ┐
              │ /:slug/            static front + CSP frame-ancestors                                 │
              │ /:slug/auth/session  session token → token exchange (expiring offline) → encrypted    │
              │ /:slug/api/*       plan / usage / limits for the admin front                          │
              │ /:slug/webhooks    HMAC → webhook_events (dedup) → 200 → background processing        │
              │ /:slug/proxy/*     proxy signature → rate limit → Redis INCRBY                        │
              │ /healthz /readyz                                                                      │
              └───────────────┬───────────────────────────────┬──────────────────────────────────────┘
                              │                               │
                     PostgreSQL 16 (durable)          Redis 7 (AOF, noeviction)
                     shops, subscriptions,            usage counters, rate limits,
                     usage_daily/monthly, webhook     locks, quota flags
                     events, gdpr_requests, audit
                              ▲                               ▲
              ┌───────────────┴──── worker (same image, croner) ┴──────────────────────────┐
              │ */15  consolidate Redis → usage_daily / usage_monthly                       │
              │ hourly  quota: usage vs plan → write / remove `$app` shop metafield         │
              │ 1st 00:01 UTC  monthly reset + re-evaluate (unblock)                        │
              │ */5   GDPR execution safety net + webhook retries      daily: retention     │
              └─────────────────────────────────────────────────────────────────────────────┘
```

**Two app-host colours.** `app-host-blue` and `app-host-green` are identical and both serve
traffic: Caddy round-robins them, checks `/healthz` every second and retries a request that could
not reach one colour on the other. Updates recreate them one at a time, so one always serves (see
[Automatic updates](#automatic-updates-zero-downtime)).

**Multi-tenancy.** `apps/` holds one `<slug>.json|.yaml` per app, validated by a zod schema
(`src/config/app-schema.ts`). The registry loads them at startup and **hot-reloads on change**
(chokidar). An invalid file is ignored with a clear log line (`app config rejected (ignored)`)
and never affects the other apps. Every log line is JSON (pino) with `slug` and `shop`.

**Code map.**

| Path                                         | Role                                                                                      |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `src/config/`                                | env schema, app config schema, hot-reloading registry                                     |
| `src/lib/`                                   | HMAC / proxy / session-token verification, AES-GCM key ring, budget, quota maths, periods |
| `src/shopify/`                               | token exchange / refresh, Admin GraphQL client, verified queries                          |
| `src/services/`                              | shops & tokens, subscriptions, usage, quota, webhooks, GDPR, audit                        |
| `src/http/`                                  | Hono app, middleware, routes                                                              |
| `src/jobs/`, `src/worker.ts`                 | cron jobs                                                                                 |
| `src/cli/`                                   | `migrate`, `app-new`, `app-check`, `keys-rotate`, `budget`                                |
| `migrations/`                                | versioned SQL                                                                             |
| `docker/`, `docker-compose*.yml`, `scripts/` | deployment                                                                                |

**Why Kysely (not Drizzle).** Migrations are plain, versioned `.sql` files
(`migrations/NNNN_name.sql`) applied by a ~60-line runner (`src/db/migrate.ts`) under a Postgres
advisory lock, with checksums (an applied migration can't be edited silently). Kysely is then only
a type-safe query builder over those tables: no schema DSL to keep in sync, no code generation, no
runtime magic, and the SQL you review is the SQL that runs — which suits a small, long-lived
infrastructure service.

**Data.** Tables: `apps` (mirror of configs), `shops` (per app: domain, encrypted offline + refresh
token, scopes, installed/uninstalled, plan, quota state), `subscriptions`, `usage_daily`,
`usage_monthly`, `webhook_events` (dedup), `gdpr_requests`, `audit_log`.
On `app/uninstalled` the tokens are deleted immediately; everything else is purged on `shop/redact`.

---

## Adding an app, step by step

### 1. Generate the files

```bash
PUBLIC_URL=https://apps.example.com npm run app:new my-app -- --name "My App" --client-id <client id> --handle my-app
```

This creates `apps/my-app.json`, `apps/my-app/web/` (App Bridge + Polaris web components front
showing plan, usage and a "Change plan" button) and `apps/my-app/shopify.app.toml.example`, then
prints the URLs to paste in the dashboard.

### 2. Configure the app in the Partner / Dev Dashboard

| Setting                                                                           | Value                                                                        |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| App URL                                                                           | `https://apps.example.com/my-app/`                                           |
| Embedded                                                                          | yes                                                                          |
| Webhooks API version                                                              | `2026-10`                                                                    |
| Webhook subscriptions (`app/uninstalled`, `app_subscriptions/update`)             | `https://apps.example.com/my-app/webhooks`                                   |
| Compliance webhooks (`customers/data_request`, `customers/redact`, `shop/redact`) | `https://apps.example.com/my-app/webhooks`                                   |
| App proxy                                                                         | URL `https://apps.example.com/my-app/proxy`, prefix `apps`, subpath `my-app` |
| Access scopes                                                                     | as in the config (`scopes`)                                                  |

The easiest way is to copy `apps/my-app/shopify.app.toml.example` into your Shopify CLI project as
`shopify.app.toml` and run `shopify app deploy` — it declares all of the above.

### 3. Pricing (Shopify App Pricing)

In the **Partner Dashboard** → App distribution → your app → Manage listing → Pricing content →
Settings → **Pricing method: Shopify App Pricing**. Create the plans. For each plan, put its
**name** in `plans.<key>.shopify_plan_names` (and its handle, if you know it, in
`shopify_plan_handles`). `app_handle` must equal your app's handle (used in
`https://admin.shopify.com/store/{store}/charges/{app_handle}/pricing_plans`; the server logs a
warning if Shopify reports a different handle).

### 4. Secret and limits

```bash
echo 'MY_APP_CLIENT_SECRET=<client secret>' >> .env
```

Edit `apps/my-app.json`: plans → limits, metrics, `on_exceed`.

```bash
npm run app:check
```

### 5. Apply

Config files are hot-reloaded, but env vars are read at startup, so pick up the new secret with a
rolling restart (one colour at a time, no downtime):

```bash
scripts/auto-update.sh --force
```

Install the app on a dev store: opening it calls `POST /my-app/auth/session` (token exchange) and
shows the plan/usage screen.

### 6. Storefront

Add a theme app extension (see `apps/demo-timer/theme-extension-example/`) that reads
`shop.metafields["$app"].quota.value` and posts usage batches to `/apps/my-app/usage`.

---

## App config reference

`apps/demo-timer.json` is a complete working example. Fields:

| Field                      | Description                                                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `slug`                     | URL prefix, must equal the file name (`[a-z0-9-]`, ≤ 40)                                                                                 |
| `name`, `client_id`        | display name, Shopify client ID (public)                                                                                                 |
| `client_secret_env`        | **name** of the env var holding the client secret (a `client_secret` key in the file is rejected)                                        |
| `app_handle`               | app handle for the pricing page URL                                                                                                      |
| `api_version`              | Admin API version, e.g. `2026-10` (latest stable at the time of writing)                                                                 |
| `scopes`                   | required scopes; a new token exchange runs if granted scopes don't cover them                                                            |
| `default_plan`             | plan used when there is no active subscription                                                                                           |
| `plans.<key>`              | `label`, `shopify_plan_names[]`, `shopify_plan_handles[]`, `limits`                                                                      |
| `plans.<key>.limits`       | keys matching a metric = quota (`null` unlimited, `0` not included); other keys = static limits shown in the front (e.g. `products: 25`) |
| `metrics.<name>`           | `label`, `reset` (`daily` \| `monthly` \| `never`, UTC), `max_increment` per event                                                       |
| `on_exceed.actions`        | any of `metafield` (write `$app` shop metafield), `banner` (admin banner), `log`                                                         |
| `on_exceed.metafield`      | `{ "namespace": "$app", "key": "quota" }` (must stay in the `$app` space)                                                                |
| `on_exceed.banner_message` | admin banner text                                                                                                                        |
| `proxy`                    | `rate_limit_per_minute` (per shop), `max_events_per_batch`                                                                               |
| `api`                      | `rate_limit_per_minute` (per shop) for the admin API                                                                                     |
| `web_dir`                  | front directory relative to `apps/` (default `<slug>/web`)                                                                               |

YAML is accepted too (`apps/<slug>.yaml`).

---

## HTTP routes

| Route                          | Auth            | Purpose                                                                                                                                                                                                          |
| ------------------------------ | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /:slug/`                  | —               | front (`{{CLIENT_ID}}`, `{{APP_NAME}}`, `{{SLUG}}`, `{{BASE_PATH}}` substituted) + `Content-Security-Policy: frame-ancestors https://{shop} https://admin.shopify.com` (shop only if the launch `hmac` is valid) |
| `GET /:slug/<file>`            | —               | static assets of the front (path-traversal safe)                                                                                                                                                                 |
| `POST /:slug/auth/session`     | session token   | token exchange if needed (idempotent), store encrypted, refresh plan                                                                                                                                             |
| `GET /:slug/api/status`        | session token   | plan, subscription, usage, limits, quota, banner, pricing URL                                                                                                                                                    |
| `GET /:slug/api/usage/history` | session token   | daily usage of the current month                                                                                                                                                                                 |
| `POST /:slug/webhooks`         | HMAC            | `app/uninstalled`, `app_subscriptions/update`, GDPR topics                                                                                                                                                       |
| `POST /:slug/proxy/usage`      | proxy signature | `{"events":[{"metric":"views","count":3}]}` → `{ok, totals, blocked}`                                                                                                                                            |
| `GET /:slug/proxy/quota`       | proxy signature | `{blocked, reason}`                                                                                                                                                                                              |
| `GET /healthz`, `GET /readyz`  | —               | liveness / Postgres + Redis readiness                                                                                                                                                                            |

Invalid session tokens get `401` + `X-Shopify-Retry-Invalid-Session-Request: 1` so App Bridge
retries with a fresh token.

---

## Billing, quotas and the blocking metafield

- **No billing code.** Plans live in the Partner Dashboard. The host reads
  `currentAppInstallation.activeSubscriptions` with the offline token (Admin GraphQL) and caches it
  in `subscriptions` / `shops.plan_key`. Refresh happens on admin load (throttled to once a
  minute per shop), on `app_subscriptions/update` (uses `plan_handle` from the payload), and in the
  hourly cron when the cache is older than 6 hours.
- **Counting.** Storefront events arrive through the app proxy, are validated against the declared
  metrics and added with one `INCRBY` per metric into
  `uc:{slug}:{shop}:{metric}:{period}` and a daily counter. Redis runs with AOF and `noeviction`.
- **Consolidation** (every 15 min): daily counters → `usage_daily` (absolute values, `GREATEST`,
  idempotent) → `usage_monthly` = sum of the month. Readers take `max(Redis, Postgres)`, so losing
  Redis can never reset a merchant's quota.
- **Enforcement** (hourly, and right after plan changes): `used >= limit` on any metric → blocked.
  With the `metafield` action, the host writes on the **Shop** (owner = shop GID):

  ```json
  namespace "$app", key "quota", type json
  { "blocked": true, "reason": "views", "until": "2027-01-01T00:00:00.000Z", "plan": "free" }
  ```

  It is written only on state changes and **deleted** as soon as the plan or the month changes.
  Theme extension: `shop.metafields["$app"].quota.value`. A Function can read it with
  `shop { metafield(namespace: "$app", key: "quota") { jsonValue } }` in its input query.
  The proxy response also returns `blocked` so storefront scripts can stop sending events.

- **Monthly reset** (1st, 00:01 UTC): final consolidation of the closed month, deletion of its Redis
  counters, re-evaluation of every shop (unblock).

---

## Deploying on Oracle Cloud + Cloudflare Tunnel

1. **VM**: Ampere A1 (ARM64), Ubuntu 22.04/24.04, Docker Engine + compose plugin
   (`docker info --format '{{.CgroupDriver}}'` should print `systemd` on cgroup v2). All images are
   multi-arch (`node:22-bookworm-slim`, `postgres:16-alpine`, `redis:7-alpine`, `cloudflare/cloudflared`).
   Recommended: `sudo sysctl -w vm.overcommit_memory=1` (persist it in `/etc/sysctl.d/`) for Redis.
2. **No open port.** Keep the Oracle security list / iptables closed for HTTP(S); the compose file
   publishes no port.
3. **Cloudflare Tunnel**: Zero Trust → Networks → Tunnels → Create tunnel (cloudflared) → copy the
   token into `CLOUDFLARE_TUNNEL_TOKEN`. Add a public hostname `apps.example.com` → service
   `http://proxy:8080` (the Caddy proxy in front of the two app-host colours). Set
   `PUBLIC_URL=https://apps.example.com`.
4. `sudo scripts/install-slice.sh`, then `docker compose pull && docker compose up -d` (or
   `docker compose build && docker compose up -d` to build locally). The app-host applies SQL
   migrations at boot (advisory lock); the worker waits for it to be healthy.
5. Check: `curl https://apps.example.com/readyz`.
6. Optional but recommended: `sudo scripts/install-autoupdate.sh` (next section).

**Upgrading a deployment from the single `app-host` layout** (before blue/green): pull the new
code, change the tunnel's public hostname service from `http://app-host:3000` to
`http://proxy:8080` in the Cloudflare dashboard, then once (a few seconds of downtime):

```bash
docker compose up -d --remove-orphans
```

---

## Automatic updates (zero downtime)

The stack updates itself when a new version lands on GitHub, without interrupting traffic.

```
git push ──► GitHub Actions (.github/workflows/ci.yml)
               lint, format, typecheck, unit + integration tests (Postgres 16 / Redis 7)
               └─ tests pass ──► docker buildx linux/arm64 + linux/amd64 ──► ghcr.io/<owner>/appharbor
                                  tags: latest (default branch), <branch>, sha-<short>, v* semver

server: apphost-autoupdate.timer (every 5 min) ──► scripts/auto-update.sh
  1. git pull --ff-only (compose file / Caddyfile updates)  +  docker pull $APP_IMAGE
  2. nothing new? "up to date", exit
  3. tag the running image <repo>:rollback, re-run the budget container
  4. recreate app-host-blue ── it drains (/healthz 503 to the proxy probe, Caddy routes everything
     to green within ~1s, in-flight requests finish) ── new blue healthy ── same for green ── worker
  5. a recreated service not healthy within UPDATE_HEALTH_TIMEOUT ──► it (and anything already
     updated in this run) goes back to the previous image, the new image is marked bad, exit 1
```

How it stays up: Caddy (`docker/caddy/Caddyfile`) health-checks both colours every second and
retries a request that cannot reach one colour on the other (`lb_try_duration 15s`). On SIGTERM an
app-host keeps serving for `DRAIN_DELAY_MS` (5 s) while answering 503 to the proxy's probe only,
marks its responses `Connection: close`, then stops accepting connections and lets in-flight
requests finish (`SHUTDOWN_TIMEOUT_MS`, 20 s; `stop_grace_period` is 40 s). Measured on a real
Docker daemon at 200 requests/s during a full blue → green → worker rollout and during a
rolled-back rollout: 0 failed requests.

**One-time setup**

1. Let the server pull the image: make the package public (GitHub → your profile → Packages →
   `appharbor` → Package settings → Change visibility → Public), **or** log in with a personal
   access token that has the `read:packages` scope, as root (the timer runs as root):

   ```bash
   sudo docker login ghcr.io -u <github-user>
   ```

2. Choose what to follow in `.env` (see `.env.example`): `APP_IMAGE=ghcr.io/<owner>/appharbor:latest`
   (default branch) or `:<branch>`; `UPDATE_SOURCE=git` instead builds on the server from
   `git pull` (no registry needed, slower on a small VM).
3. Install the timer:

   ```bash
   sudo scripts/install-autoupdate.sh                  # every 5 min; --interval 15min to change
   ```

**Day to day**

```bash
sudo systemctl start apphost-autoupdate.service     # check for an update now (or: sudo scripts/auto-update.sh)
```

```bash
journalctl -u apphost-autoupdate -f                 # update log (timestamps, each step, rollbacks)
```

```bash
sudo scripts/auto-update.sh --dry-run               # what would be done, changes nothing that runs
```

```bash
sudo scripts/auto-update.sh --force                 # rolling restart (e.g. after editing .env), also deploys an image marked bad
```

```bash
sudo touch .update-state/paused                     # pause updates; rm the file to resume
```

```bash
sudo systemctl disable --now apphost-autoupdate.timer   # or stop the timer altogether
```

```bash
sudo scripts/install-autoupdate.sh --status         # timer, last runs, last log lines
```

Settings (environment or `.env`): `APP_IMAGE`, `UPDATE_SOURCE` (`registry`|`git`),
`UPDATE_HEALTH_TIMEOUT` (120 s), `UPDATE_PULL_REPO` (1), `UPDATE_GIT_BRANCH`, `UPDATE_STATE_DIR`
(`.update-state/`: lock, bad images, checksums). `UPDATE_SKIP_PULL=1` is a testing aid: deploy
whatever is tagged `$APP_IMAGE` locally without contacting git or the registry.

Use the script (not a plain `docker compose up -d`) to roll out a new image or an `.env` change:
compose would recreate both colours at the same time.

**Migrations must be backward compatible (expand/contract).** The first recreated colour applies
new migrations at boot while the other colour still runs the previous code against the migrated
schema for a few seconds, and a rollback runs the previous code against it indefinitely. Add
columns/tables (nullable or with defaults) in one release, start using them in the code, and only
drop or rename what the previous release used in a later release.

**Limits**

- `postgres`, `redis` and `cloudflared` are never updated automatically (pinned third-party images,
  restarting them interrupts service). Update them by hand: change the tag in
  `docker-compose.yml`, then `docker compose pull postgres redis cloudflared && docker compose up -d
postgres redis cloudflared` (a short interruption; a Postgres **major** upgrade needs a dump and
  restore).
- A change to the `proxy` service definition in `docker-compose.yml` recreates Caddy: a sub-second
  gap for new connections (logged as a warning). A change to `docker/caddy/Caddyfile` alone is
  applied with a graceful `caddy reload` (no gap).
- Rollback covers the image. A bad `.env` or compose change with the same image is not reverted
  (the script stops and logs it).
- The proxy must be running for the rolling update to be seamless; a request that waits more than
  `lb_try_duration` (15 s) for a healthy colour gets a 502.

---

## Admin console

A web console (service `console`, `src/console/`) to manage the platform from a browser: deployed apps (create from a GitHub repository, deploy, redeploy, restart, logs, environment variables), the built-in apps, platform health, **manual Docker stack updates**, backups, settings and the audit log.

The console **never touches Docker or the host**. It only reads and writes database rows and enqueues `platform_jobs`; the deployer and the host updater (`scripts/auto-update.sh`) do the actual work and report back through `platform_status`.

### Pages

| Page          | What it does                                                                                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Dashboard     | Alerts (failed deploys, unhealthy or stale components, old backup, GitHub token, **update available**), app counts, components, recent deployments and activity.                                                                     |
| Apps          | Deployed apps: create from a repository picker, deploy / redeploy / restart, deployments with build logs, live logs, environment variables (secrets encrypted at rest, reveal needs a passkey), settings, typed-confirmation delete. |
| Built-in apps | Apps served by app-host from `apps/`: shops, plans, usage and quotas.                                                                                                                                                                |
| Platform      | **Updates** (see below), components, backups ("Backup now"), PostgreSQL major upgrade (typed confirmation), job queue.                                                                                                               |
| Settings      | GitHub token (validated against GitHub, never shown again), my passkeys, my sessions, administrators (invite with a one-time link).                                                                                                  |
| Audit log     | Every state change with actor, IP and time. Secret values never appear.                                                                                                                                                              |

### Manual Docker stack updates

The Platform page has an **Updates** section, and the header shows a badge (and the Platform menu entry a counter) when a newer image is available or an update is running:

- **Components table**: for each of app-host, worker, deployer, console, proxy, postgres, redis, haproxy, etcd and cloudflared, the current version and digest, the available version and digest, health and last check, read from the `platform_status` rows the updater writes.
- **Check for updates** enqueues `platform_update` with `{"check_only": true}`.
- **Update everything now** and the per-component **Update** button enqueue `platform_update` with `{"components": [...]}`. Both need a passkey step-up and a confirmation that explains the zero-downtime rollout and the automatic rollback.
- When the updater is **paused** (for example after repeated failures), the button becomes **Update anyway…**: a second confirmation (checkbox + typing `UPDATE ANYWAY`) sends `override_pause: true` for that run only.
- Buttons are disabled while a `platform_update` job is queued or running, and the server refuses a second one (`409 update_in_progress`).
- **Live progress** (polled every 2.5 s while busy): updater state, current step, elapsed time, the log tail, then the per-component result (updated / up to date / failed and rolled back / skipped bad image).
- **History** of past update jobs with details. Every trigger is audited (`platform.update_check`, `platform.update`).

### Security model of the console

1. **Cloudflare Access first.** Every request (pages and API) must carry a valid `Cf-Access-Jwt-Assertion` (RS256, keys from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, audience = the application AUD, issuer = the team domain). The email in the token must belong to an enabled console admin. `/healthz` is the only open path.
2. **Then a passkey** (WebAuthn, user verification required, origin and RP ID pinned to `https://CONSOLE_HOSTNAME`, signature counter checked). Sessions live in Postgres as SHA-256 hashes of a random token in a `__Host-console_session` cookie (Secure, HttpOnly, SameSite=Strict); 30 minutes idle, 12 hours maximum.
3. **Step-up**: revealing or changing secrets, deleting an app, the GitHub token, inviting admins, applying stack updates and the PostgreSQL major upgrade need a passkey re-authentication within the last 5 minutes.
4. **CSRF**: `Origin` (or `Sec-Fetch-Site: same-origin`) must match, plus `X-Requested-With`, and only JSON bodies are accepted.
5. **Rate limits** per IP and per (email, IP) on authentication, with an exponential lockout after 5 failed passkey attempts.
6. **Headers**: strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`), HSTS, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, COOP/CORP, a restrictive Permissions-Policy and `Cache-Control: no-store` on everything but the hashed assets. No inline script or style; assets carry SRI hashes.
7. **Secrets**: environment variables and the GitHub token are encrypted with AES-256-GCM (`TOKEN_ENCRYPTION_KEYS`, bound to their app and key name). The GitHub token is never sent to the browser. Audit rows and logs carry key names, never values, and log lines are redacted.

### Setup

1. **Cloudflare Zero Trust** → Access → Applications → _Add an application_ → _Self-hosted_:
   - Application domain: your console hostname (for example `console.example.com`).
   - Policy: _Allow_, include **Emails** = the administrators' addresses (keep it to named emails, not a whole domain).
   - Session duration: 24 hours or less.
   - Copy the **Application Audience (AUD) Tag** into `CF_ACCESS_AUD`, and your team domain (`<team>.cloudflareaccess.com`) into `CF_ACCESS_TEAM_DOMAIN`.
2. **Tunnel**: add a public hostname `console.example.com` → `http://proxy:8080` to the existing Cloudflare Tunnel (the proxy routes `CONSOLE_HOSTNAME` to the console). Never publish the console without the Access application in front of it.
3. Set `CONSOLE_HOSTNAME` and `PLATFORM_BASE_DOMAIN` in `.env`, then `docker compose up -d console`.
4. Create the first administrator and open the printed one-time link (valid 15 minutes, for that email only) to register a passkey:

   ```bash
   docker compose exec console node dist/console/cli/bootstrap.js --email you@example.com --name "Your Name"
   ```

   Register a second passkey (a hardware key or another device) from Settings as a backup. Further administrators are invited from Settings.

Local development: `npm run console:dev` with `NODE_ENV=development`, `CONSOLE_DEV_INSECURE_NO_ACCESS=1`, `CONSOLE_DEV_ACCESS_EMAIL=you@example.com` and `CONSOLE_DEV_ORIGIN=http://localhost:3100` (all three are refused when `NODE_ENV=production`), and `npm run build:console-web` for the front-end.

## Deploying your Shopify apps (Netlify-like)

Besides the multi-tenant app-host, the platform can build and run **your own Shopify apps** (for
example apps made from Shopify's Remix / React Router template), each from a private GitHub
repository, each on its own hostname, with zero-downtime blue/green deploys. Two services do the
work: `deployer` (polls GitHub, builds, runs, switches the proxy) and `docker-guard` (the only
holder of the Docker socket, see [Security](#security-of-the-deployer)). The console only writes
rows and jobs; it never talks to Docker.

```
console ──(deployed_apps, app_env_vars, platform_settings, platform_jobs)──► Postgres
deployer ──poll every DEPLOYER_POLL_SECONDS──► api.github.com (read-only token)
   │  new commit on the branch ─► tarball ─► docker build (BuildKit, no pull of the app's base
   │                                         image unless absent, no host mounts, no network mode)
   │  start <slug>-green next to <slug>-blue on appnet-<slug> ─► health check (2 × HTTP < 500)
   │  rewrite /etc/caddy-apps/apps.caddy + POST /load (Caddy admin API over a unix socket)
   └─ drain 10 s, stop the old colour, keep the last DEPLOYER_KEEP_IMAGES images (rollback)
Cloudflare Tunnel ─► proxy:8080 ─► Host <slug>.<PLATFORM_BASE_DOMAIN> ─► appharbor-app-<slug>-<colour>:<port>
```

### 1. Create the GitHub token

A **fine-grained personal access token**, resource owner = the account or organisation that owns
the repositories, _Only select repositories_ (the app repositories), permissions **Contents:
Read-only** and **Metadata: Read-only**, nothing else. Paste it in the console (Settings → GitHub
token). It is stored encrypted (AES-256-GCM, AAD `setting:github_token`), sent only to
`api.github.com` (never to the tarball download host after the redirect), never logged, and
redacted from build output. Expiry/revocation shows up in the console as _GitHub: invalid token_
and no deploy happens until it is replaced. There are no webhooks: the deployer polls
(conditional requests, `ETag`; 120 s by default, rate limits are respected).

### 2. Hostnames (Cloudflare)

- `.env`: `PLATFORM_BASE_DOMAIN=apps.example.com` (apps default to `<slug>.apps.example.com`;
  a custom hostname per app is possible) and `CONSOLE_HOSTNAME=console.example.com`.
- Cloudflare Zero Trust → Tunnels → your tunnel → _Public hostnames_: add
  `*.apps.example.com` → `http://proxy:8080` and `console.example.com` → `http://proxy:8080`
  (next to the existing app-host hostname). DNS: a proxied CNAME `*.apps` →
  `<tunnel-id>.cfargotunnel.com` (the dashboard creates it for non-wildcard names only; add the
  wildcard record by hand). TLS ends at Cloudflare; the apps see `X-Forwarded-Proto: https`.
- Unknown hostnames get a 404 from the proxy, an app without a healthy container a 503.

### 3. Add an app

In the console: repository (`owner/name`), branch, optional root directory (monorepo), build mode
(`auto`: the repository's `Dockerfile` if present, else the platform's Node.js build:
`npm ci`/`pnpm`/`yarn` + `build` script + `start` script or `main`), port (default 3000), health
check path, memory (MB) and CPU, _wants database_, _wants Redis_, environment variables (secrets
are encrypted, AAD `env:<app_id>:<KEY>`). Shopify's template works as is: its Dockerfile runs
`npm run docker-start` (Prisma migrations then the server).

Variables set by the platform (they override yours): `PORT`, `HOST=0.0.0.0`, `NODE_ENV=production`,
`SHOPIFY_APP_URL=https://<hostname>`, and when requested `DATABASE_URL`
(`postgres://app_<slug>:…@pg:5432/app_<slug>`) and `REDIS_URL` + `REDIS_KEY_PREFIX=app:<slug>:`.
Set `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SCOPES` yourself. In the Partner Dashboard use
`https://<hostname>` as the App URL and `https://<hostname>/auth/callback` (template default) as
redirect URL.

Each push to the branch deploys automatically (`auto_deploy`); the console can also deploy a
branch/sha, roll back to any previous deployment still having its image, restart (same image,
blue/green), or delete (soft delete; the database is kept unless _drop database_ is ticked).
A deploy that fails to build or to become healthy leaves the current version serving. Build and
deploy logs (secrets redacted: token, every app secret value, generated passwords) are in the
console; runtime logs (last 500 lines, redacted) are refreshed every 15 s.

### 4. Limits and behaviour

- Containers: read-only root filesystem (+ `/tmp` tmpfs of `DEPLOYER_APP_TMPFS_MB`), non-root
  (`10001:10001`, or `1000:1000` when the image declares `USER node`; root is never used), all
  capabilities dropped, `no-new-privileges`, PID limit, memory = memory+swap limit, CPU quota,
  `init`, log rotation, no published port, no Docker socket, no host mount.
  `writable_rootfs` (console) lifts the read-only root FS for apps that write next to their code
  (some Prisma engines download binaries at start: prefer generating them at build time).
- Memory budget: the sum of `memory_mb` of the live apps must stay under `APPS_MEM_BUDGET_MB`
  (from `budget.env`); a deploy that would exceed it is refused before anything starts. During a
  switch both colours run for a few seconds.
- Builds run in the `shopify-apps.slice` too (`cgroupparent`), but BuildKit's memory is not
  capped per build: a build that needs a lot of memory competes with the slice. Build timeout:
  `DEPLOYER_BUILD_TIMEOUT_SECONDS` (900 s).
- Environment variables are passed in the body of the Docker API create call, never on a command
  line or in an `--env-file` on disk (deliberate deviation from an env file: nothing to clean up,
  nothing readable by another process; `docker inspect` on the host still shows them).
- A single deployer runs at a time (Postgres advisory lock). Stopping it cancels the builds in
  progress and requeues their jobs; at start it fails stale deployments and removes orphan
  containers / networks / images of apps that no longer exist.

### Security of the deployer

- **docker-guard** owns the Docker socket (network-less container, read-only, non-root with the
  socket's group) and exposes a filtered API on a unix socket shared with the deployer only. It
  forwards only: building images tagged `appharbor-app/<slug>:<tag>` (no remote context, no
  network mode, no extra hosts, labels checked), creating containers named
  `appharbor-app-<slug>-<colour>` from such an image with the hardened `HostConfig` above (no
  privileged, binds, devices, host namespaces, capabilities, published ports, reserved labels;
  root user refused), start/stop/remove/logs of those containers, `appnet-*` networks inside
  `APPS_NETWORK_POOL`, and attaching only the platform containers labelled for it, in the same
  compose project (`APPHARBOR_STACK_PROJECT`). Everything else (exec, attach, volumes, swarm,
  plugins, system, other containers) is denied and logged. Residual risk: whoever controls the
  deployer can run arbitrary code _inside_ hardened app containers and read the app secrets, and
  a container escape through a kernel or runtime bug would reach the host, so keep the kernel and
  Docker updated. The guard is a filter, not a sandbox.
- Each app has its own network (`appnet-<slug>`, a /26 of `APPS_NETWORK_POOL`): apps cannot
  reach each other, the console, the app-host, the platform database or the deployer. Postgres
  and Redis join each network that needs them under the aliases `pg` / `redis` (labels
  `appharbor.attach-aliases`). The proxy joins every app network and **aborts any request coming
  from `APPS_NETWORK_POOL`**, so an app cannot use it to reach another app or the console.
- Per-app Postgres role and database (`app_<slug>`, owner of its database, `CONNECT` revoked from
  PUBLIC, member of the `appharbor_apps` group). Restrict the group in `pg_hba.conf` **before**
  the generic rules:

  ```
  host  sameuser  +appharbor_apps  all  scram-sha-256
  host  all       +appharbor_apps  all  reject
  ```

  The deployer logs a warning while the platform database still accepts connections from PUBLIC.

- Per-app Redis ACL user `app_<slug>` limited to keys `app:<slug>:*` and to non-admin commands,
  applied on every node of `REDIS_NODES`.
- **Host firewall (manual, recommended)**: drop traffic from the app pool to the host and to the
  cloud metadata service, e.g. with nftables/iptables in the `DOCKER-USER` chain:

  ```bash
  iptables -I DOCKER-USER -s 10.213.0.0/16 -d 169.254.169.254 -j DROP
  iptables -I DOCKER-USER -s 10.213.0.0/16 -d <host private IP>/32 -j DROP
  iptables -I INPUT -s 10.213.0.0/16 -j DROP   # services listening on the host itself
  ```

- `GITHUB_API_BASE` cannot be changed when `NODE_ENV=production` (it exists for tests only).

### Updating the deployer

`deployer` and `docker-guard` are part of the platform image and are updated by
`scripts/auto-update.sh` like the other services (component `deployer` of a `platform_update`
job: the script recreates `docker-guard` then `deployer`; running app containers are not
touched, an interrupted build is requeued). The proxy is reloaded with `caddy_reload` (the
Caddyfile imports the deployer's `apps.caddy`, so the apps keep their routes).

---

## Resource caps

`sudo scripts/install-slice.sh` creates the systemd slice `shopify-apps.slice` that caps the whole
stack as a percentage of the machine: **MemoryHigh 35%** and **MemoryMax 40%** of RAM, and
**CPUQuota = cores × 50%** (e.g. `200%` on 4 cores), with **CPUWeight 50** (other services default
to 100, so they win under contention). It also makes sure Docker uses the systemd cgroup driver
(merging `/etc/docker/daemon.json`, with a backup, asking before restarting Docker unless `--yes`).
Every container is started with `cgroup_parent: shopify-apps.slice`, so the limit covers the stack
as a whole; no container has a fixed limit of its own (only small `reservations`).

Override the percentages on the sudo line (plain `sudo` drops your environment):

```bash
sudo APPHOST_MEMORY_HIGH_PERCENT=30 APPHOST_MEMORY_PERCENT=35 APPHOST_CPU_PERCENT=40 scripts/install-slice.sh --sync-env
```

`APPHOST_MEMORY_PERCENT` and `APPHOST_CPU_PERCENT` in `.env` must match the slice (the script
warns; `--sync-env` writes them). On every `docker compose up`, the one-shot **`budget`** container
reads host RAM/CPUs and those percentages and writes `budget.env` to the `budget` volume:

| Value                                                 | Rule (bounded)                                           |
| ----------------------------------------------------- | -------------------------------------------------------- |
| `BUDGET_MEM`                                          | host RAM × `APPHOST_MEMORY_PERCENT`                      |
| `BUDGET_CPU`                                          | cores × `APPHOST_CPU_PERCENT`                            |
| Postgres `shared_buffers`                             | ~25% of budget (32 MB – 8 GB)                            |
| Postgres `effective_cache_size`                       | ~50% of budget                                           |
| `max_connections`, `work_mem`, `maintenance_work_mem` | proportional, with min/max                               |
| Redis `maxmemory`                                     | ~10% of budget, policy `noeviction`                      |
| Node `--max-old-space-size`                           | app-hosts 30% of budget ÷ all HTTP processes, worker 10% |
| app-host cluster workers (per colour)                 | `floor(BUDGET_CPU / APP_HOST_INSTANCES)` (1–8)           |
| PG pool per process                                   | keeps total connections < 60% of `max_connections`       |

`APP_HOST_INSTANCES` (2: blue + green) splits the HTTP share of the budget between the two colours.
Each service logs the values it uses at startup (`docker compose logs budget postgres redis app-host-blue`).
After changing the percentages: `docker compose up -d --force-recreate`.
Under memory pressure the kernel kills the **worker first, then the app-hosts**; Postgres and Redis are
protected (`oom_score_adj` -500). The static sizing (~75% of the budget) leaves headroom under
MemoryHigh (35%) for page cache and the OS.

**Checking consumption**

```bash
scripts/check-resources.sh
```

```bash
systemctl status shopify-apps.slice
```

```bash
systemctl show shopify-apps.slice -p MemoryMax -p MemoryHigh -p CPUQuotaPerSecUSec
```

```bash
systemd-cgtop -b -n 1 "$(systemctl show -p ControlGroup --value shopify-apps.slice)"
```

Note: systemd treats `-` in a slice name as nesting, so the slice lives at
`/shopify.slice/shopify-apps.slice`; the limits apply as expected.

---

## Backups and restore

Backups are run by the host's backup system; this repo creates no backup service. Include:

| What                   | Path                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Postgres data          | volume `shopify-app-host_pgdata` → `/var/lib/docker/volumes/shopify-app-host_pgdata/_data`                                      |
| Redis AOF + RDB        | volume `shopify-app-host_redisdata` → `/var/lib/docker/volumes/shopify-app-host_redisdata/_data` (`appendonlydir/`, `dump.rdb`) |
| Secrets                | `.env` (**includes `TOKEN_ENCRYPTION_KEYS`: without it stored tokens are unreadable**)                                          |
| App configs and fronts | `apps/`                                                                                                                         |

The `budget` volume is regenerated and needs no backup.

**Consistency.** Copying a live Postgres data directory is only consistent with an atomic
filesystem snapshot (LVM/ZFS/btrfs/block-volume snapshot) or with the stack stopped. The safest
option is a nightly logical dump that the file backup picks up:

```bash
docker compose exec -T postgres pg_dump -U apphost -Fc apphost > backups/apphost-$(date +%F).dump
```

Redis `dump.rdb` is written atomically, so a file copy is always consistent. Usage counters are
also consolidated into Postgres every 15 minutes, so at worst ~15 minutes of counts depend on Redis.

**Restore Postgres from a dump**

```bash
sudo touch .update-state/paused && docker compose stop app-host-blue app-host-green worker cloudflared
```

```bash
docker compose exec -T postgres pg_restore -U apphost -d apphost --clean --if-exists < backups/apphost-YYYY-MM-DD.dump
```

```bash
docker compose up -d && sudo rm -f .update-state/paused
```

**Full restore from volume backups**: `docker compose down` (without `-v`), restore the files into
the volume paths above keeping ownership (Postgres files belong to uid 70 in the alpine image,
Redis to uid 999), restore `.env` and `apps/`, then `docker compose up -d`.

---

## Key rotation

**Token encryption key** (`TOKEN_ENCRYPTION_KEYS`, ring `id:base64key,...`; the first key encrypts,
all keys decrypt, the ciphertext records its key id):

1. Generate a key and prepend it: `TOKEN_ENCRYPTION_KEYS=k2:<new>,k1:<old>`. Generate with:

   ```bash
   echo "k2:$(openssl rand -base64 32)"
   ```

2. Roll it out (rolling restart, no downtime): `scripts/auto-update.sh --force`. New tokens use
   `k2`; old ones still decrypt.
3. Re-encrypt everything with the active key:

   ```bash
   docker compose exec app-host-blue node dist/cli/keys-rotate.js
   ```

4. When it reports `failed: 0`, remove `k1` from the ring and roll out again (`scripts/auto-update.sh --force`). (Tokens also
   rotate naturally: expiring offline tokens are refreshed about every hour.)

**Shopify client secret**: rotate it in the dashboard, update `<APP>_CLIENT_SECRET` in `.env`,
`scripts/auto-update.sh --force`. Session tokens, webhooks and proxy signatures signed with
the old secret stop validating immediately; existing offline tokens remain valid.

**Postgres / Redis passwords**: change them in the database (`ALTER USER apphost PASSWORD ...` /
Redis config) and `.env`, then `docker compose up -d --force-recreate` (recreates everything: a
short downtime).

---

## Security model

- **Every inbound request is authenticated by Shopify's signature for its channel**: session token
  (HS256 with the app's client secret; `exp`, `nbf`, `aud`, `iss`/`dest` checked), webhook HMAC over the
  raw body, app proxy `signature` (+ 15 min replay window). All comparisons are constant-time.
- **No route trusts an unsigned `shop`**: the shop comes from the token's `dest`, the proxy's signed
  query, or the HMAC-protected webhook (header cross-checked with the signed body). The CSP only
  names the shop when the launch `hmac` is valid.
- Tokens encrypted at rest with AES-256-GCM, AAD-bound to `app:shop:kind`; tokens never logged
  (pino redaction).
- Rate limits: global per IP (`GLOBAL_RATE_LIMIT_PER_MINUTE`), per shop for proxy and admin API.
  Body size limit (`MAX_BODY_BYTES`). Per-batch and per-event caps on usage ingestion.
- Security headers on every response (`nosniff`, HSTS, Referrer-Policy, restrictive CSP on
  non-HTML). **CORS is closed** (no `Access-Control-*` header anywhere; the front is same-origin).
- Containers: no published ports, internal-only backend network, app and proxy containers read-only
  root FS, all capabilities dropped, `no-new-privileges`, non-root user. Caddy's admin API listens
  only on a unix socket shared with the deployer (no TCP admin endpoint; used for graceful
  reloads). Deployed apps: see [Security of the deployer](#security-of-the-deployer).
- GDPR: the host stores **no customer-level personal data** (only shop-level aggregates), so
  `customers/data_request` / `customers/redact` are recorded and answered "no data held";
  `shop/redact` purges the shop's rows and Redis keys. Payloads are minimised to identifiers once
  processed. Each step is in `audit_log`. The worker re-runs anything pending every 5 minutes and
  logs an error if a request passes its 30-day deadline.

---

## Development and tests

```bash
npm ci
```

```bash
npm run lint && npm run typecheck && npm test
```

Integration tests (Postgres + Redis in `docker-compose.test.yml`, Shopify simulated by an in-process
mock of the token endpoint and Admin GraphQL):

```bash
scripts/test-integration.sh
```

They cover: simulated install (token exchange, encrypted storage, idempotency, token refresh with
rotation) → `app/uninstalled` (tokens deleted, dedup) → GDPR webhooks → `shop/redact` purge; and
proxy views → consolidation → limit exceeded → blocking metafield written → plan upgrade removes it
→ downgrade re-blocks → monthly reset unblocks; plus signature/HMAC rejections and rate limiting.

Local run: `docker compose -f docker-compose.test.yml up -d`, set `DATABASE_URL`/`REDIS_URL` in
`.env`, then `npm run dev` and `npm run dev:worker`.

| Script                   |                                                |
| ------------------------ | ---------------------------------------------- |
| `npm run app:new <slug>` | scaffold an app                                |
| `npm run app:check`      | validate all configs (`-- --no-secrets` in CI) |
| `npm run migrate`        | apply migrations                               |
| `npm run keys:rotate`    | re-encrypt tokens with the active key          |
| `npm run budget`         | print the computed resource budget             |

---

## Troubleshooting

| Symptom                         | Check                                                                                                                                                                |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App returns 404                 | `docker compose logs app-host \| grep "config rejected"` — run `npm run app:check`; is `<APP>_CLIENT_SECRET` set and did you recreate the containers?                |
| Admin loops on 401              | `client_id` / secret mismatch, or server clock skew (session tokens live ~1 min)                                                                                     |
| `token_exchange_failed` (502)   | client secret wrong/rotated, or app not installed on the store                                                                                                       |
| Webhooks 401                    | wrong secret for that slug; webhook URL must be `/<slug>/webhooks` of the right app                                                                                  |
| Proxy 401 `invalid_signature`   | proxy URL must be `PUBLIC_URL/<slug>/proxy`; check the app's secret                                                                                                  |
| Proxy 401 `stale_request`       | host clock: `timedatectl` (NTP must be on)                                                                                                                           |
| Plan stays on default           | plan names in the dashboard must match `shopify_plan_names`; look for "does not match any configured plan" in logs                                                   |
| Metafield not written           | `on_exceed.actions` contains `metafield`? worker logs `quota enforcement failed`; `ReauthRequiredError` means the refresh token expired (merchant must open the app) |
| `webhook_events` stuck `failed` | `SELECT topic, last_error, attempts FROM webhook_events WHERE status='failed'`                                                                                       |
| GDPR overdue                    | worker log `GDPR requests past their legal deadline`; `SELECT * FROM gdpr_requests WHERE status<>'done'`                                                             |
| Containers OOM-killed           | `scripts/check-resources.sh` (`memory.events`); raise `APPHOST_MEMORY_PERCENT` in slice **and** `.env`                                                               |
| Docker ignores the slice        | `docker info --format '{{.CgroupDriver}}'` must be `systemd`                                                                                                         |
| Redis refuses writes (OOM)      | `noeviction` reached `maxmemory`: raise the memory percent; counters are never evicted by design                                                                     |
| 502 from the tunnel             | is the tunnel's service `http://proxy:8080`? `docker compose ps proxy app-host-blue app-host-green`; `docker compose logs proxy`                                     |
| Updates not applied             | `journalctl -u apphost-autoupdate`; "marked bad" = a rollout failed and was rolled back (see `.update-state/bad-images`); `.update-state/paused` exists?             |
| `docker pull` denied (GHCR)     | the package is private: `sudo docker login ghcr.io` with a PAT that has `read:packages`, or make the package public                                                  |

---

## Assumptions and Shopify doc uncertainties

Verified on shopify.dev / the Admin GraphQL schema (2026-10) before writing code:
token exchange parameters and **expiring offline tokens** (`expiring=1`, mandatory for public apps
created on/after 2026-04-01) with `refresh_token` rotation; ID token claims; webhook headers
(`X-Shopify-Event-Id`, `X-Shopify-Webhook-Id`); app proxy signature algorithm (unit-tested against
the doc's own example); `currentAppInstallation { activeSubscriptions { id name status test trialDays currentPeriodEnd createdAt } app { handle } }`;
`metafieldsSet` / `metafieldsDelete`; `AppSubscriptionStatus` values; the
`app_subscriptions/update` payload (`plan_handle`); the pricing page URL pattern; frame-ancestors.

Assumptions / open points:

1. **Plan mapping.** The GraphQL `AppSubscription` exposes the plan **name** but no handle; the
   webhook exposes `plan_handle`. Configs therefore map plans by name and/or handle. The docs also
   mention a Partner API "Active Subscription API" for App Pricing; this host uses the Admin API
   (works with the offline token, no Partner API credentials needed).
2. **`$app` metafield on the Shop read by a theme extension.** Docs show
   `product.metafields["$app:settings"]...` in theme app extensions; reading
   `shop.metafields["$app"].quota` follows the same rule but was not tested on a live store. If your
   setup prefers app-data metafields (owner = `AppInstallation`), only `src/services/quota.ts` changes.
3. **Embedded launch HMAC** (used only to add the shop to `frame-ancestors`) follows the OAuth query
   HMAC scheme. If it can't be verified, the CSP still allows `https://admin.shopify.com`.
4. **Months are calendar months in UTC**, not the merchant's billing cycle.
5. **`write_app_proxy`** is requested in the generated TOML (the docs require it for app proxies);
   keep config `scopes` limited to what the backend itself needs.
6. GDPR: assumes the apps hosted here keep no customer-level data in this backend. If one does,
   extend `executeGdprRequest` in `src/services/gdpr.ts`.
7. Polaris web components: the front loads `polaris-2.js` (Polaris 2.0, stable since 2026-10);
   switch to `polaris.js` for 1.x.
