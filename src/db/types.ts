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
}

export type ShopRow = Selectable<ShopsTable>;
export type NewShop = Insertable<ShopsTable>;
export type SubscriptionRow = Selectable<SubscriptionsTable>;
export type WebhookEventRow = Selectable<WebhookEventsTable>;
export type GdprRequestRow = Selectable<GdprRequestsTable>;
