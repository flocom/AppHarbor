export interface ComponentView {
  component: string;
  health: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
  stale: boolean;
  version: string | null;
  lastUpdate: string | null;
  lastError: string | null;
  updatedAt: string;
  state: unknown;
}

export interface Alert {
  level: 'critical' | 'warning';
  code: string;
  message: string;
  link?: string;
}

export interface Deployment {
  id: string;
  slug?: string;
  name?: string;
  /** Dashboard: the deployment belongs to a deleted app (its slug may belong to another app). */
  app_deleted?: boolean;
  commit_sha: string | null;
  commit_message: string | null;
  trigger: string;
  requested_by?: string | null;
  status: string;
  rollback_of?: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  current?: boolean;
}

export interface AuditRow {
  id: string;
  at: string;
  app_slug: string | null;
  shop_domain: string | null;
  actor: string;
  action: string;
  details: unknown;
  ip: string | null;
}

export interface AppSummary {
  id: string;
  slug: string;
  name: string;
  repo_full_name: string;
  branch: string;
  hostname: string;
  status: string;
  auto_deploy: boolean;
  updated_at: string;
  current_sha: string | null;
  current_since: string | null;
  last_deployment_status: string | null;
}

/** A deleted app that still reserves its slug (its data was kept, or its cleanup failed). */
export interface DeletedApp {
  id: string;
  slug: string;
  name: string;
  hostname: string;
  status: 'deleted';
  deleted_at: string;
  slug_reserved: true;
  data_kept: { database: string | null; redis_keys: boolean | null };
  deletion_in_progress: boolean;
  last_delete_failed: boolean;
  purge_available: boolean;
  note: string;
}

export interface AppFull {
  id: string;
  slug: string;
  name: string;
  repo_full_name: string;
  branch: string;
  root_dir: string;
  build_mode: 'auto' | 'dockerfile' | 'node';
  dockerfile_path: string;
  port: number;
  healthcheck_path: string;
  hostname: string;
  memory_mb: number;
  cpu_millis: number;
  auto_deploy: boolean;
  wants_database: boolean;
  wants_redis: boolean;
  status: string;
  current_deployment_id: string | null;
  last_seen_sha: string | null;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Job {
  id: string;
  kind: string;
  payload: unknown;
  status: string;
  requested_by: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  result: unknown;
  duration_ms: number | null;
}

export interface EnvVar {
  key: string;
  is_secret: boolean;
  value: string | null;
  updated_at: string;
}
