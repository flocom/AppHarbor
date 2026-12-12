-- Cloudflare DNS + tunnel automation (expand only: new tables, nothing existing is changed).
--
-- cloudflare_zones          zones the owner enabled for app hostnames (<slug>.<zone_name>).
--                           At most one is the platform default domain; with none, the default
--                           is PLATFORM_BASE_DOMAIN (wildcard mode, as before).
-- app_dns                   per-app DNS state, written by the deployer only (the console resets
--                           it to pending on "Retry"). Doubles as the DNS work queue
--                           (next_attempt_at), so a DNS retry never waits behind a build.
-- cloudflare_ingress_rules  tunnel ingress rules the deployer ADDED (hostname -> app). Only these
--                           are ever removed; rules written by a person are never touched.
--
-- The Cloudflare API token itself lives in platform_settings (encrypted, AAD
-- "setting:cloudflare_api_token"), like the GitHub token.

CREATE TABLE IF NOT EXISTS cloudflare_zones (
  zone_id     text PRIMARY KEY CHECK (zone_id ~ '^[0-9a-f]{32}$'),
  zone_name   text NOT NULL UNIQUE CHECK (zone_name ~ '^[a-z0-9.-]{3,253}$'),
  is_default  boolean NOT NULL DEFAULT false,
  enabled_by  text,
  enabled_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS cloudflare_zones_one_default
  ON cloudflare_zones (is_default) WHERE is_default;

CREATE TABLE IF NOT EXISTS app_dns (
  app_id           uuid PRIMARY KEY REFERENCES deployed_apps (id) ON DELETE CASCADE,
  hostname         text NOT NULL,
  zone_id          text,
  zone_name        text,
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'active', 'conflict', 'error', 'not_managed')),
  record_id        text,
  ingress_added    boolean NOT NULL DEFAULT false,
  last_error       text,
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  synced_at        timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_dns_due ON app_dns (next_attempt_at);

CREATE TABLE IF NOT EXISTS cloudflare_ingress_rules (
  hostname  text PRIMARY KEY,
  app_id    uuid NOT NULL,
  added_at  timestamptz NOT NULL DEFAULT now()
);
