-- Platform ("Netlify for Shopify apps"): apps deployed from private GitHub repositories,
-- their deployments, environment, per-app databases, the admin console and the control queue.
-- Expand-only migration (see README "Database migrations").

-- Encrypted key/value settings (e.g. the GitHub read-only token). Values use the AES-256-GCM
-- key ring (src/lib/crypto.ts) with AAD "setting:<key>".
CREATE TABLE platform_settings (
  key              text PRIMARY KEY,
  value_encrypted  text NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       text
);

CREATE TABLE deployed_apps (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                   text NOT NULL UNIQUE CHECK (slug ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$'),
  name                   text NOT NULL,
  repo_full_name         text NOT NULL CHECK (repo_full_name ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
  branch                 text NOT NULL DEFAULT 'main',
  root_dir               text NOT NULL DEFAULT '.',
  build_mode             text NOT NULL DEFAULT 'auto' CHECK (build_mode IN ('auto', 'dockerfile', 'node')),
  dockerfile_path        text NOT NULL DEFAULT 'Dockerfile',
  port                   integer NOT NULL DEFAULT 3000 CHECK (port BETWEEN 1 AND 65535),
  healthcheck_path       text NOT NULL DEFAULT '/',
  hostname               text NOT NULL UNIQUE,
  memory_mb              integer NOT NULL DEFAULT 512 CHECK (memory_mb BETWEEN 64 AND 16384),
  cpu_millis             integer NOT NULL DEFAULT 500 CHECK (cpu_millis BETWEEN 50 AND 16000),
  auto_deploy            boolean NOT NULL DEFAULT true,
  wants_database         boolean NOT NULL DEFAULT true,
  wants_redis            boolean NOT NULL DEFAULT false,
  status                 text NOT NULL DEFAULT 'new'
                           CHECK (status IN ('new', 'deploying', 'live', 'failed', 'paused', 'deleting')),
  current_deployment_id  uuid,
  last_seen_sha          text,
  last_checked_at        timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  deleted_at             timestamptz
);

-- Values encrypted with AAD "env:<app_id>:<key>".
CREATE TABLE app_env_vars (
  app_id           uuid NOT NULL REFERENCES deployed_apps (id) ON DELETE CASCADE,
  key              text NOT NULL CHECK (key ~ '^[A-Z_][A-Z0-9_]{0,127}$'),
  value_encrypted  text NOT NULL,
  is_secret        boolean NOT NULL DEFAULT true,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, key)
);

CREATE TABLE deployments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id          uuid NOT NULL REFERENCES deployed_apps (id) ON DELETE CASCADE,
  commit_sha      text,
  commit_message  text,
  trigger         text NOT NULL CHECK (trigger IN ('auto', 'manual', 'rollback', 'config')),
  requested_by    text,
  status          text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'building', 'deploying', 'live', 'failed', 'superseded', 'cancelled')),
  image_ref       text,
  rollback_of     uuid REFERENCES deployments (id),
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  finished_at     timestamptz
);
CREATE INDEX deployments_app_idx ON deployments (app_id, created_at DESC);
ALTER TABLE deployed_apps
  ADD CONSTRAINT deployed_apps_current_deployment_fk
  FOREIGN KEY (current_deployment_id) REFERENCES deployments (id) ON DELETE SET NULL;

-- Build / deploy log lines (secrets are redacted before insert).
CREATE TABLE deployment_logs (
  deployment_id  uuid NOT NULL REFERENCES deployments (id) ON DELETE CASCADE,
  seq            integer NOT NULL,
  at             timestamptz NOT NULL DEFAULT now(),
  stream         text NOT NULL DEFAULT 'build' CHECK (stream IN ('build', 'deploy', 'system')),
  line           text NOT NULL,
  PRIMARY KEY (deployment_id, seq)
);

-- One database + role per deployed app; password encrypted with AAD "appdb:<app_id>".
CREATE TABLE app_databases (
  app_id              uuid PRIMARY KEY REFERENCES deployed_apps (id) ON DELETE CASCADE,
  db_name             text NOT NULL UNIQUE,
  role_name           text NOT NULL UNIQUE,
  password_encrypted  text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Admin console: users authenticate with Cloudflare Access (email) AND a passkey (WebAuthn).
CREATE TABLE admin_users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  display_name  text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  disabled_at   timestamptz
);

CREATE TABLE admin_passkeys (
  credential_id  text PRIMARY KEY,               -- base64url
  user_id        uuid NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
  public_key     bytea NOT NULL,
  counter        bigint NOT NULL DEFAULT 0,
  transports     text[] NOT NULL DEFAULT '{}',
  name           text NOT NULL DEFAULT 'passkey',
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz
);
CREATE INDEX admin_passkeys_user_idx ON admin_passkeys (user_id);

CREATE TABLE admin_sessions (
  token_hash    text PRIMARY KEY,                -- sha256 of the opaque cookie token
  user_id       uuid NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  ip            text,
  user_agent    text
);
CREATE INDEX admin_sessions_user_idx ON admin_sessions (user_id);

-- Control queue: the console never touches Docker; it enqueues jobs that the deployer
-- (or the host updater, for kind LIKE 'platform_%') executes. Claimed with FOR UPDATE SKIP LOCKED.
CREATE TABLE platform_jobs (
  id            bigserial PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN (
                  'deploy', 'rollback', 'restart_app', 'delete_app', 'sync_repos',
                  'platform_update', 'platform_pg_major_upgrade', 'platform_backup')),
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  requested_by  text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  finished_at   timestamptz,
  result        jsonb
);
CREATE INDEX platform_jobs_queue_idx ON platform_jobs (status, kind, id);

-- Last known state of platform components, written by the updater / deployer / health probes,
-- read by the console (no secrets in here).
CREATE TABLE platform_status (
  component   text PRIMARY KEY,
  state       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS ip text;
