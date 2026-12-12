import { z } from 'zod';

/**
 * Process-level environment. Per-app secrets are NOT declared here: each app config
 * names the variable holding its client secret (`client_secret_env`).
 */
const bool = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const hostname = z
  .string()
  .transform((s) => s.trim().toLowerCase().replace(/\.$/, ''))
  .pipe(
    z.string().regex(/^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/),
  );
const hostLike = z.string().regex(/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/);
const cidr = z.string().regex(/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/);
const cgroupParent = z
  .string()
  .regex(/^[A-Za-z0-9_.@-]{0,128}$/)
  .default('');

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
  /** statement_timeout of app-host / worker sessions (0 = none). Migrations are not affected. */
  PG_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(30_000),
  /** idle_in_transaction_session_timeout of app-host / worker sessions (0 = none). */
  PG_IDLE_IN_TX_TIMEOUT_MS: z.coerce.number().int().min(0).default(60_000),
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

  // ─── Platform / deployer (Netlify-like deployment of Shopify apps from GitHub) ───────────────
  /** Apps are served at https://<slug>.<PLATFORM_BASE_DOMAIN>. Required by the deployer. */
  PLATFORM_BASE_DOMAIN: hostname.optional(),
  /** Hostname of the admin console (routed by the proxy to console:3100). */
  CONSOLE_HOSTNAME: hostname.optional(),
  /** GitHub REST API base. Anything but the default is a TEST aid and is refused in production. */
  GITHUB_API_BASE: z
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .default('https://api.github.com'),
  /**
   * Cloudflare DNS automation (deployer). The tunnel token is the connector token of the
   * remotely-managed tunnel (only its account and tunnel ids are used, its secret is dropped).
   * CLOUDFLARE_API_TOKEN is a fallback for headless installs: a token saved in the console wins.
   */
  CLOUDFLARE_TUNNEL_TOKEN: z.string().optional(),
  CLOUDFLARE_API_TOKEN: z.string().max(512).optional(),
  /** TEST ONLY: Cloudflare API base override. Refused when NODE_ENV=production. */
  CLOUDFLARE_API_BASE: z
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .optional(),
  /** Repository sync interval (GitHub API polling; conditional requests keep it cheap). */
  DEPLOYER_POLL_SECONDS: z.coerce.number().int().min(5).max(86_400).default(120),
  DEPLOYER_BUILD_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(7200).default(900),
  /** Image builds running at the same time. */
  DEPLOYER_BUILD_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
  /** Jobs (of different apps) processed at the same time; jobs of one app are always sequential. */
  DEPLOYER_JOB_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  /** How long a new container has to answer its health check before the deploy fails. */
  DEPLOYER_HEALTH_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(1800).default(120),
  /** After the route switch, how long the previous container keeps serving in-flight requests. */
  DEPLOYER_DRAIN_SECONDS: z.coerce.number().int().min(0).max(600).default(10),
  /** SIGTERM grace period of an app container before SIGKILL. */
  DEPLOYER_STOP_GRACE_SECONDS: z.coerce.number().int().min(1).max(600).default(30),
  /** Images kept per app (rollback targets). */
  DEPLOYER_KEEP_IMAGES: z.coerce.number().int().min(1).max(20).default(3),
  DEPLOYER_MAX_TARBALL_MB: z.coerce.number().int().min(1).max(4096).default(200),
  DEPLOYER_MAX_SOURCE_MB: z.coerce.number().int().min(1).max(16_384).default(1024),
  DEPLOYER_WORK_DIR: z.string().default('/var/lib/appharbor/work'),
  /** Base image of the platform-provided Node.js Dockerfile (build_mode node / auto without Dockerfile). */
  DEPLOYER_NODE_IMAGE: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._/:@-]{0,254}$/)
    .default('node:22-bookworm-slim'),
  /** cgroup parent (systemd slice) for app containers / build steps. Empty = Docker default. */
  DEPLOYER_APPS_CGROUP_PARENT: cgroupParent,
  DEPLOYER_BUILD_CGROUP_PARENT: cgroupParent,
  DEPLOYER_APP_PIDS_LIMIT: z.coerce.number().int().min(16).max(65_536).default(512),
  DEPLOYER_APP_TMPFS_MB: z.coerce.number().int().min(8).max(4096).default(128),
  DEPLOYER_LOGS_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(3600).default(15),
  DEPLOYER_LOGS_LINES: z.coerce.number().int().min(10).max(5000).default(500),
  DEPLOYER_CADDY_ADMIN_SOCKET: z.string().default('/run/caddy-admin/admin.sock'),
  /** Admin sockets of every proxy instance (comma separated); overrides DEPLOYER_CADDY_ADMIN_SOCKET. */
  DEPLOYER_CADDY_ADMIN_SOCKETS: z.string().optional(),
  DEPLOYER_CADDY_APPS_FILE: z.string().default('/run/caddy-apps/apps.caddy'),
  DEPLOYER_CADDYFILE: z.string().default('/etc/caddy/Caddyfile'),
  /** Docker API endpoint of the deployer: the docker-guard socket, never the raw Docker socket. */
  DOCKER_HOST: z.string().default('unix:///run/docker-guard/docker.sock'),
  /** Compose project of the platform stack; scopes container discovery (empty = no scoping). */
  APPHARBOR_STACK_PROJECT: z
    .string()
    .regex(/^([a-z0-9][a-z0-9_-]{0,62})?$/)
    .default(''),
  /** Address pool of the per-app networks (one subnet of APPS_NETWORK_PREFIX bits per app). */
  APPS_NETWORK_POOL: cidr.default('10.213.0.0/16'),
  APPS_NETWORK_PREFIX: z.coerce.number().int().min(16).max(29).default(26),
  /** Memory available to deployed apps (sum of memory_mb of live apps), from budget.env. */
  APPS_MEM_BUDGET_MB: z.coerce.number().int().min(64).optional(),
  /** Names under which apps reach Postgres / Redis (aliases of the data front-ends in app networks). */
  APPS_PG_HOST: hostLike.default('pg'),
  APPS_PG_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  APPS_REDIS_HOST: hostLike.default('redis'),
  APPS_REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
  /** Role with CREATEDB CREATEROLE used by the deployer to create per-app databases (deployer only). */
  PG_PLATFORM_ADMIN_USER: z
    .string()
    .regex(/^[a-z_][a-z0-9_]{0,62}$/)
    .default('platform_admin'),
  PG_PLATFORM_ADMIN_PASSWORD: z.string().min(1).optional(),
  PG_PLATFORM_ADMIN_DATABASE: z
    .string()
    .regex(/^[a-z_][a-z0-9_]{0,62}$/)
    .default('postgres'),
  /** Every Redis node ("host:port,host:port"); per-app ACL users are applied on each. Default: REDIS_URL. */
  REDIS_NODES: z.string().optional(),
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
  if (parsed.data.NODE_ENV === 'production' && parsed.data.GITHUB_API_BASE !== 'https://api.github.com') {
    throw new Error('GITHUB_API_BASE must not be overridden in production');
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.CLOUDFLARE_API_BASE) {
    throw new Error('CLOUDFLARE_API_BASE must not be set in production');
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
