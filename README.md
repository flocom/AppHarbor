# Shopify App Host

**One Docker stack that serves the backend of N public Shopify apps (App Store). Each app is one
config file. Adding an app requires no code change.**

[![Download ZIP](https://img.shields.io/badge/download-ZIP-2ea44f?style=for-the-badge)](https://github.com/flocom/AppHarbor/archive/refs/heads/claude/gracious-knuth-8hymwv.zip)
[![Download tar.gz](https://img.shields.io/badge/download-tar.gz-2ea44f?style=for-the-badge)](https://github.com/flocom/AppHarbor/archive/refs/heads/claude/gracious-knuth-8hymwv.tar.gz)
[![Releases](https://img.shields.io/github/v/release/flocom/AppHarbor?label=release&style=for-the-badge)](https://github.com/flocom/AppHarbor/releases)

- Token exchange with **expiring offline tokens** + refresh-token rotation, encrypted at rest (AES-256-GCM, key ring)
- Webhooks (HMAC, dedup on `X-Shopify-Event-Id`, 200-fast + background processing + retries), the 3 GDPR compliance topics
- App proxy (signature verified) with batched usage ingestion into Redis, per-shop rate limits
- **Shopify App Pricing** — zero billing code: the active subscription is read and cached, plans map to limits
- Quota worker: Redis → Postgres consolidation, hourly enforcement through an **app-owned `$app` shop metafield** read by your theme extension / Function, monthly reset, GDPR purges with audit log
- Runs on Oracle Cloud ARM64 behind Cloudflare Tunnel, capped by a **systemd slice expressed as a percentage of the machine**
- **Zero-downtime automatic updates**: CI tests, signs (cosign keyless) and publishes a multi-arch image to GHCR, a systemd timer verifies and rolls it out blue/green behind Caddy, with automatic rollback; the platform services (PostgreSQL minor, Redis, HAProxy, etcd, Caddy, cloudflared) are kept up to date one container at a time, and the console can trigger an update at any time
- **High availability on one VM**: PostgreSQL 16 with Patroni (2 nodes + etcd, automatic failover, synchronous replication), Redis 7 with 2 nodes + 3 Sentinels, HAProxy in front of both, two Caddy proxies and two cloudflared connectors; resilient database / Redis clients ride out failovers
- **Backups**: daily encrypted pgBackRest backups with point-in-time recovery, optional off-site copy to S3, a scripted restore test and disaster restore; tested PostgreSQL major upgrade path with automatic rollback

---

## Contents

1. [Quick start](#quick-start)
2. [Architecture](#architecture)
3. [High availability](#high-availability)
4. [Adding an app, step by step](#adding-an-app-step-by-step)
5. [App config reference](#app-config-reference)
6. [HTTP routes](#http-routes)
7. [Billing, quotas and the blocking metafield](#billing-quotas-and-the-blocking-metafield)
8. [Deploying on Oracle Cloud + Cloudflare Tunnel](#deploying-on-oracle-cloud--cloudflare-tunnel)
9. [Migrating from the single-node layout](#migrating-from-the-single-node-layout)
10. [Automatic updates (zero downtime)](#automatic-updates-zero-downtime)
11. [Resource caps](#resource-caps)
12. [Backups and restore](#backups-and-restore)
13. [PostgreSQL major upgrades](#postgresql-major-upgrades)
14. [Platform integration (deployer, console)](#platform-integration-deployer-console)
15. [Key rotation](#key-rotation)
16. [Security model](#security-model)
17. [Development and tests](#development-and-tests)
18. [Troubleshooting](#troubleshooting)
19. [Assumptions and Shopify doc uncertainties](#assumptions-and-shopify-doc-uncertainties)

---

## Quick start

```bash
git clone https://github.com/flocom/AppHarbor.git shopify-app-host && cd shopify-app-host
```

Or without git:

```bash
curl -L https://github.com/flocom/AppHarbor/archive/refs/heads/claude/gracious-knuth-8hymwv.tar.gz | tar xz && cd AppHarbor-*
```

```bash
cp .env.example .env && chmod 600 .env    # fill in passwords, TOKEN_ENCRYPTION_KEYS, tunnel token, app secrets
```

Every `change-me` value must be replaced by its own random value (one per line):

```bash
for k in POSTGRES_PASSWORD REDIS_PASSWORD PG_SUPERUSER_PASSWORD PG_REPLICATION_PASSWORD PG_REWIND_PASSWORD PATRONI_API_PASSWORD PG_PLATFORM_ADMIN_PASSWORD REDIS_MONITOR_PASSWORD SENTINEL_PASSWORD BACKUP_CIPHER_PASS; do sed -i "s|^$k=.*|$k=$(openssl rand -hex 32)|" .env; done
```

```bash
sudo scripts/install-slice.sh             # systemd slice: MemoryHigh 35%, MemoryMax 40%, CPUQuota 50%
```

```bash
docker compose pull --ignore-buildable && docker compose build pg-1 && docker compose up -d --wait   # app image built by CI (ghcr.io/flocom/appharbor:latest)
```

Or build the app image from your checkout instead of pulling it (same image name, see `APP_IMAGE`):

```bash
docker compose build && docker compose up -d --wait
```

The PostgreSQL image (`apphost-patroni:16`: the official `postgres:16-bookworm`, digest-pinned,
plus Patroni and pgBackRest) is always built locally from `docker/patroni/`.

```bash
docker compose ps && docker compose logs -f app-host-blue app-host-green
```

```bash
sudo scripts/install-autoupdate.sh        # automatic updates, console job runner, daily backups (systemd timers)
```

---

## Architecture

```
                 Shopify admin (App Bridge iframe)    Storefront (theme extension)       Shopify platform
                          │  session token                 │ /apps/<subpath>/usage        │ webhooks
                          ▼                                ▼ (app proxy, signed)          ▼ (HMAC)
   Internet ──► Cloudflare edge ──► cloudflared-1 + cloudflared-2 (one tunnel, 2 connectors, no open port)
                                            │
                                            ▼
                        proxy / proxy-2 (Caddy :8080, alias `proxy`, health checks + retries)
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
          PostgreSQL 16 via pg:5432 (Patroni HA)    Redis 7 via redis:6379 (Sentinel HA)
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

See [High availability](#high-availability) for what sits behind `pg:5432` and `redis:6379`.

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

## High availability

Everything runs on one VM (one failure domain): HA here protects against a crashed or killed
process, a container or database bug, and makes updates and restarts invisible. It does not
protect against losing the VM itself (that is what backups and the off-site copy are for).

```
 app-host-blue/green, worker, deployer, console, deployed apps (networks: platform / per-app)
        │ postgres://…@pg:5432          │ postgres://…@pg-replica:5433 (read-only)   │ redis://…@redis:6379
        ▼                               ▼                                            ▼
 ┌──────────── haproxy-1 ═══ haproxy-2 (same aliases pg, pg-replica, redis; clients use either) ────────────┐
 │ :5432 → the Patroni leader (GET /primary)   :5433 → a healthy replica   :6379 → the Redis master        │
 │ :6381 / :6382 → redis-1 / redis-2 directly (REDIS_NODES, for per-node ACL management)                  │
 └──────┬─────────────────────────┬──────────────────────────────────┬──────────────────┬───────────────┘
        ▼                         ▼                                  ▼                  ▼
   pg-1 (Patroni) ◄─ streaming ─► pg-2 (Patroni)               redis-1 ◄─ replication ─► redis-2
        │   synchronous replication, pg_rewind                      ▲  sentinel-1 / -2 / -3 (quorum 2)
        ▼                                                           │  elect the master, fail over
   etcd (leader key, cluster config; failsafe mode keeps the leader if etcd is briefly gone)
   pgbackrest volume: encrypted WAL archive + backups (both nodes, PITR)
```

**PostgreSQL** — two Patroni nodes (`pg-1`, `pg-2`) on the official `postgres:16-bookworm` image,
etcd as the DCS. The leader takes writes; the replica streams from it in **synchronous** mode
(`synchronous_mode: on`, not strict: a commit waits for the replica while it is healthy, and
writes continue alone if it is down). Leader TTL 20 s; `pg_rewind` brings a failed leader back as
a replica; `failsafe_mode` keeps the leader running through a short etcd outage. Clients never
address a node: HAProxy checks Patroni's REST API every second and routes `pg:5432` to the leader
only and `pg-replica:5433` to a healthy replica (falling back to the leader).

**Redis** — `redis-1` and `redis-2` (AOF + RDB, `noeviction`) with three Sentinels (quorum 2).
HAProxy routes `redis:6379` to the node that reports `role:master`. A returning old master always
starts as a replica (its entrypoint asks the Sentinels first), so there are never two writable
masters. Users and passwords live in an ACL file on each node's volume.

**Applications** — the pool (`src/db/client.ts`, `src/db/retry.ts`) retries new connections and
the statements a failover interrupts, for `PG_RETRY_WINDOW_MS` (30 s) with jittered backoff: a
statement the server reports as not executed (`57P01`, `57P03`, `25006` read-only, `08001`...) is
re-run on a fresh connection; one whose connection died mid-flight only when it is idempotent
(reads, `ON CONFLICT` upserts); nothing inside a transaction except `BEGIN`. ioredis reconnects on
its own and on `READONLY` replies. `/readyz` fails while the database is unreachable; `/healthz`
(used by Caddy for routing) stays up so requests that do not need the database keep being served.

**Edge** — `proxy` + `proxy-2` (Caddy, alias `proxy`, one is enough to serve) and `cloudflared-1`

- `cloudflared-2` (two connectors of the same tunnel: Cloudflare spreads requests over both and
  stops using one that disconnects).

**Measured** on the reference setup (docker, 150 requests/s through Caddy to the app, mix of
`/healthz`, `/readyz` and a webhook that writes to PostgreSQL):

| Event                                                              | Failed requests | Notes                          |
| ------------------------------------------------------------------ | --------------- | ------------------------------ |
| Planned switchover (`patronictl switchover`)                       | 0 / 5 361       | p99 1.0 s during the switch    |
| `kill -9` of the PostgreSQL leader container                       | 0 / 6 330       | longest request 18.8 s (retry) |
| Redis master killed, Sentinel failover                             | 0 / 3 653       |                                |
| Rolling update of etcd, HAProxy, Redis, PostgreSQL 16 minor, Caddy | 0 / 34 482      | p99 16 ms, max 1.6 s           |
| Rolling update of app-host blue/green + worker                     | 0 / 9 943       | max 86 ms                      |
| Failed update (broken HAProxy image) rolled back automatically     | 0 / 11 301      |                                |

**Day to day**

```bash
docker compose exec pg-1 patronictl list                       # leader, replica, lag, timeline
```

```bash
docker compose exec pg-1 patronictl switchover --force          # planned leader change (zero downtime)
```

```bash
docker compose exec sentinel-1 redis-cli -p 26379 sentinel masters
```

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
   multi-arch (`node:22-bookworm-slim`, `postgres:16-bookworm`, `redis:7-alpine`, `haproxy:3.2-alpine`,
   `quay.io/coreos/etcd`, `caddy:2-alpine`, `cloudflare/cloudflared`) and pinned by digest.
   Recommended: `sudo sysctl -w vm.overcommit_memory=1` (persist it in `/etc/sysctl.d/`) for Redis.
2. **No open port.** Keep the Oracle security list / iptables closed for HTTP(S); the compose file
   publishes no port.
3. **Cloudflare Tunnel**: Zero Trust → Networks → Tunnels → Create tunnel (cloudflared) → copy the
   token into `CLOUDFLARE_TUNNEL_TOKEN`. Add a public hostname `apps.example.com` → service
   `http://proxy:8080` (the Caddy proxy in front of the two app-host colours). Set
   `PUBLIC_URL=https://apps.example.com`.
4. `sudo scripts/install-slice.sh`, then the commands of the [Quick start](#quick-start). Patroni
   bootstraps the cluster on first start (roles `apphost`, `platform_admin`, group role
   `appharbor_apps`, the pgBackRest stanza); the app-host applies SQL migrations at boot
   (advisory lock); the worker waits for it to be healthy.
5. Check: `curl https://apps.example.com/readyz` and `docker compose exec pg-1 patronictl list`.
6. `sudo scripts/install-autoupdate.sh`: automatic updates, the console's job runner and the
   daily backup (next sections). Then take the first backup and test it:
   `sudo scripts/pg-backup.sh backup && sudo scripts/pg-backup.sh restore-test`.

An existing deployment of the single-node layout (services `postgres` and `redis`) is converted
with one command: see the next section.

---

## Migrating from the single-node layout

Deployments made before the HA layout run one `postgres` and one `redis` container.
`scripts/migrate-to-ha.sh` converts them once, and can convert back. The old PostgreSQL volume
(`<project>_pgdata`) is **never modified or deleted** by the migration.

1. Pull this version (`git pull`), add the new secrets to `.env` (`PG_SUPERUSER_PASSWORD`,
   `PG_REPLICATION_PASSWORD`, `PG_REWIND_PASSWORD`, `PATRONI_API_PASSWORD`,
   `PG_PLATFORM_ADMIN_PASSWORD`, `REDIS_MONITOR_PASSWORD`, `SENTINEL_PASSWORD`,
   `BACKUP_CIPHER_PASS`; see `.env.example`), and check:

   ```bash
   sudo scripts/migrate-to-ha.sh --check
   ```

2. Migrate (**downtime**, see below):

   ```bash
   sudo scripts/migrate-to-ha.sh --yes
   ```

   It pulls/builds the new images first (no downtime yet), stops the app writers, dumps every
   database (with row counts) into `.update-state/migrate-<timestamp>/` (mode 0700), removes the
   old `postgres` / `redis` containers (volumes kept), starts etcd, Patroni, Redis + Sentinels and
   HAProxy (`redis-1` reuses the old `redisdata` volume: Redis data carries over as is), restores
   the dump (the old superuser owner `apphost` becomes a normal role; per-app roles keep their
   password but never superuser), compares the row counts table by table, starts the whole stack
   on the new layout, retires the single `cloudflared` once `cloudflared-1/2` are healthy, and takes
   the first full backup. A failure before the restore is verified restarts the old containers on
   their untouched volumes.

3. Install the new timers: `sudo scripts/install-autoupdate.sh`.

**Downtime**, measured with a 38 MB database at 100 requests/s: the script took 64 s, requests
failed for ~27–30 s (between "stopping the app writers" and the restarted app-hosts being
healthy). It grows with the dump/restore time (about 1 min per GB on the reference VM).

**Rollback** (also with downtime, ~20 s in the same test; nothing written since the migration is
lost: the HA database is dumped and restored into the old container):

```bash
sudo scripts/migrate-to-ha.sh --rollback --yes
```

It dumps the HA database, makes `redis-1` (the old Redis volume) the master, stops the HA
services (their volumes are kept), brings back `postgres` and `redis` from the last git commit
whose `docker-compose.yml` had them, restores the dump into the old `postgres` and starts
everything. Then check out a release with the single-node `docker-compose.yml`, or the next update
will expect the HA layout. To migrate again later, first remove the HA volumes listed by
`--check` (`docker volume rm <project>_pg-1-data ...`).

`scripts/auto-update.sh` refuses to update a stack that still runs the single-node layout and
logs that the migration is needed.

---

## Automatic updates (zero downtime)

The stack updates itself when a new version lands on GitHub, without interrupting traffic.

```
git push ──► GitHub Actions (.github/workflows/ci.yml)
               lint, format, typecheck, unit + integration tests (Postgres 16 / Redis 7)
               └─ tests pass ──► docker buildx linux/arm64 + linux/amd64 ──► ghcr.io/<owner>/appharbor
                                  tags: latest (default branch), <branch>, sha-<short>, v* semver
                                  cosign keyless signature (GitHub OIDC identity of ci.yml)

server: apphost-autoupdate.timer (every 5 min) ──► scripts/auto-update.sh
  1. git pull --ff-only (compose file / Caddyfile updates)  +  docker pull $APP_IMAGE
     + cosign verify: identity https://github.com/<owner>/AppHarbor/.github/workflows/ci.yml@refs/heads/main,
       issuer https://token.actions.githubusercontent.com (UPDATE_VERIFY_SIGNATURE=1, the default);
       an unsigned image or a wrong identity is refused and marked bad
  2. nothing new? "up to date"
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

   It installs `cosign` (pinned, arm64/amd64) and three hardened systemd units:
   `apphost-autoupdate.timer` (updates), `apphost-jobs.timer` (console jobs, every ~15 s) and
   `apphost-backup.timer` (daily backup, `--backup-at 03:17` by default).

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
sudo scripts/install-autoupdate.sh --status         # timers, last runs, last log lines
```

```bash
sudo scripts/auto-update.sh --check-only            # look for updates of every component, change nothing
```

```bash
sudo scripts/auto-update.sh --components redis,haproxy   # update only these components now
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

**Platform services** (same run, after the app tier; `UPDATE_PLATFORM=1`). Each third-party
image is pinned as `repo:tag@sha256:digest`; the updater looks for a newer digest of the same
floating tag (or a newer patch release for etcd / a newer cloudflared release), pulls it (with a
fallback mirror when Docker Hub rate-limits), records the new pin in a managed block at the end of
`.env`, and rolls it out one container at a time:

| Component     | Tracks                         | Rollout                                                                   |
| ------------- | ------------------------------ | ------------------------------------------------------------------------- |
| `postgres`    | `postgres:16-bookworm` (minor) | rebuild `apphost-patroni`, replica first, switchover, then the old leader |
| `redis`       | `redis:7-alpine`               | replica, Sentinel failover, old master, then the Sentinels one by one     |
| `haproxy`     | `haproxy:3.2-alpine`           | `haproxy-1`, wait healthy, `haproxy-2`                                    |
| `etcd`        | same minor, newest patch       | recreated in place (Patroni failsafe mode rides it out)                   |
| `proxy`       | `caddy:2-alpine`               | `proxy`, wait healthy, `proxy-2`                                          |
| `cloudflared` | newest release                 | `cloudflared-1`, wait connected, `cloudflared-2`                          |

A component that does not come back healthy is rolled back to its previous pin and the new digest
is marked bad. **The PostgreSQL major version is never changed automatically** (16 stays 16, see
[PostgreSQL major upgrades](#postgresql-major-upgrades)). A pin you set yourself outside the
managed block is respected: that component is only reported.

**From the console** (manual update at any time). The console inserts a `platform_jobs` row; the
host job runner (`apphost-jobs.timer`, every ~15 s, sharing the updater's lock) claims it with
`FOR UPDATE SKIP LOCKED` and runs it:

| Job kind                    | Payload                                       | Does                                     |
| --------------------------- | --------------------------------------------- | ---------------------------------------- |
| `platform_update`           | `{check_only?, components?, override_pause?}` | check, or update the listed components   |
| `platform_backup`           | `{}`                                          | `scripts/pg-backup.sh backup`            |
| `platform_pg_major_upgrade` | `{target_major: "17"}`                        | `scripts/pg-major-upgrade.sh` (downtime) |

`components` is a subset of `app-host`, `worker`, `deployer`, `console`, `proxy`, `postgres`,
`redis`, `haproxy`, `etcd`, `cloudflared` (default: all). While updates are paused
(`.update-state/paused`) a job is refused unless it has `override_pause: true`. Progress is
published in `platform_status`: the `updater` row
(`{state: idle|checking|updating|rolling_back|paused, job_id, step, started_at, finished_at,
last_result, log_tail}`, log redacted) and one row per component
(`{current_version, current_digest, available_version, available_digest, update_available,
last_checked_at, health}`); the job ends `done` or `failed` with a `result` object per component
(`updated`, `up-to-date`, `update-available`, `failed-rolled-back`, `skipped-bad`, `check-failed`,
`not-deployed`, `failed`). Secrets never reach the job's argv, logs or results.

**Limits**

- A change to `docker/caddy/Caddyfile` alone is applied with a graceful `caddy reload` (no gap);
  a change to a proxy's compose definition recreates `proxy` then `proxy-2`.
- Rollback covers the image. A bad `.env` or compose change with the same image is not reverted
  (the script stops and logs it).
- The proxy must be running for the rolling update to be seamless; a request that waits more than
  `lb_try_duration` (15 s) for a healthy colour gets a 502.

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

PostgreSQL is backed up by **pgBackRest** from inside the cluster (`scripts/pg-backup.sh`):

- continuous WAL archiving from the leader (`archive_timeout` 5 min) + a daily backup
  (`apphost-backup.timer`, 03:17 by default): **full** on `BACKUP_FULL_DAY` (Sunday) or when none
  exists, **differential** otherwise. `BACKUP_RETENTION_FULL` full backups are kept (default 2) and
  older backups and WAL are expired automatically. Point-in-time recovery to any moment covered;
- the repository (volume `<project>_pgbackrest`) is **encrypted** (aes-256-cbc, passphrase
  `BACKUP_CIPHER_PASS`) and compressed (zstd). **Keep a copy of `BACKUP_CIPHER_PASS` and
  `TOKEN_ENCRYPTION_KEYS` off the host**: without them the backups / stored tokens are unreadable;
- optional **off-site copy**: set `BACKUP_S3_*` in `.env` and the encrypted repository is
  synchronised to an S3-compatible bucket after each backup (rclone in a one-shot hardened
  container; the passphrase never leaves the host). Use a key limited to that bucket and turn on
  versioning / object lock (a sync mirrors expirations);
- the console can start a backup (`platform_backup` job); the `backup` row of `platform_status`
  shows the last backup, its size, the oldest restore point, the off-site copy and the last restore
  test.

```bash
sudo scripts/pg-backup.sh backup                  # now (full|diff|incr with --type)
```

```bash
sudo scripts/pg-backup.sh info                    # backups and restore window
```

**Test the backups** (no impact on the running cluster): restores the latest backup and all WAL
into a throwaway container with no network, starts it, dumps every database (reads every row),
checks `schema_migrations` (plus `RESTORE_TEST_SQL` if set), then deletes it.

```bash
sudo scripts/pg-backup.sh restore-test            # or --time '2026-12-08 14:00:00+00'
```

**Disaster restore** (replaces the cluster's data; DOWNTIME while it runs: measured 34 s in total,
~11 s of database unavailability for a 50 MB cluster, the apps reconnected by themselves):

```bash
sudo scripts/pg-backup.sh restore --yes                                    # latest state
```

```bash
sudo scripts/pg-backup.sh restore --time '2026-12-08 14:00:00+00' --yes    # point in time
```

It stops both nodes, clears the cluster state in etcd, restores into `pg-1`'s volume (the
previous data directory is kept as `pg16.before-restore-<timestamp>`), starts `pg-1` as the
leader, rebuilds `pg-2` from it and takes a new full backup (new timeline).

**Restore on a new VM**: install the stack (same `.env`, including `BACKUP_CIPHER_PASS`), copy the
repository into the `pgbackrest` volume (or `rclone sync` it back from S3), `docker compose up -d`,
then `scripts/pg-backup.sh restore --yes`.

**Also back up** (host backup system): `.env` (all secrets) and `apps/`. Redis holds usage
counters (AOF + RDB on both nodes); they are consolidated into PostgreSQL every 15 minutes, so at
worst ~15 minutes of counts depend on Redis. The `budget` volume is regenerated and needs no
backup.
---

## PostgreSQL major upgrades

Never automatic. Started by hand or from the console (`platform_pg_major_upgrade` job with
`{"target_major": "17"}`):

```bash
sudo scripts/pg-major-upgrade.sh --to 17 --yes
```

1. full backup of the current cluster (abort if it fails);
2. build `apphost-patroni:17` on `postgres:17-bookworm` (digest-pinned);
3. cluster read-only, client sessions ended (**downtime for writes starts**);
4. logical dump of roles (with password hashes) and every database, exact row counts recorded;
5. both nodes stopped, `PG_MAJOR=17` written to `.env` (copy kept as `.env.before-pg17`), `pg-1`
   bootstraps a new cluster in a `pg17` data directory next to the untouched `pg16`, refusing
   client connections;
6. restore, row counts compared table by table, `ANALYZE`;
7. `pg-1` opened to clients, `pg-2` rebuilt as a synchronous replica, first full backup of the new
   stanza (`apphost-pg17`).

Any failure rolls back automatically: the old nodes start again on their untouched `pg16`
directories and the cluster is made writable. The old data, its backups and the dump are kept
until `sudo scripts/pg-major-upgrade.sh --cleanup-old 16 --yes`.

**Downtime: yes.** Measured 16 → 17 with a 50 MB database at 150 requests/s: 62 s in total,
requests needing the database failed for ~8 s (reads keep working until step 4; `/healthz` and
everything that does not touch the database were unaffected). It grows with the database size
(about 1 min per GB on the reference VM). A failure injected at the dump step rolled back with no
failed request.

---

## Platform integration (deployer, console)

For services that join the stack (the deployer and the console) and the apps they deploy:

| What                         | Value                                                                                         |
| ---------------------------- | --------------------------------------------------------------------------------------------- |
| PostgreSQL primary           | `pg:5432` (HAProxy). `DATABASE_URL=postgres://<user>:<pw>@pg:5432/<db>`                       |
| PostgreSQL read-only replica | `pg-replica:5433`                                                                             |
| Redis master                 | `redis:6379`. `REDIS_URL=redis://:${REDIS_PASSWORD}@redis:6379/0`                             |
| Redis nodes (ACL management) | `REDIS_NODES=redis:6381,redis:6382` (each node directly, through HAProxy)                     |
| Networks                     | join `<project>_platform` (where HAProxy publishes the aliases `pg`, `pg-replica`, `redis`)   |
| Per-app networks             | attach `haproxy-1` / `haproxy-2`: they carry the label `appharbor.attach-aliases: 'pg,redis'` |
| Budget                       | `/run/budget/budget.env` (volume `budget`): `APPS_MEM_BUDGET_MB`, `REDIS_NODES`, `PG_*` facts |

**Per-app databases.** The role `platform_admin` (LOGIN CREATEDB CREATEROLE, not superuser,
password `PG_PLATFORM_ADMIN_PASSWORD`) holds the NOLOGIN group role `appharbor_apps` WITH ADMIN
OPTION. Create each app's role `IN ROLE appharbor_apps` and its database owned by it. `pg_hba`
lets a member of `appharbor_apps` connect **only to the database of the same name**
(`host sameuser +appharbor_apps all scram-sha-256`, then `reject`), before the generic rules.

**Per-app Redis users.** Use the default user (`REDIS_PASSWORD`, full rights) on **every** node of
`REDIS_NODES`: `ACL SETUSER app_<slug> ...` then `ACL SAVE` (ACLs are not replicated). They are
persisted in `/data/users.acl` on each node's volume and survive restarts and failovers; a node
that was down when a user was created copies the missing users from its peer when it starts.

**Updates.** `DEPLOYER_SERVICES` (marked block at the top of `scripts/auto-update.sh`) lists the
services of the `deployer` component; services on `APP_IMAGE` roll with the app tier, the others
are pulled and recreated one at a time, with rollback to the previous image if unhealthy.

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

**PostgreSQL / Redis passwords**: change the role's password on the leader
(`docker compose exec -u postgres pg-1 psql -h /var/run/postgresql -c "ALTER ROLE apphost PASSWORD '...'"`)
or the Redis user on both nodes (`ACL SETUSER` + `ACL SAVE`), update `.env`, then
`scripts/auto-update.sh --force` (rolling restart of the clients). Patroni's internal passwords
(`PG_SUPERUSER_PASSWORD`, `PG_REPLICATION_PASSWORD`, `PG_REWIND_PASSWORD`) are applied by Patroni
on restart: change them in `.env` and recreate `pg-2`, switch over, then recreate `pg-1`.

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
- Containers: no published ports; data services on internal-only networks (`backend`, `data`,
  `dcs`, `platform`; only cloudflared on `edge` and the off-site copy reach the internet);
  read-only root FS where the software allows it, all capabilities dropped, `no-new-privileges`,
  non-root users; third-party images pinned by digest. Caddy's admin
  API listens on the proxy container's own loopback only (used for graceful reloads).
- Least privilege in the databases: the app uses `apphost` (owner of its database only); the
  deployer uses `platform_admin` (no superuser); deployed apps can only reach their own database
  and their own Redis keys; HAProxy checks Redis with a user that may only run `PING` / `INFO`.
- Updates: the app image must carry a cosign signature from this repository's CI workflow;
  scripts never put a secret in argv or logs (log lines are redacted before they reach the
  journal or the console), backups are encrypted before they leave the database container.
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
| Database errors after a crash   | `docker compose exec pg-1 patronictl list` (one Leader, one Sync Standby?); `docker compose logs pg-1 pg-2 haproxy-1`                                                |
| Redis writes refused `READONLY` | a client talks to a replica directly: use `redis:6379`; `docker compose exec sentinel-1 redis-cli -p 26379 sentinel get-master-addr-by-name apphost`                 |
| Backup failed                   | `sudo scripts/pg-backup.sh info`; `journalctl -u apphost-backup`; WAL archiving errors in `docker compose logs pg-1 pg-2 \| grep archive`                            |
| Console update job stays queued | `systemctl status apphost-jobs.timer`; `journalctl -u apphost-jobs`; paused updates refuse jobs without `override_pause`                                             |
| "single-node layout" warning    | the stack still runs `postgres` / `redis`: run `scripts/migrate-to-ha.sh` ([migration](#migrating-from-the-single-node-layout))                                      |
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
