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
- **Zero-downtime automatic updates**: CI tests, signs (cosign keyless) and publishes a multi-arch image to GHCR, a systemd timer verifies and rolls it out blue/green behind Caddy, with automatic rollback; the platform services (PostgreSQL minor, Redis, HAProxy, etcd, Caddy, cloudflared) are kept up to date one container at a time, and the console can trigger an update at any time
- **High availability on one VM**: PostgreSQL 16 with Patroni (2 nodes + etcd, automatic failover, synchronous replication), Redis 7 with 2 nodes + 3 Sentinels, HAProxy in front of both, two Caddy proxies and two cloudflared connectors; resilient database / Redis clients ride out failovers
- **Backups**: daily encrypted pgBackRest backups with point-in-time recovery, optional off-site copy to S3, a scripted restore test and disaster restore; tested PostgreSQL major upgrade path with automatic rollback

---

## Contents

1. [Quick start](#quick-start)
2. [Architecture](#architecture)
3. [First-time setup (checklist)](#first-time-setup-checklist)
4. [High availability](#high-availability)
5. [Adding an app, step by step](#adding-an-app-step-by-step)
6. [App config reference](#app-config-reference)
7. [HTTP routes](#http-routes)
8. [Billing, quotas and the blocking metafield](#billing-quotas-and-the-blocking-metafield)
9. [Deploying on Oracle Cloud + Cloudflare Tunnel](#deploying-on-oracle-cloud--cloudflare-tunnel)
10. [Migrating from the single-node layout](#migrating-from-the-single-node-layout)
11. [Automatic updates (zero downtime)](#automatic-updates-zero-downtime)
12. [Admin console](#admin-console)
13. [Control from claude.ai (MCP)](#control-from-claudeai-mcp)
14. [Deploying your Shopify apps (Netlify-like)](#deploying-your-shopify-apps-netlify-like)
15. [Resource caps](#resource-caps)
16. [Backups and restore](#backups-and-restore)
17. [PostgreSQL major upgrades](#postgresql-major-upgrades)
18. [Platform integration (deployer, console)](#platform-integration-deployer-console)
19. [Key rotation](#key-rotation)
20. [Security model](#security-model)
21. [Development and tests](#development-and-tests)
22. [Troubleshooting](#troubleshooting)
23. [Assumptions and Shopify doc uncertainties](#assumptions-and-shopify-doc-uncertainties)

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
scripts/init-env.sh --domain example.com  # creates .env (0600), every secret, and the hostnames below; never overwrites
```

One domain is all it takes (a dedicated one, or one whose other names are explicit DNS records):

| Address                       | What                                             |
| ----------------------------- | ------------------------------------------------ |
| `https://<slug>.example.com`  | each app you deploy (slug chosen in the console) |
| `https://hub.example.com`     | the app-host (`PUBLIC_URL`)                      |
| `https://console.example.com` | the admin console (`CONSOLE_HOSTNAME`)           |

Everything sits one level under the domain, so Cloudflare needs **one** tunnel public hostname
(`*.example.com` → `http://proxy:8080`) and **one** wildcard DNS record, all covered by the free
certificate. Then edit `.env` for what only you know: `CLOUDFLARE_TUNNEL_TOKEN`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` and the per-app client secrets
(the script lists what is left). Copy `TOKEN_ENCRYPTION_KEYS`, `BACKUP_CIPHER_PASS` (and ideally
the whole `.env`) to a password manager **off the host**: without them neither the stored tokens
nor the backups can be recovered.

```bash
sudo scripts/install-slice.sh             # systemd slice: MemoryHigh 35%, MemoryMax 40%, CPUQuota 50%
```

```bash
docker compose pull --ignore-buildable && docker compose pull budget && docker compose build pg-1 etcd && docker compose up -d --wait   # app image built by CI (ghcr.io/flocom/appharbor:latest)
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
sudo scripts/install-autoupdate.sh        # updates, console job runner, daily backups, app-pool firewall, DOCKER_GID
```

The Cloudflare, console and GitHub steps are in the ordered
[First-time setup checklist](#first-time-setup-checklist).

---

## Architecture

Every service of `docker-compose.yml` (no published port: the only way in is the Cloudflare
Tunnel; `[name]` = Docker network, `internal` ones have no route to the internet):

```
 Internet ─► Cloudflare edge (Access protects CONSOLE_HOSTNAME)
                 │ one tunnel, two connectors
         cloudflared-1   cloudflared-2                                        [edge]
                 │ http://proxy:8080  (Docker DNS alias `proxy` = both Caddy instances)
         ┌───────┴────────┐
       proxy           proxy-2      Caddy, same Caddyfile, admin API on a unix socket each
         │  Host = PUBLIC_URL host ────────► app-host-blue / app-host-green :3000  [edge]
         │  Host = CONSOLE_HOSTNAME ───────► console :3100                        [edge]
         │  Host = <slug>.PLATFORM_BASE_DOMAIN ► appharbor-app-<slug>-<colour>  [appnet-<slug>]
         │  anything else: 404; requests coming FROM the app pool: aborted
         │
 app-host-blue/green, worker, console, deployer ──[platform, internal]──┐
 deployed app <slug> ──[appnet-<slug>, one per app]── (only if it asked) ┤
                                                                        ▼
                          haproxy-1 ═══ haproxy-2   aliases pg (:5432 primary, :5433 replica),
                                │                   pg-replica, redis (:6379 master, :6381/:6382 nodes)
                                │ [backend, internal]
        pg-1 ◄═ Patroni ═► pg-2        redis-1 ◄═══► redis-2      sentinel-1/2/3
          └──────[dcs, internal]──── etcd
 budget (one-shot) ─► budget.env (heaps, connection pools, APPS_MEM_BUDGET_MB, REDIS_NODES)
 deployer ──[deployer-egress]──► api.github.com          deployer ─► caddy-admin sockets (both proxies)
 deployer ─(unix socket)─► docker-guard (no network) ─► /var/run/docker.sock (filtered API)
 host: systemd timers apphost-autoupdate / apphost-jobs / apphost-backup (scripts/auto-update.sh,
       scripts/pg-backup.sh) and appharbor-host-security (app pool firewall)
```

Inside the app-host (built-in apps) and the worker:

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

## First-time setup (checklist)

Do these once, in this order. Everything else (secrets, `DOCKER_GID`, `pg_hba.conf` rules, the
app-pool firewall, the per-app database and Redis users) is automatic.

1. **Host.** A linux/arm64 or amd64 VM with Docker Engine + the compose plugin (see
   [Deploying on Oracle Cloud](#deploying-on-oracle-cloud--cloudflare-tunnel)), the checkout, then
   `sudo scripts/install-slice.sh`.
2. **`.env`.** `scripts/init-env.sh --domain example.com` (sets `PLATFORM_BASE_DOMAIN`,
   `PUBLIC_URL=https://hub.example.com` and `CONSOLE_HOSTNAME=console.example.com`), then fill in
   the per-app client secrets. Back up `TOKEN_ENCRYPTION_KEYS`,
   `BACKUP_CIPHER_PASS` and the whole `.env` off the host.
3. **Cloudflare Tunnel.** Zero Trust → Networks → Tunnels → _Create a tunnel_ (cloudflared) → copy
   the token into `CLOUDFLARE_TUNNEL_TOKEN`. With `--domain`, a **single public hostname**
   `*.example.com` → `http://proxy:8080` serves the app-host, the console and every app (the proxy
   routes by `Host`). With hostnames of your own choosing, add one per name, all with the service
   `http://proxy:8080`:

   | Public hostname            | Served by                                            |
   | -------------------------- | ---------------------------------------------------- |
   | the host of `PUBLIC_URL`   | app-host-blue / app-host-green (built-in apps)       |
   | `*.<PLATFORM_BASE_DOMAIN>` | your deployed apps (`<slug>.<PLATFORM_BASE_DOMAIN>`) |
   | `CONSOLE_HOSTNAME`         | the admin console (only behind Access, step 5)       |

   `proxy` is a Docker network alias carried by **both** Caddy instances (`proxy` and `proxy-2`)
   on the `edge` network: Docker's DNS answers it with both addresses, so each cloudflared
   connector spreads its origin connections over the two proxies, and when one proxy is gone its
   address disappears from the answer and new connections go to the other (requests in flight on
   a connection to the stopped proxy fail once; cloudflared keeps origin connections alive, so
   the spread is per connection, not per request). Caddy routes by `Host`.

4. **DNS.** (Or let the platform manage app records through the Cloudflare API: see
   [Automatic DNS](#2b-automatic-dns-with-the-cloudflare-api-optional); the platform hostnames below
   are still set up by hand.) With `--domain`, only the wildcard is needed. Otherwise the dashboard creates the
   records of the `PUBLIC_URL` host and `CONSOLE_HOSTNAME`. Add the wildcard by hand: a **proxied CNAME** `*.<PLATFORM_BASE_DOMAIN>` →
   `<tunnel-id>.cfargotunnel.com`. Records you already have (`www`, `mail`, ...) keep priority over
   the wildcard. TLS ends at Cloudflare (Universal SSL covers one level of wildcard under your
   zone; deeper names such as `*.apps.example.com` need an Advanced certificate).
5. **Cloudflare Access** for the console: Zero Trust → Access → Applications → _Self-hosted_,
   domain `CONSOLE_HOSTNAME`, an _Allow_ policy on named emails, session ≤ 24 h. Put the
   **Application Audience (AUD) Tag** in `CF_ACCESS_AUD` and `<team>.cloudflareaccess.com` in
   `CF_ACCESS_TEAM_DOMAIN`. Never publish the console hostname without it.
6. **Start the stack.** New host: the `docker compose` commands of the [Quick start](#quick-start).
   Existing single-node deployment (services `postgres` / `redis`): `sudo scripts/migrate-to-ha.sh
--check`, then `--yes` instead (see [Migrating](#migrating-from-the-single-node-layout)).
   Check: `curl https://<PUBLIC_URL host>/readyz` and `docker compose exec pg-1 patronictl list`.
7. **Host services.** `sudo scripts/install-autoupdate.sh`: cosign, the update / job runner /
   backup timers, `DOCKER_GID` in `.env` (when missing) and the app-pool firewall
   (`scripts/install-host-security.sh`: apps cannot reach the host or 169.254.169.254; a systemd
   unit re-applies it at boot and after each Docker restart). If the GHCR package is private:
   `sudo docker login ghcr.io` first. Then the first backup and its test:
   `sudo scripts/pg-backup.sh backup && sudo scripts/pg-backup.sh restore-test`.
8. **First console administrator.** Open the printed one-time link (15 minutes, that email only)
   and register a passkey, then a second one (hardware key or another device) from Settings:

   ```bash
   docker compose exec console node dist/console/cli/bootstrap.js --email you@example.com --name "Your Name"
   ```

9. **GitHub token** (for deployed apps): a fine-grained token, _Contents: Read-only_ +
   _Metadata: Read-only_ on the app repositories only, pasted in the console → Settings → GitHub
   token (stored encrypted, never shown again). See [Deploying your Shopify apps](#deploying-your-shopify-apps-netlify-like).
10. **Apps.** Built-in apps: [Adding an app](#adding-an-app-step-by-step). Your own apps: console
    → Apps → _New app_.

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

**Edge** — `proxy` and `proxy-2` (Caddy, network alias `proxy`, one is enough to serve; both load
the same routes, see [First-time setup](#first-time-setup-checklist) step 3), and `cloudflared-1`
and `cloudflared-2` (two connectors of the same tunnel: Cloudflare spreads requests over both and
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
   multi-arch (`node:22-bookworm-slim`, `postgres:16-bookworm`, `redis:7-bookworm` (glibc: Sentinel stays out of TILT when a stopped node's name stops resolving), `haproxy:3.2-alpine`,
   `quay.io/coreos/etcd`, `caddy:2-alpine`, `cloudflare/cloudflared`). The platform images are pinned
   by digest in `docker-compose.yml`; the Node base of the app image follows its tag and is refreshed
   by the weekly CI rebuild.
   Recommended: `sudo sysctl -w vm.overcommit_memory=1` (persist it in `/etc/sysctl.d/`) for Redis.
2. **No open port.** Keep the Oracle security list / iptables closed for HTTP(S); the compose file
   publishes no port.
3. **Cloudflare Tunnel, DNS and Access**: steps 3 to 5 of the
   [First-time setup checklist](#first-time-setup-checklist) (every public hostname →
   `http://proxy:8080`).
4. `sudo scripts/install-slice.sh`, then the commands of the [Quick start](#quick-start). Patroni
   bootstraps the cluster on first start (roles `apphost`, `platform_admin`, group role
   `appharbor_apps`, the pgBackRest stanza); the app-host applies SQL migrations at boot
   (advisory lock); the worker waits for it to be healthy.
5. Check: `curl https://apps.example.com/readyz` and `docker compose exec pg-1 patronictl list`.
6. `sudo scripts/install-autoupdate.sh`: automatic updates, the console's job runner, the
   daily backup and the app-pool firewall (next sections). Then take the first backup and test it:
   `sudo scripts/pg-backup.sh backup && sudo scripts/pg-backup.sh restore-test`.

An existing deployment of the single-node layout (services `postgres` and `redis`) is converted
with one command: see the next section.

---

## Migrating from the single-node layout

Deployments made before the HA layout run one `postgres` and one `redis` container.
`scripts/migrate-to-ha.sh` converts them once, and can convert back. The old PostgreSQL volume
(`<project>_pgdata`) is **never modified or deleted** by the migration.

1. Pull this version (`git pull`), add the new secrets to `.env` with `scripts/init-env.sh`
   (it only fills what is missing: `PG_SUPERUSER_PASSWORD`, `PG_REPLICATION_PASSWORD`,
   `PG_REWIND_PASSWORD`, `PATRONI_API_PASSWORD`, `PG_PLATFORM_ADMIN_PASSWORD`,
   `REDIS_MONITOR_PASSWORD`, `SENTINEL_PASSWORD`, `BACKUP_CIPHER_PASS`), and check:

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
git push / weekly schedule ──► GitHub Actions (.github/workflows/ci.yml)
               lint, format, typecheck, npm audit (prod deps), unit + integration tests (Postgres 16 / Redis 7)
               └─ tests pass ──► docker buildx linux/arm64 + linux/amd64, pushed by digest only
                                  (SBOM + provenance attestations attached)
                                  ──► Trivy: CRITICAL on either architecture blocks the release
                                  ──► cosign keyless signature of the digest (GitHub OIDC identity of ci.yml)
                                  ──► only then the tags move: latest (default branch), <branch>,
                                      sha-<short>, v* semver

server: apphost-autoupdate.timer (every 5 min) ──► scripts/auto-update.sh
  1. git pull --ff-only (compose file / Caddyfile updates)  +  docker pull $APP_IMAGE
     + cosign verify: identity https://github.com/<owner>/AppHarbor/.github/workflows/ci.yml@refs/heads/main,
       issuer https://token.actions.githubusercontent.com (UPDATE_VERIFY_SIGNATURE=1, the default);
       an unsigned image or a wrong identity is refused and marked bad
  2. nothing new? "up to date"
  3. tag the running image <repo>:rollback, re-run the budget container
  4. recreate app-host-blue ── it drains (/healthz 503 to the proxy probe, Caddy routes everything
     to green within ~1s, in-flight requests finish) ── new blue healthy, then /readyz (Postgres +
     Redis reachable) within 30 s ── same for green ── worker
  5. a recreated service not healthy within UPDATE_HEALTH_TIMEOUT, or an app-host whose /readyz
     keeps failing while the other colour is ready ──► it (and anything already updated in this
     run) goes back to the previous image, the new image is marked bad, exit 1 (both colours not
     ready = data layer outage: the image is not blamed)
```

An updater killed in the middle of a run (`systemctl stop`, the unit's timeout, a reboot) can leave
a service stopped, or the temporary `<id>_<name>` container of an interrupted `docker compose`
recreation behind: the next run removes such leftovers and recreates any app service that is not
running, even when it already has the right image.

How it stays up: Caddy (`docker/caddy/Caddyfile`) health-checks both colours every second and
retries a request that cannot reach one colour on the other (`lb_try_duration 15s`). On SIGTERM an
app-host keeps serving for `DRAIN_DELAY_MS` (5 s) while answering 503 to the proxy's probe only,
marks its responses `Connection: close`, then stops accepting connections and lets in-flight
requests finish (`SHUTDOWN_TIMEOUT_MS`, 20 s; `stop_grace_period` is 40 s). Measured on a real
Docker daemon at 200 requests/s during a full blue → green → worker rollout and during a
rolled-back rollout: 0 failed requests.

Every Monday a scheduled CI run refreshes the npm dependencies (`npm update`, limited to releases
published at least 7 days earlier), commits `package.json` / `package-lock.json` to the default
branch when they changed and the tests pass, and rebuilds the image so it picks up the latest
`node:22-bookworm-slim` patches. A CRITICAL vulnerability without a fix can be accepted
temporarily in `.trivyignore`; every entry must carry an `exp:YYYY-MM-DD` date, after which the
scan blocks again.

**One-time setup**

1. Let the server pull the image: make the package public (GitHub → your profile → Packages →
   `appharbor` → Package settings → Change visibility → Public), **or** log in with a personal
   access token that has the `read:packages` scope, as root (the timer runs as root):

   ```bash
   sudo docker login ghcr.io -u <github-user>
   ```

2. Choose what to follow in `.env` (see `.env.example`): `APP_IMAGE=ghcr.io/<owner>/appharbor:latest`
   (default branch). Follow `:latest` or `:main`: images built from another branch or a `v*` tag carry
   a signature with that ref's identity, which `auto-update.sh` refuses by design; `UPDATE_SOURCE=git` instead builds on the server from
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
| `redis`       | `redis:7-bookworm`             | replica, Sentinel failover, old master, then the Sentinels one by one     |
| `haproxy`     | `haproxy:3.2-alpine`           | `haproxy-1`, wait healthy, `haproxy-2`                                    |
| `etcd`        | same minor, newest patch       | recreated in place (Patroni failsafe mode rides it out)                   |
| `proxy`       | `caddy:2-alpine`               | `proxy`, wait healthy, `proxy-2`                                          |
| `cloudflared` | newest release                 | `cloudflared-1`, wait connected, `cloudflared-2`                          |

A component that does not come back healthy is rolled back to its previous pin and the new digest
is marked bad. After a successful rollout the previous image is deleted (unless a container still
uses it): `docker image prune` keeps digest-pinned images, so each update would otherwise leave it
on disk for good. **The PostgreSQL major version is never changed automatically** (16 stays 16, see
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
(`{check_only, components: {<name>: {status, detail}}}` with status `updated`, `up-to-date`,
`update-available`, `failed-rolled-back`, `skipped-bad`, `skipped-manual-pin`, `check-failed`,
`not-deployed` or `failed`; the console shows each of them). Secrets never reach the job's argv,
logs or results.

The app tier rolls in this order: `app-host-blue`, `app-host-green`, `worker`, then
`docker-guard`, `deployer` and `console` (same image). The console is a single instance: it is
unavailable for the few seconds of its recreation (the app-hosts and deployed apps are not
affected). A console or deployer that was **already unhealthy before the run** (not configured
yet, for example) is recreated last, best effort, and never rolls the tier back.

**Limits**

- A change to `docker/caddy/Caddyfile` alone is applied with a graceful `caddy reload` of both
  proxies over their admin sockets (no gap); a change to a proxy's compose definition recreates
  `proxy` then `proxy-2`, each re-attached to the deployed apps' networks before the other one is
  touched.
- Rollback covers the image. A bad `.env` or compose change with the same image is not reverted
  (the script stops and logs it).
- The proxy must be running for the rolling update to be seamless; a request that waits more than
  `lb_try_duration` (15 s) for a healthy colour gets a 502.

---

## Admin console

A web console (service `console`, `src/console/`) to manage the platform from a browser: deployed apps (create from a GitHub repository, deploy, redeploy, restart, logs, environment variables), the built-in apps, platform health, **manual Docker stack updates**, backups, settings and the audit log.

The console **never touches Docker or the host**. It only reads and writes database rows and enqueues `platform_jobs`; the deployer and the host updater (`scripts/auto-update.sh`) do the actual work and report back through `platform_status`.

### Pages

| Page          | What it does                                                                                                                                                                                                                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard     | Alerts (failed deploys, unhealthy or stale components, old backup, GitHub token, **update available**), app counts, components, recent deployments and activity.                                                                                                                                          |
| Apps          | Deployed apps: create from a repository picker, deploy / redeploy / restart, deployments with build logs, live logs, environment variables (secrets encrypted at rest, reveal needs a passkey), settings, typed-confirmation delete; deleted apps that kept their data (slug reserved) with _Purge data_. |
| Built-in apps | Apps served by app-host from `apps/`: shops, plans, usage and quotas.                                                                                                                                                                                                                                     |
| Platform      | **Updates** (see below), components, backups ("Backup now"), PostgreSQL major upgrade (typed confirmation), job queue.                                                                                                                                                                                    |
| Settings      | GitHub token (validated against GitHub, never shown again), Cloudflare DNS (API token, never shown again; enabled domains), my passkeys, my sessions, administrators (invite with a one-time link).                                                                                                       |
| Audit log     | Every state change with actor, IP and time. Secret values never appear.                                                                                                                                                                                                                                   |

### Manual Docker stack updates

The Platform page has an **Updates** section, and the header shows a badge (and the Platform menu entry a counter) when a newer image is available or an update is running:

- **Components table**: for each of app-host, worker, deployer, console, mcp, proxy, postgres, redis, haproxy, etcd and cloudflared, the current version and digest, the available version and digest, health and last check, read from the `platform_status` rows the updater writes.
- **Check for updates** enqueues `platform_update` with `{"check_only": true}`.
- **Update everything now** and the per-component **Update** button enqueue `platform_update` with `{"components": [...]}`. Both need a passkey step-up and a confirmation that explains the zero-downtime rollout and the automatic rollback.
- When the updater is **paused** (for example after repeated failures), the button becomes **Update anyway…**: a second confirmation (checkbox + typing `UPDATE ANYWAY`) sends `override_pause: true` for that run only.
- Buttons are disabled while a `platform_update` job is queued or running, and the server refuses a second one (`409 update_in_progress`).
- **Live progress** (polled every 2.5 s while busy): updater state, current step, elapsed time, the log tail, then the per-component result (updated with the `from → to` versions, up to date, update available, failed and rolled back, skipped because the image failed before, skipped because it is pinned by hand, check failed, not deployed, failed).
- **History** of past update jobs with details. Every trigger is audited (`platform.update_check`, `platform.update`).

### Security model of the console

1. **Cloudflare Access first.** Every request (pages and API) must carry a valid `Cf-Access-Jwt-Assertion` (RS256, keys from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, audience = the application AUD, issuer = the team domain). The email in the token must belong to an enabled console admin. `/healthz` is the only open path.
2. **Then a passkey** (WebAuthn, user verification required, origin and RP ID pinned to `https://CONSOLE_HOSTNAME`, signature counter checked). Sessions live in Postgres as SHA-256 hashes of a random token in a `__Host-console_session` cookie (Secure, HttpOnly, SameSite=Strict); 30 minutes idle, 12 hours maximum.
3. **Step-up**: revealing or changing secrets, deleting an app, the GitHub and Cloudflare tokens, the app domains, inviting admins, applying stack updates and the PostgreSQL major upgrade need a passkey re-authentication within the last 5 minutes.
4. **CSRF**: `Origin` (or `Sec-Fetch-Site: same-origin`) must match, plus `X-Requested-With`, and only JSON bodies are accepted.
5. **Rate limits** per IP and per (email, IP) on authentication, with an exponential lockout after 5 failed passkey attempts.
6. **Headers**: strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`), HSTS, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, COOP/CORP, a restrictive Permissions-Policy and `Cache-Control: no-store` on everything but the hashed assets. No inline script or style; assets carry SRI hashes.
7. **Secrets**: environment variables and the GitHub token are encrypted with AES-256-GCM (`TOKEN_ENCRYPTION_KEYS`, bound to their app and key name). The GitHub token is never sent to the browser. Audit rows and logs carry key names, never values, and log lines are redacted.

### Setup

Steps 3, 5 and 8 of the [First-time setup checklist](#first-time-setup-checklist): the tunnel
hostname `CONSOLE_HOSTNAME` → `http://proxy:8080`, the Access application (`CF_ACCESS_AUD`,
`CF_ACCESS_TEAM_DOMAIN`) and the bootstrap of the first administrator. Further administrators are
invited from Settings. The console gets only what it needs from `.env` (its database and Redis
URLs, `TOKEN_ENCRYPTION_KEYS`, the Access settings): never the PostgreSQL superuser, replication
or `platform_admin` passwords.

### Recovery and degraded modes

- **All passkeys lost, locked out, or the only admin disabled**: from the server shell,
  `docker compose exec console node dist/console/cli/bootstrap.js --email you@example.com`
  issues a new one-time enrollment link for that existing admin and clears its failed-attempt
  lockout; add `--enable` to re-enable a disabled admin. Old passkeys can then be removed from
  Settings. Shell access to the server is the only way in: nothing in the browser can do this.
- **Lockout**: 5 failed passkey attempts lock that email for 30 s, doubling up to 1 hour; the
  counter resets after 15 minutes without failure.
- **Redis unavailable**: pages backed by PostgreSQL keep working; signing in, step-up, live logs
  and enrollment answer `503 service_unavailable` within 2 seconds (fail closed) instead of
  hanging. The per-IP rate limit is skipped meanwhile (Cloudflare Access still applies).
- **Cloudflare certs endpoint slow or down**: the last good Access keys keep being used; they are
  refreshed in the background and refetched at most every 30 s on an unknown key id.
- **Invalid configuration** (e.g. `CF_ACCESS_AUD` empty): the container stays healthy so the rest
  of the stack starts and updates normally, but every request except `/healthz` gets
  `503 console_not_configured`; the reason is in `docker compose logs console`.
- **Sessions**: dead sessions (12 h lifetime, 30 min idle) are deleted hourly; at most 10 per admin.

Local development: `npm run console:dev` with `NODE_ENV=development`, `CONSOLE_DEV_INSECURE_NO_ACCESS=1`, `CONSOLE_DEV_ACCESS_EMAIL=you@example.com` and `CONSOLE_DEV_ORIGIN=http://localhost:3100` (all three are refused when `NODE_ENV=production`), and `npm run build:console-web` for the front-end.

## Control from claude.ai (MCP)

A remote [MCP](https://modelcontextprotocol.io) server (service `mcp`, `src/mcp/`) lets you run the platform from a conversation in claude.ai, Claude Desktop or the Claude mobile apps. Claude can do everything the console can, but **every sensitive action waits for your approval with a passkey in the console** before it runs.

Like the console, the MCP server **never touches Docker or the host**: it reads and writes database rows (role `apphost`) and enqueues `platform_jobs`. It holds no Docker socket and no PostgreSQL superuser, replication or `platform_admin` password.

### How it works

```
claude.ai ──OAuth 2.1 + PKCE──► https://CONSOLE_HOSTNAME/mcp/oauth/…   (Access Bypass: public)
                                   │  /mcp/oauth/authorize redirects to …
                                   ▼
                     https://CONSOLE_HOSTNAME/oauth/authorize   (Access + passkey: consent)

claude.ai ──Bearer token──► https://CONSOLE_HOSTNAME/mcp  ─► tools ─► DB rows / platform_jobs
                                   │ sensitive tool
                                   ▼
                     https://CONSOLE_HOSTNAME/approvals/<id>    (Access + passkey approval, 15 min)
```

The MCP server has **no hostname of its own**: it lives on the console's host, under the `/mcp` prefix. The proxy sends exactly these paths of `CONSOLE_HOSTNAME` to `mcp:3200`, and everything else (including the console's own consent page `/oauth/authorize` and its API `/api/*`) to the console:

| Path                                          | What                                                           |
| --------------------------------------------- | -------------------------------------------------------------- |
| `/mcp`                                        | MCP endpoint (Streamable HTTP); the **connector URL**          |
| `/mcp/oauth/register`                         | Dynamic Client Registration (RFC 7591)                         |
| `/mcp/oauth/authorize`                        | checks the request, then redirects to the console consent page |
| `/mcp/oauth/token`, `/mcp/oauth/revoke`       | tokens, revocation (RFC 7009)                                  |
| `/.well-known/oauth-authorization-server/mcp` | authorization server metadata (RFC 8414, path insertion)       |
| `/.well-known/oauth-protected-resource/mcp`   | protected resource metadata (RFC 9728)                         |

The OAuth issuer and the resource are both `https://CONSOLE_HOSTNAME/mcp` (a path issuer). These are the **only public paths of the console host**: a Cloudflare Access bypass covers them and nothing else (see Setup), and the MCP server authenticates every request itself. The root forms (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`) and the OpenID Connect discovery documents are not served: the MCP specification and the official MCP SDK client look up the path-inserted forms above first (from the `resource_metadata` URL of the `401` challenge, then `/.well-known/oauth-authorization-server/mcp`), which succeed, so they never need the root or OpenID ones.

- **OAuth 2.1 authorization server**: Dynamic Client Registration limited to the allow-listed redirect URIs (by default the claude.ai and claude.com callbacks; loopback redirects only outside production), public clients with PKCE `S256` only, the `resource` parameter (RFC 8707) required to be `https://CONSOLE_HOSTNAME/mcp`, the `iss` response parameter (RFC 9207) and token revocation (RFC 7009).
- **Consent in the console**: `/authorize` sends your browser to the console, which is behind Cloudflare Access and your passkey session. The consent page shows the client, its redirect host and what it will be able to do; approving needs a **fresh passkey assertion bound to that request**.
- **Tokens**: authorization codes are single use and live 60 s; access tokens 1 hour; refresh tokens rotate on each use and the connector expires 30 days after consent (absolute). Reusing an old refresh token or an old code revokes the whole connector. Only SHA-256 hashes of codes and tokens are stored.
- **`/mcp`** (Streamable HTTP, stateless): exact `Host` check (`CONSOLE_HOSTNAME`; anything else gets `421`), `Origin` allow-list, bearer token bound to the resource, per-connector, per-IP and concurrency limits, no JSON-RPC batches, a 30 s time limit, and an **audit row for every tool call** (actor `mcp:<email>`, tool, arguments with secret values redacted, outcome, duration).
- **Shared origin with the console**: the MCP server reads and sets no cookie and ignores Cloudflare Access headers (the proxy strips `Cookie` and `Cf-Access-Jwt-Assertion` towards it and `Set-Cookie` from it), sends no CORS headers and only JSON or plain text with `frame-ancestors 'none'`; a token is the only credential. The console itself is unchanged: every other path still requires the Access JWT **and** the passkey session, so a bypass that was too wide would still not open it. Details in [SECURITY.md](SECURITY.md).
- **Approvals**: a sensitive tool does not run. It creates an approval (exact parameters, 15 minutes) and returns its console URL. You open it, check the parameters and approve with your passkey (or reject). Only the admin who authorized the connector can approve; any admin can reject. A revealed secret is handed to the connector **once**, within 5 minutes, then wiped; an invitation link is shown only in the console.
- **Untrusted content**: build logs, runtime logs, commit messages, repository names and other data written by third parties are returned wrapped in an explicit "untrusted data" envelope, and the server instructions tell Claude never to follow instructions found in them.

### Tools

| Kind                                | Tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read                                | `get_platform_overview`, `list_apps` (`deleted: true`: deleted apps still reserving their slug; DNS status), `get_app` (with its DNS status), `list_deployments`, `get_build_logs`, `get_runtime_logs`, `list_env_vars` (secret values masked), `list_jobs`, `search_audit_log`, `get_update_status`, `get_github_status`, `list_github_repos`, `list_domains` (domains apps can use, Cloudflare state; never the token), `list_admins`, `list_my_passkeys`, `list_approvals`, `get_approval_result` |
| Act directly                        | `create_app` (optional `domain`), `deploy_app`, `redeploy_app`, `rollback_app`, `restart_app`, `retry_app_dns`, `check_updates`, `run_backup`, `sync_repos`, `check_github_token`                                                                                                                                                                                                                                                                                                                    |
| Approval needed only in some cases  | `update_app` (when the code source changes: branch, root directory, build mode, Dockerfile path), `change_env_vars` (when a secret variable is set or deleted, or a runtime variable such as `NODE_OPTIONS`, `LD_PRELOAD` or `HTTPS_PROXY` is set), `deploy_app` (when the ref is neither the app's branch nor a commit it already ran)                                                                                                                                                              |
| **Always needs a passkey approval** | `delete_app` (dropping the data frees the slug), `purge_deleted_app` (drop a deleted app's kept data, free its slug), `reveal_env_var`, `apply_updates`, `upgrade_postgres`, `set_github_token`, `remove_github_token`, `set_cloudflare_token`, `remove_cloudflare_token`, `set_app_domains`, `invite_admin`, `disable_admin`, `enable_admin`, `rename_passkey`, `remove_passkey`, `sign_out_other_sessions`                                                                                         |

`apply_updates` always needs approval (with or without `override_pause`). There is no tool to read a GitHub or Cloudflare token or to export secrets in bulk.

### Setup

1. **DNS / tunnel**: nothing to add. The MCP server is served on `CONSOLE_HOSTNAME`, which already reaches the proxy (`http://proxy:8080`); the proxy sends the paths above to `mcp:3200`. (`MCP_HOSTNAME`, the dedicated hostname of older versions, is no longer used: a value left in `.env` is ignored; you can delete it and the tunnel/DNS entry that pointed to it.)
2. **Cloudflare Access**: keep the existing Self-hosted application on `CONSOLE_HOSTNAME` (whole host, your Allow policy) unchanged, and make **only the MCP paths** public. claude.ai calls them from Anthropic's servers and cannot pass Access; the MCP server does its own OAuth, and the consent and approvals stay behind Access on the console. In Zero Trust → Access → Applications, **Add an application → Self-hosted**:
   - **Destinations**: four public hostnames, all on `CONSOLE_HOSTNAME`, with the paths `mcp`, `mcp/*`, `.well-known/oauth-authorization-server/mcp` and `.well-known/oauth-protected-resource/mcp`, **and nothing else** (no empty path, no `*`, no `.well-known/*`).
   - **Policies**: a single policy, action **Bypass**, include **Everyone**.
   - Cloudflare applies the **most specific** path: these paths get the Bypass application, every other path of the host keeps the console application.
   - Why both `mcp` and `mcp/*`: Cloudflare documents that `alpha/*` does not cover `alpha` itself, and does not document whether a path without a wildcard covers its subpaths, so both are listed. Cloudflare also offers **public path overrides** on the existing console application (Destinations → Public path overrides), which is equivalent: use the exact patterns `/mcp`, `/mcp/*`, `/.well-known/oauth-authorization-server/mcp` and `/.well-known/oauth-protected-resource/mcp` (a pattern has no implicit wildcard).
   - Check from outside (no Access cookie): `curl -i https://CONSOLE_HOSTNAME/.well-known/oauth-authorization-server/mcp` answers `200` with JSON, `curl -i https://CONSOLE_HOSTNAME/mcp` answers `401` with a `WWW-Authenticate: Bearer resource_metadata=…` header, and `curl -i https://CONSOLE_HOSTNAME/api/apps` still answers with the Cloudflare Access login redirect (`302`). If the last one does not, the bypass is too wide: fix it (the console would still refuse the request without the Access JWT and a passkey session, but Access must stay the first gate).
3. Apply: `docker compose up -d` (the `mcp` service is part of the stack and of automatic updates).
4. **In claude.ai**: Settings → Connectors → **Add custom connector**, URL `https://CONSOLE_HOSTNAME/mcp` (the console shows it under **AI connectors**); leave the OAuth client ID and secret empty (the connector registers itself). Click **Connect**: the console consent page opens; check the client and the server, and approve with your passkey.
5. Use it in a conversation. When Claude asks for an approval, open the link (or **Approvals** in the console, which shows a badge while requests are pending), check the parameters and approve with your passkey, then tell Claude to continue.
6. **Revoke** at any time in the console, **AI connectors** (passkey step-up): the access token stops working immediately. Disabling an admin also cuts its connectors. Connectors expire on their own after `MCP_GRANT_TTL_DAYS` (30).

Optional tunables are listed in `.env.example` (`MCP_*`).

---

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
   │  rewrite /etc/caddy-apps/apps.caddy + POST /load to BOTH proxies (admin API, unix sockets)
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

- `.env`: `PLATFORM_BASE_DOMAIN=example.com` (set by `init-env.sh --domain`): each app is served
  at `<slug>.example.com`; the slug is chosen when the app is created and cannot be changed
  (`hub`, `console`, `www`, `api`, ... are reserved).
- Tunnel public hostnames and the wildcard DNS record: steps 3 and 4 of the
  [First-time setup checklist](#first-time-setup-checklist). TLS ends at Cloudflare; the apps see
  `X-Forwarded-Proto: https`. Both proxies serve every app (they import the same generated file
  and the deployer reloads both).
- Unknown hostnames get a 404 from the proxy, an app without a healthy container a 503.
- Alternative to the wildcard: let the platform create each app's DNS record and tunnel route
  through the Cloudflare API, on the domain(s) of your choice (next section).

### 2b. Automatic DNS with the Cloudflare API (optional)

With a Cloudflare API token, the deployer creates the DNS record and the tunnel route of every app
when it is created (and removes them when it is deleted), under the Cloudflare zone(s) you enable.
Apps can then live on several domains (`shop.example.com`, `shop.brand.test`, ...). Without a
token nothing changes: apps use `<slug>.<PLATFORM_BASE_DOMAIN>` and the wildcard of step 2.

1. **Create the token**: Cloudflare dashboard → My Profile → API Tokens → Create Token → _Custom
   token_, with exactly these permissions and nothing else:
   - **Zone → DNS → Edit**, Zone Resources: _Include → Specific zone_ → each zone you will use;
   - **Zone → Zone → Read**, on the same zones;
   - **Account → Cloudflare Tunnel → Edit**, on the account that owns the tunnel of
     `CLOUDFLARE_TUNNEL_TOKEN`.
     Optionally restrict it to your server's IP (_Client IP Address Filtering_) and give it an expiry.
2. **Paste it in the console**: Settings → _Cloudflare DNS_ → _Add token_ (passkey step-up). The
   console verifies it (`/user/tokens/verify`), lists the zones it sees and whether it can read
   DNS and the tunnel configuration. It is stored encrypted (AES-256-GCM, AAD
   `setting:cloudflare_api_token`), never logged and never shown again: the console and the MCP
   server only show its last 4 characters. _Verify_ re-checks it at any time. Headless installs can
   set `CLOUDFLARE_API_TOKEN` in `.env` instead (passed to the deployer and the console only; a
   token saved in the console wins).
3. **Pick the domains**: in the same card, tick the zones whose apex may hold apps and choose the
   **default domain** of new apps (a zone, or `PLATFORM_BASE_DOMAIN`). An app is always
   `<slug>.<domain>`: only zone apexes are offered, because Cloudflare's Universal SSL certificate
   covers one level under the zone only (`shop.example.com`, not `shop.apps.example.com`). A zone
   still used by a live app cannot be disabled.
4. **Create apps**: the console form, the API (`POST /api/apps` with `"domain"`) and the MCP
   `create_app` tool take an optional domain among the enabled ones (`list_domains`). All the
   existing hostname rules still apply (reserved slugs, the `PUBLIC_URL` / `CONSOLE_HOSTNAME`
   hosts, uniqueness).

What the deployer does (the console only writes rows; a DNS problem never fails or rolls back a
deployment):

- creates a **proxied CNAME** `<slug>.<domain>` → `<tunnel-id>.cfargotunnel.com` with the comment
  `appharbor:app:<app id>` (tunnel and account ids come from `CLOUDFLARE_TUNNEL_TOKEN`; its secret
  part is dropped at startup);
- adds a tunnel ingress rule `<slug>.<domain>` → `http://proxy:8080` just before the catch-all,
  unless a rule already covers the host (exact, or a wildcard to the proxy). Every other rule and
  setting of the tunnel is kept as is; the read-modify-write runs under a PostgreSQL advisory lock
  and is re-read to verify it. When Cloudflare does not report the tunnel's configuration as
  managed through the API (a locally-managed tunnel, for instance), it never writes it: it checks
  instead that `https://<host>/.well-known/appharbor-route-probe` is answered by the platform's
  proxy (an existing wildcard rule is enough) and reports how to fix the route otherwise;
- **never touches what it did not create**: an existing record of the same name without its
  comment marks the app _conflict_ (shown on the app page, re-checked hourly), and so does an
  ingress rule for the host that routes elsewhere;
- on delete / purge, removes only the records commented with that app's id and the ingress rule it
  added (if no live app uses the host). A new app that reused the slug has a new id: nothing of it
  is ever removed by an old job (a replayed delete of a released app is refused anyway);
- retries failures with a capped backoff (30 s doubling, at most 1 h; `429` honours
  `Retry-After`; every request has a timeout), and every 10 minutes repairs drift (missing record
  or rule of a live app) and removes its own orphans (records commented with the id of an app
  deleted in this database; unknown ids are left alone).

The app page shows the URL, the DNS status (`pending`, `active`, `conflict`, `error`,
`not_managed` = wildcard mode) with the last error, and a _Retry_ button (MCP: `retry_app_dns`).
Every change is in the audit log (`dns.record_created`, `dns.record_deleted`,
`dns.ingress_added`, `dns.ingress_removed`, `dns.conflict`, `settings.cloudflare_*`), without the
token. The deployer reaches `api.cloudflare.com` over its `deployer-egress` network (shared with
no app container); the console uses its existing egress for token verification only.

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

**Deleting an app and reusing its slug.** A deleted app's history (deployments, logs, audit) stays
attached to its id. Its slug and hostname (`<slug>.<PLATFORM_BASE_DOMAIN>`) are **released** once
the deployer has removed everything named after the slug: containers, network, images, Redis ACL
user, runtime logs **and the data** (database + role dropped, Redis keys `app:<slug>:*` deleted).
So:

- delete with _drop data_ ticked (MCP: `delete_app` with `drop_database: true`): the slug is
  released when the deletion finishes; you can create a new app with the same slug right away.
  It starts from scratch (new id, new database and Redis credentials, no env vars, no history).
- delete keeping the data: the slug **stays reserved** (a new app would otherwise inherit the old
  database and keys). The job result says `data kept: slug … stays reserved until the data is
purged`; creating that slug answers `409 slug_taken` with the reason. The deleted app is listed
  under _Apps → Deleted apps_ (MCP: `list_apps` with `deleted: true`, `get_app`) with what it kept.
  _Purge data_ (passkey step-up; MCP: `purge_deleted_app`, owner approval) drops the database +
  role and the Redis keys, then releases the slug.

Anything decided for the old app can never reach a new app with the same slug: a replayed delete
job of a released app is refused, and an MCP approval is bound to the app id it was requested for
(it fails with `app_changed` if the slug now belongs to another app). Apps deleted before this
version are released automatically by migration `0006` only when provably clean: a finished
`delete_app` job with `drop_database: true` whose result says `deleted`, no database record, no
Redis ACL user record and no current deployment. The others stay reserved until purged.
A deploy that fails to build or to become healthy leaves the current version serving. Build and
deploy logs (secrets redacted: token, every app secret value, generated passwords) are in the
console; runtime logs (last 500 lines, redacted) are refreshed every 15 s.

### 4. Limits and behaviour

- Containers: read-only root filesystem (+ `/tmp` tmpfs, 128 MB by default), non-root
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
  reach each other, the console, the app-host, the database nodes, etcd, the Sentinels or the
  deployer. Both HAProxy instances join each network that needs them under the aliases `pg` /
  `redis` (label `appharbor.attach-aliases`). Both proxies join every app network and **abort any
  request coming from `APPS_NETWORK_POOL`**, so an app cannot use them to reach another app or the
  console. The deployer re-checks these attachments every 15 s (and the updater re-attaches a
  recreated proxy / HAProxy at once).
- Per-app Postgres role and database (`app_<slug>`, owner of its database, `CONNECT` revoked from
  PUBLIC, member of the `appharbor_apps` group), created through `pg:5432` with `platform_admin`.
  The Patroni configuration (`docker/patroni/entrypoint.sh`) puts these rules **before** the
  generic ones, so an app role can only open its own database:

  ```
  host  sameuser  +appharbor_apps  all  scram-sha-256
  host  all       +appharbor_apps  all  reject
  ```

- Per-app Redis ACL user `app_<slug>` limited to keys `app:<slug>:*` and to non-admin commands,
  applied on every node of `REDIS_NODES`.
- **Host firewall** (installed by `install-autoupdate.sh`, or alone with
  `sudo scripts/install-host-security.sh`; `--status`, `--uninstall`): an iptables chain
  `APPHARBOR-HOSTSEC`, jumped to first from `INPUT` and `DOCKER-USER`, drops new connections from
  `APPS_NETWORK_POOL` to any address of the host (sshd, Docker bridge gateways, anything listening
  on the host) and to `169.254.0.0/16` (cloud metadata service). Apps keep internet egress.
  `appharbor-host-security.service` re-applies it at boot and whenever Docker (re)starts.

- `GITHUB_API_BASE` cannot be changed when `NODE_ENV=production` (it exists for tests only).

### Updating the deployer

`deployer` and `docker-guard` are part of the platform image and are updated by
`scripts/auto-update.sh` like the other services (component `deployer` of a `platform_update`
job: the script recreates `docker-guard` then `deployer`, after the app-hosts and the worker;
running app containers are not touched, an interrupted build is requeued). The proxies are
reloaded with `caddy_reload` over their admin sockets (the Caddyfile imports the deployer's
`apps.caddy`, so the apps keep their routes).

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

| What                         | Value                                                                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL primary           | `pg:5432` (HAProxy). `DATABASE_URL=postgres://<user>:<pw>@pg:5432/<db>`                                                                                                                           |
| PostgreSQL read-only replica | `pg-replica:5433`                                                                                                                                                                                 |
| Redis master                 | `redis:6379`. `REDIS_URL=redis://:${REDIS_PASSWORD}@redis:6379/0`                                                                                                                                 |
| Redis nodes (ACL management) | `REDIS_NODES=redis:6381,redis:6382` (each node directly, through HAProxy)                                                                                                                         |
| Networks                     | join `<project>_platform` (where HAProxy publishes the aliases `pg`, `pg-replica`, `redis`)                                                                                                       |
| Per-app networks             | the deployer attaches `haproxy-1/2` (label `appharbor.attach-aliases: 'pg,redis'`) and `proxy` / `proxy-2` (labels `appharbor.role=proxy`, `appharbor.attachable`)                                |
| Proxy admin                  | `DEPLOYER_CADDY_ADMIN_SOCKETS=/run/caddy-admin/proxy-1.sock,/run/caddy-admin/proxy-2.sock`                                                                                                        |
| Budget                       | `/run/budget/budget.env` (volume `budget`): `APPS_MEM_BUDGET_MB`, `REDIS_NODES` (they win over the environment), heaps of every Node service including the console, the deployer and docker-guard |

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
- Containers: no published ports; data services on internal-only networks (`backend`, `dcs`,
  `platform`); only the edge services (cloudflared, the proxies, app-host, worker, console), the
  deployer (`deployer-egress`, GitHub) and the off-site backup copy reach the internet; each
  deployed app sits on its own `appnet-<slug>`; read-only root FS where the software allows it,
  all capabilities dropped, `no-new-privileges`, non-root users; third-party images pinned by
  digest. Each Caddy's admin API listens only on a unix socket shared with the deployer (no TCP
  admin endpoint). Deployed apps: see [Security of the deployer](#security-of-the-deployer).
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
