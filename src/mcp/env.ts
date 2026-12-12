import { z } from 'zod';

/**
 * Environment of the remote MCP server (service `mcp`, src/cli/mcp.ts). The MCP server is an
 * OAuth 2.1 authorization server + resource server on the console's host, under the /mcp prefix
 * (https://CONSOLE_HOSTNAME/mcp, plus the two RFC 8414 / RFC 9728 well-known documents of that
 * path), which the proxy routes to it and which a Cloudflare Access Bypass application leaves
 * public. Its consent page and its approvals are console pages on the same host, which stay behind
 * Cloudflare Access + passkey.
 *
 * MCP_HOSTNAME (the former dedicated hostname) is no longer read: a value left in .env is ignored.
 */
const HOSTNAME_RE =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const hostname = (name: string) =>
  z
    .string()
    .transform((s) => s.trim().toLowerCase())
    .pipe(z.string().regex(HOSTNAME_RE, `${name} must be a bare hostname (no scheme, no port)`));

/** Official callback of the hosted Claude apps (claude.ai, Desktop, mobile, Cowork). */
export const DEFAULT_REDIRECT_URIS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
];
/** Browser origins allowed to call /mcp (requests without an Origin header are not affected). */
export const DEFAULT_ALLOWED_ORIGINS = ['https://claude.ai', 'https://claude.com'];

const list = (fallback: string[]) =>
  z
    .string()
    .optional()
    .transform((s) =>
      s === undefined || s.trim() === ''
        ? fallback
        : s
            .split(/[\s,]+/)
            .map((x) => x.trim())
            .filter(Boolean),
    );

export const McpEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MCP_PORT: z.coerce.number().int().min(1).max(65535).default(3200),
  /**
   * Console hostname: the MCP server lives under https://CONSOLE_HOSTNAME/mcp (public paths), its
   * consent page and approvals are console pages of the same host (behind Cloudflare Access).
   */
  CONSOLE_HOSTNAME: hostname('CONSOLE_HOSTNAME'),
  PUBLIC_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  PLATFORM_BASE_DOMAIN: hostname('PLATFORM_BASE_DOMAIN'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  TOKEN_ENCRYPTION_KEYS: z.string().min(1),
  PG_POOL_MAX: z.coerce.number().int().positive().max(20).default(3),
  /** Exact redirect URIs a client may register (Dynamic Client Registration). */
  MCP_ALLOWED_REDIRECT_URIS: list(DEFAULT_REDIRECT_URIS),
  /** Browser origins accepted on /mcp when an Origin header is present. */
  MCP_ALLOWED_ORIGINS: list(DEFAULT_ALLOWED_ORIGINS),
  /** Access token lifetime, seconds (default 1 hour, max 1 day). */
  MCP_ACCESS_TOKEN_TTL: z.coerce.number().int().min(60).max(86_400).default(3600),
  /** Absolute lifetime of a connector (grant) and its refresh tokens, days (default 30, max 90). */
  MCP_GRANT_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  /** Maximum number of registered OAuth clients (unused ones are pruned first). */
  MCP_MAX_CLIENTS: z.coerce.number().int().min(1).max(10_000).default(50),
  /** Tool calls per minute per connector. */
  MCP_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  /** Requests per minute per client IP on the OAuth endpoints (register, authorize, token). */
  MCP_OAUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(30),
  /** Requests per minute per client IP on the whole service. */
  MCP_IP_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
  /** Concurrent /mcp requests per process (503 above), and per connector (429 above). */
  MCP_MAX_CONCURRENT: z.coerce.number().int().min(1).max(256).default(16),
  MCP_MAX_CONCURRENT_PER_GRANT: z.coerce.number().int().min(1).max(64).default(4),
  /** Per-request time limit of /mcp, milliseconds. */
  MCP_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
  /** TEST/DEV ONLY: GitHub API base URL override. Refused when NODE_ENV=production. */
  GITHUB_API_BASE: z
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .optional(),
  /** TEST/DEV ONLY: Cloudflare API base URL override. Refused when NODE_ENV=production. */
  CLOUDFLARE_API_BASE: z
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .optional(),
  DRAIN_DELAY_MS: z.coerce.number().int().min(0).default(3000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
});

export type McpEnv = z.infer<typeof McpEnvSchema> & {
  /** CONSOLE_HOSTNAME (lowercase): the only Host header served. */
  host: string;
  /** https://CONSOLE_HOSTNAME: origin of every endpoint (shared with the console). */
  consoleOrigin: string;
  /** OAuth issuer (RFC 8414 path issuer): https://CONSOLE_HOSTNAME/mcp. */
  issuer: string;
  /** Canonical resource identifier (RFC 8707 / RFC 9728): https://CONSOLE_HOSTNAME/mcp. */
  resource: string;
  /** Loopback redirect URIs (any port) accepted: never in production. */
  allowLoopback: boolean;
};

export function isLoopbackRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return (
      u.protocol === 'http:' &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

function validRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'https:' && !u.hash && !u.username && !u.password && u.toString() === uri;
  } catch {
    return false;
  }
}

export function loadMcpEnv(source: NodeJS.ProcessEnv = process.env): McpEnv {
  // Unknown keys (e.g. a leftover MCP_HOSTNAME) are dropped by the schema.
  const parsed = McpEnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid MCP environment: ${issues}`);
  }
  const e = parsed.data;
  const prod = e.NODE_ENV === 'production';
  if (prod && e.GITHUB_API_BASE) throw new Error('GITHUB_API_BASE is refused when NODE_ENV=production');
  if (prod && e.CLOUDFLARE_API_BASE)
    throw new Error('CLOUDFLARE_API_BASE is refused when NODE_ENV=production');
  for (const uri of e.MCP_ALLOWED_REDIRECT_URIS)
    if (!validRedirect(uri)) throw new Error(`MCP_ALLOWED_REDIRECT_URIS: not an absolute https URL: ${uri}`);
  for (const o of e.MCP_ALLOWED_ORIGINS) {
    let ok: boolean;
    try {
      ok = new URL(o).origin === o;
    } catch {
      ok = false;
    }
    if (!ok) throw new Error(`MCP_ALLOWED_ORIGINS: not an origin (scheme://host[:port]): ${o}`);
  }
  const consoleOrigin = `https://${e.CONSOLE_HOSTNAME}`;
  return {
    ...e,
    host: e.CONSOLE_HOSTNAME,
    consoleOrigin,
    issuer: `${consoleOrigin}/mcp`,
    resource: `${consoleOrigin}/mcp`,
    allowLoopback: !prod,
  };
}
