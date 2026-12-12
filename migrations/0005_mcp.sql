-- Remote MCP server ("Control from claude.ai"): OAuth clients, grants, codes, tokens and the
-- owner-approval queue for sensitive actions. Expand-only migration (see README "Database
-- migrations"). Every secret (authorization codes, access and refresh tokens) is stored as a
-- SHA-256 hash only; values that must be recoverable (a secret env var waiting for approval, a
-- revealed secret waiting for its single delivery) use the AES-256-GCM key ring with an AAD
-- bound to the approval id.

-- Clients registered through OAuth 2.0 Dynamic Client Registration (RFC 7591). Public clients
-- only (token_endpoint_auth_method "none"); redirect URIs are restricted to an allow-list.
CREATE TABLE mcp_clients (
  id               text PRIMARY KEY CHECK (id ~ '^mcpc_[A-Za-z0-9_-]{22,64}$'),
  client_name      text NOT NULL CHECK (char_length(client_name) BETWEEN 1 AND 100),
  redirect_uris    text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 5),
  software_id      text,
  software_version text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_ip       text,
  last_used_at     timestamptz
);

-- One grant = one consent given by an admin (passkey) to one client. Access and refresh tokens
-- belong to a grant; revoking the grant (console, admin disabled, refresh-token reuse, code reuse)
-- kills every token at once. expires_at is absolute (no sliding renewal past it).
CREATE TABLE mcp_grants (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       text NOT NULL REFERENCES mcp_clients (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
  client_name     text NOT NULL,
  redirect_uri    text NOT NULL,
  scope           text NOT NULL,
  resource        text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  activated_at    timestamptz,
  last_used_at    timestamptz,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  revoked_reason  text
);
CREATE INDEX mcp_grants_user_idx ON mcp_grants (user_id, revoked_at);

-- Single-use authorization codes (60 s), bound to client, redirect URI, PKCE challenge,
-- resource and grant.
CREATE TABLE mcp_auth_codes (
  code_hash       text PRIMARY KEY,
  grant_id        uuid NOT NULL REFERENCES mcp_grants (id) ON DELETE CASCADE,
  client_id       text NOT NULL,
  redirect_uri    text NOT NULL,
  code_challenge  text NOT NULL,
  resource        text NOT NULL,
  scope           text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz
);

CREATE TABLE mcp_tokens (
  token_hash   text PRIMARY KEY,
  grant_id     uuid NOT NULL REFERENCES mcp_grants (id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('access', 'refresh')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  -- Refresh tokens: set when rotated. Presenting a used refresh token revokes the whole grant.
  used_at      timestamptz
);
CREATE INDEX mcp_tokens_grant_idx ON mcp_tokens (grant_id);
CREATE INDEX mcp_tokens_expiry_idx ON mcp_tokens (expires_at);

-- Sensitive actions requested through MCP, executed by the console only after the owner approves
-- them with a passkey. params is immutable once created; secret values never appear in it
-- (they are in params_encrypted, AAD "mcp-approval:<id>:params").
CREATE TABLE mcp_approvals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id           uuid REFERENCES mcp_grants (id) ON DELETE SET NULL,
  user_id            uuid NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
  client_name        text NOT NULL,
  action             text NOT NULL,
  app_slug           text,
  params             jsonb NOT NULL DEFAULT '{}'::jsonb,
  params_encrypted   text,
  summary            text NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'executing', 'executed', 'failed', 'rejected', 'expired')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  decided_by         uuid REFERENCES admin_users (id) ON DELETE SET NULL,
  decided_at         timestamptz,
  result             jsonb,
  -- One-time secret delivery (env reveal): AAD "mcp-approval:<id>:result", wiped once delivered.
  result_encrypted   text,
  result_expires_at  timestamptz,
  result_delivered_at timestamptz
);
CREATE INDEX mcp_approvals_status_idx ON mcp_approvals (status, created_at);
CREATE INDEX mcp_approvals_grant_idx ON mcp_approvals (grant_id);
