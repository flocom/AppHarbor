/**
 * Runtime logs contract (keeps the console Docker-free).
 *
 * Every DEPLOYER_LOGS_INTERVAL_SECONDS (default 15 s) the deployer copies the last
 * DEPLOYER_LOGS_LINES (default 500) stdout/stderr lines of each app's live container into Redis
 * (platform Redis, REDIS_URL), with every secret value of the app redacted:
 *
 *   applogs:<slug>        LIST   oldest first; each item "<ISO-8601 timestamp> <stdout|stderr> <line>"
 *                                (a line is at most 4096 characters, longer lines are truncated)
 *   applogs:<slug>:meta   HASH   container, color, deployment_id, updated_at (ISO), lines
 *
 * Both keys are replaced atomically (MULTI) and expire after APP_LOGS_TTL_SECONDS, so a stopped or
 * deleted app's logs disappear on their own. The console reads them with readAppLogs().
 */
import type { Redis } from 'ioredis';

export const APP_LOGS_TTL_SECONDS = 300;
export const APP_LOGS_MAX_LINE = 4096;
export const appLogsKey = (slug: string) => `applogs:${slug}`;
export const appLogsMetaKey = (slug: string) => `applogs:${slug}:meta`;

export interface AppLogsMeta {
  container: string;
  color: string;
  deployment_id: string;
  updated_at: string;
  lines: string;
}

export async function readAppLogs(
  redis: Redis,
  slug: string,
  limit = 200,
): Promise<{ lines: string[]; meta: AppLogsMeta | null }> {
  const n = Math.max(1, Math.min(limit, 2000));
  const [lines, meta] = await Promise.all([
    redis.lrange(appLogsKey(slug), -n, -1),
    redis.hgetall(appLogsMetaKey(slug)),
  ]);
  return { lines, meta: meta && Object.keys(meta).length ? (meta as unknown as AppLogsMeta) : null };
}
