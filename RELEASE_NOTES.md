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
