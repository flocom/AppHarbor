import type { ColumnType, Generated, Insertable, Selectable } from 'kysely';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
type Json<T = unknown> = ColumnType<T, string | T | undefined, string | T>;
type BigInt = ColumnType<string, number | string | bigint, number | string | bigint>;

export interface QuotaState {
  blocked: boolean;
  reason?: string | null;
  until?: string | null;
  metafieldWritten?: boolean;
  period?: string | null;
  updatedAt?: string;
}

export interface AppsTable {
  slug: string;
  name: string;
  client_id: string;
  api_version: string;
  config: Json;
  config_hash: string;
  active: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ShopsTable {
  id: Generated<string>;
  app_slug: string;
  shop_domain: string;
  shop_gid: string | null;
  access_token_enc: string | null;
  access_token_expires_at: NullableTimestamp;
  refresh_token_enc: string | null;
  refresh_token_expires_at: NullableTimestamp;
  scopes: string | null;
  installed: ColumnType<boolean, boolean | undefined, boolean>;
  installed_at: NullableTimestamp;
  uninstalled_at: NullableTimestamp;
  plan_key: string | null;
  plan_checked_at: NullableTimestamp;
  quota_state: Json<QuotaState>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface SubscriptionsTable {
  app_slug: string;
  shop_domain: string;
  subscription_gid: string;
  name: string;
  plan_handle: string | null;
  status: string;
  plan_key: string | null;
  test: ColumnType<boolean, boolean | undefined, boolean>;
  current_period_end: NullableTimestamp;
  trial_days: number | null;
  source: string;
  raw: Json;
  updated_at: Timestamp;
}

export interface UsageDailyTable {
  app_slug: string;
  shop_domain: string;
  metric: string;
  day: ColumnType<string, string, string>;
  value: BigInt;
  updated_at: Timestamp;
}

export interface UsageMonthlyTable {
  app_slug: string;
  shop_domain: string;
  metric: string;
  period: string;
  value: BigInt;
  updated_at: Timestamp;
}

export interface WebhookEventsTable {
  id: Generated<string>;
  app_slug: string;
  event_id: string;
  webhook_id: string | null;
  topic: string;
  shop_domain: string;
  api_version: string | null;
  payload: Json;
  status: ColumnType<string, string | undefined, string>;
  attempts: ColumnType<number, number | undefined, number>;
  last_error: string | null;
  received_at: Timestamp;
  processed_at: NullableTimestamp;
  triggered_at: NullableTimestamp;
  claimed_at: NullableTimestamp;
}

export interface GdprRequestsTable {
  id: Generated<string>;
  app_slug: string;
  shop_domain: string;
  topic: string;
  webhook_event_id: string | null;
  payload: Json;
  status: ColumnType<string, string | undefined, string>;
  received_at: Timestamp;
  due_at: Timestamp;
  completed_at: NullableTimestamp;
  result: Json | null;
}

export interface AuditLogTable {
  id: Generated<string>;
  at: Timestamp;
  app_slug: string | null;
  shop_domain: string | null;
  actor: string;
  action: string;
  details: Json;
  ip: string | null;
}

// ---- Platform (migration 0003) ----

export interface PlatformSettingsTable {
  key: string;
  value_encrypted: string;
  updated_at: Generated<Date>;
  updated_by: string | null;
}

export type DeployedAppStatus = 'new' | 'deploying' | 'live' | 'failed' | 'paused' | 'deleting';
export type BuildMode = 'auto' | 'dockerfile' | 'node';

export interface DeployedAppsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  repo_full_name: string;
  branch: Generated<string>;
  root_dir: Generated<string>;
  build_mode: Generated<BuildMode>;
  dockerfile_path: Generated<string>;
  port: Generated<number>;
  healthcheck_path: Generated<string>;
  hostname: string;
  memory_mb: Generated<number>;
  cpu_millis: Generated<number>;
  auto_deploy: Generated<boolean>;
  wants_database: Generated<boolean>;
  wants_redis: Generated<boolean>;
  /** Migration 0004: opt-out of the read-only root filesystem. */
  writable_rootfs: Generated<boolean>;
  status: Generated<DeployedAppStatus>;
  current_deployment_id: string | null;
  last_seen_sha: string | null;
  last_checked_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  deleted_at: Date | null;
  /**
   * Migration 0006: set by the deployer once every resource named after the slug (containers,
   * network, images, Redis ACL user, runtime logs, database, Redis keys) is gone. Only released
   * rows may share their slug / hostname with another row.
   */
  released_at: Date | null;
}

// ---- Cloudflare DNS (migration 0007) ----

export interface CloudflareZonesTable {
  zone_id: string;
  zone_name: string;
  is_default: Generated<boolean>;
  enabled_by: string | null;
  enabled_at: Generated<Date>;
}

export type AppDnsStatus = 'pending' | 'active' | 'conflict' | 'error' | 'not_managed';

export interface AppDnsTable {
  app_id: string;
  hostname: string;
  zone_id: string | null;
  zone_name: string | null;
  status: Generated<AppDnsStatus>;
  record_id: string | null;
  /** True while a tunnel ingress rule added by the deployer routes this hostname. */
  ingress_added: Generated<boolean>;
  last_error: string | null;
  attempts: Generated<number>;
  next_attempt_at: Generated<Date>;
  synced_at: Date | null;
  updated_at: Generated<Date>;
}

export interface CloudflareIngressRulesTable {
  hostname: string;
  app_id: string;
  added_at: Generated<Date>;
}

export interface AppEnvVarsTable {
  app_id: string;
  key: string;
  value_encrypted: string;
  is_secret: Generated<boolean>;
  updated_at: Generated<Date>;
}

export type DeploymentStatus =
  'queued' | 'building' | 'deploying' | 'live' | 'failed' | 'superseded' | 'cancelled';
export type DeploymentTrigger = 'auto' | 'manual' | 'rollback' | 'config';

export interface DeploymentsTable {
  id: Generated<string>;
  app_id: string;
  commit_sha: string | null;
  commit_message: string | null;
  trigger: DeploymentTrigger;
  requested_by: string | null;
  status: Generated<DeploymentStatus>;
  image_ref: string | null;
  rollback_of: string | null;
  error: string | null;
  created_at: Generated<Date>;
  started_at: Date | null;
  finished_at: Date | null;
}

export interface DeploymentLogsTable {
  deployment_id: string;
  seq: number;
  at: Generated<Date>;
  stream: Generated<'build' | 'deploy' | 'system'>;
  line: string;
}

export interface AppDatabasesTable {
  app_id: string;
  db_name: string;
  role_name: string;
  password_encrypted: string;
  created_at: Generated<Date>;
}

/** Migration 0004. Password encrypted with AAD "appredis:<app_id>". */
export interface AppRedisUsersTable {
  app_id: string;
  username: string;
  password_encrypted: string;
  created_at: Generated<Date>;
}

export interface AdminUsersTable {
  id: Generated<string>;
  email: string;
  display_name: string;
  created_at: Generated<Date>;
  disabled_at: Date | null;
}

export interface AdminPasskeysTable {
  credential_id: string;
  user_id: string;
  public_key: Buffer;
  counter: Generated<string>;
  transports: Generated<string[]>;
  name: Generated<string>;
  created_at: Generated<Date>;
  last_used_at: Date | null;
}

export interface AdminSessionsTable {
  token_hash: string;
  user_id: string;
  created_at: Generated<Date>;
  expires_at: Date;
  last_seen_at: Generated<Date>;
  ip: string | null;
  user_agent: string | null;
}

export type PlatformJobKind =
  | 'deploy'
  | 'rollback'
  | 'restart_app'
  | 'delete_app'
  | 'sync_repos'
  | 'platform_update'
  | 'platform_pg_major_upgrade'
  | 'platform_backup';
export type PlatformJobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface PlatformJobsTable {
  id: Generated<string>;
  kind: PlatformJobKind;
  payload: Json; // Json already makes the column optional on insert (DB default {})
  status: Generated<PlatformJobStatus>;
  requested_by: string;
  created_at: Generated<Date>;
  started_at: Date | null;
  finished_at: Date | null;
  result: Json | null;
}

export interface PlatformStatusTable {
  component: string;
  state: Json;
  updated_at: Generated<Date>;
}

/** Migration 0005: remote MCP server (OAuth clients, grants, codes, tokens, approvals). */
export interface McpClientsTable {
  id: string;
  client_name: string;
  redirect_uris: string[];
  software_id: string | null;
  software_version: string | null;
  created_at: Generated<Date>;
  created_ip: string | null;
  last_used_at: Date | null;
}

export interface McpGrantsTable {
  id: Generated<string>;
  client_id: string;
  user_id: string;
  client_name: string;
  redirect_uri: string;
  scope: string;
  resource: string;
  created_at: Generated<Date>;
  activated_at: Date | null;
  last_used_at: Date | null;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
}

export interface McpAuthCodesTable {
  code_hash: string;
  grant_id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  scope: string;
  created_at: Generated<Date>;
  expires_at: Date;
  used_at: Date | null;
}

export interface McpTokensTable {
  token_hash: string;
  grant_id: string;
  kind: 'access' | 'refresh';
  created_at: Generated<Date>;
  expires_at: Date;
  used_at: Date | null;
}

export type McpApprovalStatus = 'pending' | 'executing' | 'executed' | 'failed' | 'rejected' | 'expired';

export interface McpApprovalsTable {
  id: Generated<string>;
  grant_id: string | null;
  user_id: string;
  client_name: string;
  action: string;
  app_slug: string | null;
  /** Migration 0006: the app the approval was requested for (bound at creation). */
  app_id: string | null;
  params: Json;
  params_encrypted: string | null;
  summary: string;
  status: Generated<McpApprovalStatus>;
  created_at: Generated<Date>;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  result: Json | null;
  result_encrypted: string | null;
  result_expires_at: Date | null;
  result_delivered_at: Date | null;
}

export interface Database {
  apps: AppsTable;
  shops: ShopsTable;
  subscriptions: SubscriptionsTable;
  usage_daily: UsageDailyTable;
  usage_monthly: UsageMonthlyTable;
  webhook_events: WebhookEventsTable;
  gdpr_requests: GdprRequestsTable;
  audit_log: AuditLogTable;
  platform_settings: PlatformSettingsTable;
  deployed_apps: DeployedAppsTable;
  app_env_vars: AppEnvVarsTable;
  deployments: DeploymentsTable;
  deployment_logs: DeploymentLogsTable;
  app_databases: AppDatabasesTable;
  app_redis_users: AppRedisUsersTable;
  admin_users: AdminUsersTable;
  admin_passkeys: AdminPasskeysTable;
  admin_sessions: AdminSessionsTable;
  platform_jobs: PlatformJobsTable;
  platform_status: PlatformStatusTable;
  mcp_clients: McpClientsTable;
  mcp_grants: McpGrantsTable;
  mcp_auth_codes: McpAuthCodesTable;
  mcp_tokens: McpTokensTable;
  mcp_approvals: McpApprovalsTable;
  cloudflare_zones: CloudflareZonesTable;
  app_dns: AppDnsTable;
  cloudflare_ingress_rules: CloudflareIngressRulesTable;
}

export type ShopRow = Selectable<ShopsTable>;
export type NewShop = Insertable<ShopsTable>;
export type SubscriptionRow = Selectable<SubscriptionsTable>;
export type WebhookEventRow = Selectable<WebhookEventsTable>;
export type GdprRequestRow = Selectable<GdprRequestsTable>;
