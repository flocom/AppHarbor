-- Deployer additions (expand-only, see README "Database migrations").

-- Per-app opt-out of the read-only root filesystem. Apps always get a writable tmpfs on /tmp;
-- set this only for an image that must write elsewhere at runtime.
ALTER TABLE deployed_apps ADD COLUMN IF NOT EXISTS writable_rootfs boolean NOT NULL DEFAULT false;

-- One Redis ACL user per app that wants Redis (key pattern ~app:<slug>:*). Password encrypted with
-- AAD "appredis:<app_id>". The deployer re-applies the ACL on every Redis node periodically.
CREATE TABLE IF NOT EXISTS app_redis_users (
  app_id              uuid PRIMARY KEY REFERENCES deployed_apps (id) ON DELETE CASCADE,
  username            text NOT NULL UNIQUE,
  password_encrypted  text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Claiming queued jobs per kind in id order.
CREATE INDEX IF NOT EXISTS platform_jobs_app_idx ON platform_jobs ((payload ->> 'app_id'), status);
