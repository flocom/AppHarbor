-- 0001_init: core schema of the Shopify App Host.

-- Mirror of the app configs currently loaded (informational; the files are the source of truth).
CREATE TABLE apps (
  slug          text PRIMARY KEY,
  name          text NOT NULL,
  client_id     text NOT NULL,
  api_version   text NOT NULL,
  config        jsonb NOT NULL,
  config_hash   text NOT NULL,
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- One row per (app, shop). Tokens are AES-256-GCM encrypted (see src/lib/crypto.ts).
CREATE TABLE shops (
  id                        bigserial PRIMARY KEY,
  app_slug                  text NOT NULL,
  shop_domain               text NOT NULL,
  shop_gid                  text,
  access_token_enc          text,
  access_token_expires_at   timestamptz,
  refresh_token_enc         text,
  refresh_token_expires_at  timestamptz,
  scopes                    text,
  installed                 boolean NOT NULL DEFAULT false,
  installed_at              timestamptz,
  uninstalled_at            timestamptz,
  plan_key                  text,
  plan_checked_at           timestamptz,
  quota_state               jsonb NOT NULL DEFAULT '{"blocked": false}'::jsonb,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (app_slug, shop_domain)
);
CREATE INDEX shops_installed_idx ON shops (app_slug) WHERE installed;

-- Cached Shopify App Pricing subscriptions (read from the Admin API / webhook).
CREATE TABLE subscriptions (
  app_slug            text NOT NULL,
  shop_domain         text NOT NULL,
  subscription_gid    text NOT NULL,
  name                text NOT NULL,
  plan_handle         text,
  status              text NOT NULL,
  plan_key            text,
  test                boolean NOT NULL DEFAULT false,
  current_period_end  timestamptz,
  trial_days          integer,
  source              text NOT NULL,           -- 'admin_api' | 'webhook'
  raw                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_slug, shop_domain, subscription_gid)
);
CREATE INDEX subscriptions_shop_idx ON subscriptions (app_slug, shop_domain);

CREATE TABLE usage_daily (
  app_slug     text NOT NULL,
  shop_domain  text NOT NULL,
  metric       text NOT NULL,
  day          date NOT NULL,
  value        bigint NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_slug, shop_domain, metric, day)
);

CREATE TABLE usage_monthly (
  app_slug     text NOT NULL,
  shop_domain  text NOT NULL,
  metric       text NOT NULL,
  period       text NOT NULL,                -- 'YYYY-MM' (UTC)
  value        bigint NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_slug, shop_domain, metric, period)
);

-- Webhook deliveries, deduplicated on X-Shopify-Event-Id (+ topic).
CREATE TABLE webhook_events (
  id            bigserial PRIMARY KEY,
  app_slug      text NOT NULL,
  event_id      text NOT NULL,
  webhook_id    text,
  topic         text NOT NULL,
  shop_domain   text NOT NULL,
  api_version   text,
  payload       jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'pending',  -- pending | processing | done | failed
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  UNIQUE (app_slug, event_id, topic)
);
CREATE INDEX webhook_events_pending_idx ON webhook_events (status, received_at) WHERE status IN ('pending', 'failed', 'processing');

-- GDPR compliance requests and their execution (legal deadline: 30 days).
CREATE TABLE gdpr_requests (
  id            bigserial PRIMARY KEY,
  app_slug      text NOT NULL,
  shop_domain   text NOT NULL,
  topic         text NOT NULL,                -- customers/data_request | customers/redact | shop/redact
  webhook_event_id bigint REFERENCES webhook_events(id) ON DELETE SET NULL,
  payload       jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'pending', -- pending | done | failed
  received_at   timestamptz NOT NULL DEFAULT now(),
  due_at        timestamptz NOT NULL,
  completed_at  timestamptz,
  result        jsonb
);
CREATE INDEX gdpr_requests_pending_idx ON gdpr_requests (due_at) WHERE status <> 'done';
CREATE UNIQUE INDEX gdpr_requests_event_uidx ON gdpr_requests (webhook_event_id);

CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  app_slug     text,
  shop_domain  text,
  actor        text NOT NULL,                 -- 'webhook' | 'worker' | 'api' | 'cli'
  action       text NOT NULL,
  details      jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_shop_idx ON audit_log (app_slug, shop_domain, at DESC);
