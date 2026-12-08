/**
 * Environment of an app container, and the memory budget check. Pure functions.
 *
 * Precedence: platform defaults (HOME, npm cache...) < user variables (app_env_vars) < platform
 * variables (PORT, HOST, NODE_ENV, SHOPIFY_APP_URL, DATABASE_URL, REDIS_URL, REDIS_KEY_PREFIX,
 * APPHARBOR_*), which the user cannot override.
 */
import { ENV_KEY_RE, RESERVED_ENV_KEYS, RESERVED_ENV_PREFIX } from '../shared/validation.js';

export interface UserVar {
  key: string;
  value: string;
  is_secret: boolean;
}

export interface PlatformEnvInput {
  slug: string;
  hostname: string;
  port: number;
  deploymentId: string;
  commitSha: string | null;
  databaseUrl?: string;
  redisUrl?: string;
  redisKeyPrefix?: string;
}

export interface BuiltEnv {
  env: Record<string, string>;
  /** User keys dropped because the platform owns them (or the name is invalid). */
  ignored: string[];
  /** Values to redact from every log line of this app. */
  secrets: string[];
}

const DEFAULTS: Record<string, string> = {
  HOME: '/tmp',
  NPM_CONFIG_CACHE: '/tmp/.npm',
  NPM_CONFIG_UPDATE_NOTIFIER: 'false',
  TMPDIR: '/tmp',
};

export function buildAppEnv(user: UserVar[], p: PlatformEnvInput): BuiltEnv {
  const env: Record<string, string> = { ...DEFAULTS };
  const ignored: string[] = [];
  const secrets: string[] = [];
  for (const v of user) {
    if (
      !ENV_KEY_RE.test(v.key) ||
      RESERVED_ENV_KEYS.has(v.key) ||
      v.key.startsWith(RESERVED_ENV_PREFIX) ||
      v.value.includes('\0')
    ) {
      ignored.push(v.key);
      continue;
    }
    env[v.key] = v.value;
    if (v.is_secret) secrets.push(v.value);
  }
  Object.assign(env, {
    PORT: String(p.port),
    HOST: '0.0.0.0',
    NODE_ENV: 'production',
    SHOPIFY_APP_URL: `https://${p.hostname}`,
    APPHARBOR_APP_SLUG: p.slug,
    APPHARBOR_DEPLOYMENT_ID: p.deploymentId,
    APPHARBOR_COMMIT_SHA: p.commitSha ?? '',
  });
  if (p.databaseUrl) {
    env.DATABASE_URL = p.databaseUrl;
    secrets.push(p.databaseUrl);
  }
  if (p.redisUrl) {
    env.REDIS_URL = p.redisUrl;
    env.REDIS_KEY_PREFIX = p.redisKeyPrefix ?? '';
    secrets.push(p.redisUrl);
  }
  return { env, ignored, secrets };
}

export function envToList(env: Record<string, string>): string[] {
  return Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
}

export interface BudgetApp {
  id: string;
  memory_mb: number;
  /** Counts toward the budget: it has (or will have) a live container. */
  live: boolean;
}

/**
 * Sum of memory_mb of the live apps, with the app being deployed counted once (its blue/green
 * overlap during a deploy is transient and not counted twice).
 */
export function checkMemoryBudget(
  apps: BudgetApp[],
  deploying: { id: string; memory_mb: number },
  budgetMb: number,
): { ok: true; usedMb: number } | { ok: false; usedMb: number; error: string } {
  const others = apps.filter((a) => a.live && a.id !== deploying.id).reduce((s, a) => s + a.memory_mb, 0);
  const usedMb = others + deploying.memory_mb;
  if (usedMb > budgetMb)
    return {
      ok: false,
      usedMb,
      error: `memory budget exceeded: live apps use ${others} MB, this app needs ${deploying.memory_mb} MB, budget is ${budgetMb} MB (APPS_MEM_BUDGET_MB)`,
    };
  return { ok: true, usedMb };
}
