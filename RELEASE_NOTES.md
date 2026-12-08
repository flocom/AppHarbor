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
