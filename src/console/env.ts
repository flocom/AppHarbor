import { z } from 'zod';

/**
 * Environment of the admin console (service `console`, src/console/server.ts).
 * Kept separate from src/config/env.ts: the console does not need PUBLIC_URL / APPS_DIR and has
 * its own, stricter settings.
 */
const flag = z
  .enum(['1', '0', 'true', 'false', 'yes', 'no', ''])
  .transform((v) => v === '1' || v === 'true' || v === 'yes');

const HOSTNAME_RE =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** Cloudflare Zero Trust team domain, e.g. "myteam.cloudflareaccess.com". */
const TEAM_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;

export const ConsoleEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CONSOLE_PORT: z.coerce.number().int().min(1).max(65535).default(3100),
  /** Public hostname of the console (Cloudflare Access application), e.g. console.example.com. */
  CONSOLE_HOSTNAME: z
    .string()
    .transform((s) => s.trim().toLowerCase())
    .pipe(z.string().regex(HOSTNAME_RE, 'CONSOLE_HOSTNAME must be a bare hostname (no scheme, no port)')),
  /** App-host public URL (optional): its host can never be claimed by an app. */
  PUBLIC_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  /** Base domain of the deployed apps: <slug>.<PLATFORM_BASE_DOMAIN>. */
  PLATFORM_BASE_DOMAIN: z
    .string()
    .transform((s) => s.trim().toLowerCase())
    .pipe(z.string().regex(HOSTNAME_RE, 'PLATFORM_BASE_DOMAIN must be a bare domain')),
  CF_ACCESS_TEAM_DOMAIN: z
    .string()
    .transform((s) =>
      s
        .trim()
        .toLowerCase()
        .replace(/^https:\/\//, '')
        .replace(/\/+$/, ''),
    )
    .pipe(
      z.string().regex(TEAM_DOMAIN_RE, 'CF_ACCESS_TEAM_DOMAIN must look like <team>.cloudflareaccess.com'),
    )
    .optional(),
  /** "Application Audience (AUD) Tag" of the Cloudflare Access application. */
  CF_ACCESS_AUD: z
    .string()
    .regex(/^[A-Za-z0-9]{16,128}$/, 'CF_ACCESS_AUD must be the AUD tag (hex)')
    .optional(),
  /**
   * DEVELOPMENT ONLY: skip the Cloudflare Access check and use CONSOLE_DEV_ACCESS_EMAIL as the
   * Access identity. Refused when NODE_ENV=production.
   */
  CONSOLE_DEV_INSECURE_NO_ACCESS: flag.default(false),
  CONSOLE_DEV_ACCESS_EMAIL: z.email().optional(),
  /**
   * DEVELOPMENT ONLY: origin used for WebAuthn and the CSRF check instead of
   * https://CONSOLE_HOSTNAME (e.g. http://localhost:3100). Refused when NODE_ENV=production.
   */
  CONSOLE_DEV_ORIGIN: z.url().optional(),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  TOKEN_ENCRYPTION_KEYS: z.string().min(1),
  PG_POOL_MAX: z.coerce.number().int().positive().max(20).default(3),
  /** Requests per minute per client IP on the whole console. */
  CONSOLE_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(300),
  /** Requests per minute per (email, IP) on the login / enrollment / step-up endpoints. */
  CONSOLE_LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(20),
  /** Directory of the built front-end (default: <dist>/console/public). */
  CONSOLE_STATIC_DIR: z.string().optional(),
  /** TEST/DEV ONLY: GitHub API base URL override. Refused when NODE_ENV=production. */
  GITHUB_API_BASE: z
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .optional(),
  /**
   * Optional Cloudflare API token for headless installs (a token saved in Settings wins). Same
   * value as the deployer's CLOUDFLARE_API_TOKEN.
   */
  CLOUDFLARE_API_TOKEN: z.preprocess((v) => (v === '' ? undefined : v), z.string().max(512).optional()),
  /** TEST/DEV ONLY: Cloudflare API base URL override. Refused when NODE_ENV=production. */
  CLOUDFLARE_API_BASE: z
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .optional(),
  DRAIN_DELAY_MS: z.coerce.number().int().min(0).default(3000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  /** Absolute lifetime of an AI connector grant approved in the console (MCP server). */
  MCP_GRANT_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
});

export type ConsoleEnv = z.infer<typeof ConsoleEnvSchema> & {
  /** Expected browser origin (https://CONSOLE_HOSTNAME unless CONSOLE_DEV_ORIGIN). */
  origin: string;
  /** WebAuthn relying party id (CONSOLE_HOSTNAME, or the dev origin's hostname). */
  rpId: string;
  /** True when the Cloudflare Access check is disabled (dev/test only). */
  accessDisabled: boolean;
};

export function loadConsoleEnv(source: NodeJS.ProcessEnv = process.env): ConsoleEnv {
  const parsed = ConsoleEnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid console environment: ${issues}`);
  }
  const e = parsed.data;
  const prod = e.NODE_ENV === 'production';
  if (prod && e.CONSOLE_DEV_INSECURE_NO_ACCESS)
    throw new Error('CONSOLE_DEV_INSECURE_NO_ACCESS is refused when NODE_ENV=production');
  if (prod && e.CONSOLE_DEV_ORIGIN) throw new Error('CONSOLE_DEV_ORIGIN is refused when NODE_ENV=production');
  if (prod && e.GITHUB_API_BASE) throw new Error('GITHUB_API_BASE is refused when NODE_ENV=production');
  if (prod && e.CLOUDFLARE_API_BASE)
    throw new Error('CLOUDFLARE_API_BASE is refused when NODE_ENV=production');
  const accessDisabled = e.CONSOLE_DEV_INSECURE_NO_ACCESS;
  if (accessDisabled) {
    if (!e.CONSOLE_DEV_ACCESS_EMAIL)
      throw new Error('CONSOLE_DEV_INSECURE_NO_ACCESS=1 requires CONSOLE_DEV_ACCESS_EMAIL');
  } else if (!e.CF_ACCESS_TEAM_DOMAIN || !e.CF_ACCESS_AUD) {
    throw new Error('CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD are required (Cloudflare Access)');
  }
  let origin = `https://${e.CONSOLE_HOSTNAME}`;
  let rpId = e.CONSOLE_HOSTNAME;
  if (e.CONSOLE_DEV_ORIGIN) {
    const u = new URL(e.CONSOLE_DEV_ORIGIN);
    origin = u.origin;
    rpId = u.hostname;
  }
  return { ...e, origin, rpId, accessDisabled };
}
