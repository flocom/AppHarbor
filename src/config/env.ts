import { z } from 'zod';

/**
 * Process-level environment. Per-app secrets are NOT declared here: each app config
 * names the variable holding its client secret (`client_secret_env`).
 */
const bool = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

export const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /** Public base URL served by Cloudflare Tunnel, e.g. https://apps.example.com (no trailing slash). */
  PUBLIC_URL: z.url().transform((u) => u.replace(/\/+$/, '')),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  APPS_DIR: z.string().default('./apps'),
  /**
   * Comma-separated key ring for AES-256-GCM token encryption: "<id>:<base64 32 bytes>,...".
   * The FIRST key encrypts; all keys decrypt. See README "Key rotation".
   */
  TOKEN_ENCRYPTION_KEYS: z.string().min(1),
  APPS_WATCH: bool.default(true),
  /** Global request rate limit per client IP per minute (all apps). */
  GLOBAL_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
  /** Maximum accepted request body size, bytes. */
  MAX_BODY_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(256 * 1024),
  PG_POOL_MAX: z.coerce.number().int().positive().default(5),
  /** Number of HTTP worker processes (cluster). 0 = derive from BUDGET_CPU. */
  APP_HOST_WORKERS: z.coerce.number().int().min(0).default(0),
  BUDGET_CPU: z.coerce.number().positive().optional(),
  /**
   * Graceful shutdown: how long a process keeps serving (with /healthz = 503) after SIGTERM so the
   * reverse proxy can take it out of rotation before it stops accepting connections.
   */
  DRAIN_DELAY_MS: z.coerce.number().int().min(0).default(5000),
  /** Hard cap on graceful shutdown (in-flight requests / running jobs), after the drain delay. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  /** Run quota/consolidation crons in the worker process. */
  CRON_ENABLED: bool.default(true),
  /** Days after which GDPR requests must be completed (Shopify: 30 days). */
  GDPR_DEADLINE_DAYS: z.coerce.number().int().positive().default(30),
  /**
   * TEST ONLY: override Shopify hosts (Admin API + token endpoint) with a mock server.
   * Refused when NODE_ENV=production.
   */
  SHOPIFY_API_BASE_OVERRIDE: z.url().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.SHOPIFY_API_BASE_OVERRIDE) {
    throw new Error('SHOPIFY_API_BASE_OVERRIDE must not be set in production');
  }
  return parsed.data;
}

export function env(): Env {
  cached ??= loadEnv();
  return cached;
}

/** For tests. */
export function setEnv(e: Env): void {
  cached = e;
}
