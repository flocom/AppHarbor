/**
 * Validation shared by the console (writes deployed_apps / app_env_vars) and the deployer
 * (reads them). Pure functions, no Docker, no I/O: both sides import this module so they agree
 * on what is accepted. The database CHECK constraints (migrations/0003_platform.sql) are the
 * last line of defence; these rules are equal or stricter.
 */
import { posix } from 'node:path';

/** Same pattern as the deployed_apps.slug CHECK constraint (3-40 chars, DNS-label safe). */
export const SLUG_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

/**
 * Slugs that would collide with platform hostnames under PLATFORM_BASE_DOMAIN or be confusing.
 * The console must refuse them; the deployer refuses to route them.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'admin',
  'api',
  'app',
  'apps',
  'console',
  'dashboard',
  'deployer',
  'docker',
  'hub',
  'internal',
  'localhost',
  'mail',
  'mcp',
  'proxy',
  'status',
  'www',
]);

export type Result = { ok: true } | { ok: false; error: string };
const ok: Result = { ok: true };
const fail = (error: string): Result => ({ ok: false, error });

export function validateSlug(slug: string): Result {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug))
    return fail('slug must be 3-40 chars: lowercase letters, digits and "-", starting with a letter');
  if (slug.includes('--')) return fail('slug must not contain "--"');
  if (RESERVED_SLUGS.has(slug)) return fail(`slug "${slug}" is reserved`);
  return ok;
}

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Lowercase ASCII DNS name, at least two labels, no trailing dot, no wildcard. */
export function validateHostname(host: string): Result {
  if (typeof host !== 'string' || host.length < 3 || host.length > 253)
    return fail('invalid hostname length');
  const labels = host.split('.');
  if (labels.length < 2) return fail('hostname must contain a dot');
  for (const l of labels) if (!LABEL_RE.test(l)) return fail(`invalid hostname label "${l}"`);
  if (/^\d+$/.test(labels[labels.length - 1]!)) return fail('hostname must not be an IP address');
  return ok;
}

export function isValidHostname(host: string): boolean {
  return validateHostname(host).ok;
}

/** Public hostname of a deployed app: "<slug>.<PLATFORM_BASE_DOMAIN>". */
export function appHostname(slug: string, baseDomain: string): string {
  const host = `${slug}.${baseDomain.toLowerCase().replace(/\.$/, '')}`;
  const v = validateHostname(host);
  if (!v.ok) throw new Error(v.error);
  return host;
}

/** Same as the deployed_apps.repo_full_name CHECK, minus "." / ".." path tricks. */
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export function validateRepoFullName(repo: string): Result {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) return fail('repository must be "owner/name"');
  const [owner, name] = repo.split('/') as [string, string];
  for (const p of [owner, name]) if (p === '.' || p === '..') return fail('invalid repository name');
  return ok;
}

/** Subset of git check-ref-format, enough to be safe in a GitHub API URL. */
export function validateBranch(branch: string): Result {
  if (typeof branch !== 'string' || branch.length < 1 || branch.length > 200) return fail('invalid branch');
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) return fail('branch contains unsupported characters');
  if (
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.startsWith('-') ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.endsWith('.lock') ||
    branch.endsWith('.') ||
    branch.split('/').some((s) => s.startsWith('.'))
  )
    return fail('invalid branch name');
  return ok;
}

/** A full or abbreviated commit SHA. */
export const SHA_RE = /^[0-9a-f]{7,40}$/;

/**
 * A path relative to the repository root (root_dir, dockerfile_path): no absolute path, no "..",
 * no backslash/NUL/control characters. Returns the normalised form ("." for the root).
 */
export function normalizeRepoPath(p: string): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof p !== 'string' || p.length === 0 || p.length > 255) return { ok: false, error: 'invalid path' };
  if (p.includes('\\') || [...p].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f))
    return { ok: false, error: 'path contains forbidden characters' };
  if (p.startsWith('/')) return { ok: false, error: 'path must be relative to the repository root' };
  const segs = p.split('/');
  if (segs.some((s) => s === '..')) return { ok: false, error: 'path must not contain ".."' };
  const norm = posix.normalize(p).replace(/\/+$/, '');
  return { ok: true, path: norm === '' ? '.' : norm };
}

/** Health check path: absolute path (+ optional query), printable ASCII, not scheme-relative. */
export function validateHealthcheckPath(p: string): Result {
  if (typeof p !== 'string' || p.length < 1 || p.length > 512) return fail('invalid health check path');
  if (!p.startsWith('/') || p.startsWith('//')) return fail('health check path must start with a single "/"');
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*$/.test(p))
    return fail('health check path has invalid characters');
  return ok;
}

/** Same pattern as the app_env_vars.key CHECK constraint. */
export const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;

/**
 * Variables the platform always sets itself; a user value for one of these is ignored by the
 * deployer (and should be refused by the console).
 */
export const RESERVED_ENV_KEYS: ReadonlySet<string> = new Set([
  'PORT',
  'HOST',
  'NODE_ENV',
  'SHOPIFY_APP_URL',
  'DATABASE_URL',
  'REDIS_URL',
  'REDIS_KEY_PREFIX',
]);
/** Prefix reserved for platform metadata variables (APPHARBOR_APP_SLUG, ...). */
export const RESERVED_ENV_PREFIX = 'APPHARBOR_';

export const MAX_ENV_VALUE_BYTES = 32 * 1024;
export const MAX_ENV_VARS = 200;

export function validateEnvKey(key: string): Result {
  if (typeof key !== 'string' || !ENV_KEY_RE.test(key))
    return fail('variable names must match ^[A-Z_][A-Z0-9_]{0,127}$');
  if (RESERVED_ENV_KEYS.has(key) || key.startsWith(RESERVED_ENV_PREFIX))
    return fail(`${key} is set by the platform and cannot be overridden`);
  return ok;
}

export function validateEnvValue(value: string): Result {
  if (typeof value !== 'string') return fail('value must be a string');
  if (value.includes('\0')) return fail('value must not contain NUL bytes');
  if (Buffer.byteLength(value) > MAX_ENV_VALUE_BYTES) return fail('value is too long (max 32 KiB)');
  return ok;
}

/** Limits accepted for an app's resources (same bounds as the DB CHECK constraints). */
export function validateResources(memoryMb: number, cpuMillis: number): Result {
  if (!Number.isInteger(memoryMb) || memoryMb < 64 || memoryMb > 16384)
    return fail('memory_mb must be 64-16384');
  if (!Number.isInteger(cpuMillis) || cpuMillis < 50 || cpuMillis > 16000)
    return fail('cpu_millis must be 50-16000');
  return ok;
}

/** Postgres role / database name used for an app (slug hyphens become underscores). */
export function appDbIdentifier(slug: string): string {
  if (!SLUG_RE.test(slug)) throw new Error('invalid slug');
  return `app_${slug.replace(/-/g, '_')}`;
}

/** Redis ACL user and key prefix of an app. */
export function appRedisUser(slug: string): string {
  if (!SLUG_RE.test(slug)) throw new Error('invalid slug');
  return `app_${slug}`;
}
export function appRedisKeyPrefix(slug: string): string {
  if (!SLUG_RE.test(slug)) throw new Error('invalid slug');
  return `app:${slug}:`;
}

/** Docker object names derived from the slug. */
export const appNetworkName = (slug: string) => `appnet-${slug}`;
export const appContainerName = (slug: string, color: 'blue' | 'green') => `appharbor-app-${slug}-${color}`;
export const appImageRepo = (slug: string) => `appharbor-app/${slug}`;
