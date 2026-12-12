/**
 * Shape of the platform_status row written by the deployer (component = 'deployer'), read by the
 * console. Contains no secrets. Updated every ~15 s while the deployer runs (heartbeat_at).
 */
import type { DB } from '../../db/client.js';

export const DEPLOYER_STATUS_COMPONENT = 'deployer';

export type GithubState =
  | 'ok' // last poll succeeded
  | 'missing_token' // no platform_settings.github_token
  | 'invalid_token' // 401: token wrong, expired or revoked
  | 'rate_limited' // 403/429 with rate-limit headers; polling resumes at retry_at
  | 'error' // network error / 5xx
  | 'unknown'; // not polled yet

export interface RepoError {
  /** not_found = repository or branch not visible to the token; forbidden = token lacks access. */
  code: 'not_found' | 'forbidden' | 'unprocessable' | 'http' | 'network' | 'invalid_config';
  message: string;
  at: string;
}

export interface DeployerAppStatus {
  slug: string;
  /** Live container (null when none is running). */
  container: { name: string; color: 'blue' | 'green'; state: string; healthy: boolean | null } | null;
  /** Last repository poll error for this app, cleared on the next successful poll. */
  repo_error: RepoError | null;
  last_polled_sha: string | null;
}

/** Cloudflare DNS automation (no secret: ids of the account and tunnel are not credentials). */
export interface CloudflareStatus {
  /** A token (console Settings or CLOUDFLARE_API_TOKEN) and a tunnel are both available. */
  configured: boolean;
  token_source: 'settings' | 'env' | null;
  account_id: string | null;
  tunnel_id: string | null;
  last_reconcile_at: string | null;
  /** Last integration-wide problem (missing tunnel token, API unreachable, ...). */
  error: string | null;
}

export interface DeployerStatus {
  version: 1;
  started_at: string;
  heartbeat_at: string;
  docker: { ok: boolean; error: string | null };
  proxy: { ok: boolean; error: string | null };
  github: {
    state: GithubState;
    message: string | null;
    checked_at: string | null;
    retry_at: string | null;
    rate_limit_remaining: number | null;
  };
  budget: { total_mb: number; used_mb: number };
  /** Keyed by deployed_apps.id. */
  apps: Record<string, DeployerAppStatus>;
  /** Hardening steps that could not be applied (e.g. REVOKE CONNECT on the platform database). */
  warnings: string[];
  running_jobs: string[];
  /** Absent when the deployer predates the Cloudflare integration. */
  cloudflare?: CloudflareStatus;
}

export async function readDeployerStatus(
  db: DB,
): Promise<{ state: DeployerStatus; updated_at: Date } | null> {
  const row = await db
    .selectFrom('platform_status')
    .select(['state', 'updated_at'])
    .where('component', '=', DEPLOYER_STATUS_COMPONENT)
    .executeTakeFirst();
  return row ? { state: row.state as DeployerStatus, updated_at: row.updated_at } : null;
}
