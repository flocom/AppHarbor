import { z } from 'zod';
import {
  ENV_KEY_RE,
  SLUG_RE,
  appHostname as sharedAppHostname,
  isValidHostname,
  validateBranch,
  validateEnvKey,
  validateEnvValue,
  validateRepoFullName,
  validateSlug,
} from '../../platform/shared/validation.js';

/**
 * Input rules of the console API (pure, unit tested). The rules shared with the deployer come
 * from src/platform/shared/validation.ts (one source of truth: what the console accepts, the
 * deployer accepts too); the console adds only stricter, UI-level limits on top. The database
 * CHECK constraints (migrations/0003_platform.sql) remain the last line of defence.
 */
export { ENV_KEY_RE, SLUG_RE };
/** Git branch names: a conservative subset of git-check-ref-format (see also validateBranch). */
export const BRANCH_RE = /^(?!\/|.*\/$|.*\/\/|.*\.\.|.*@\{|.*\.lock$|.*\.$)[A-Za-z0-9._/-]{1,200}$/;
/** Commit SHA or ref accepted for "deploy this ref" (same charset as the deploy job payload). */
export const REF_RE = /^(?:[0-9a-f]{7,40}|(?!-)[A-Za-z0-9._/-]{1,200})$/;
export const EMAIL_MAX = 254;

/** Format only (lookups of existing apps). New slugs go through slugSchema (reserved names...). */
export function isValidSlug(s: string): boolean {
  return SLUG_RE.test(s);
}

export function isValidEnvKey(k: string): boolean {
  return ENV_KEY_RE.test(k);
}

export function isValidRepo(r: string): boolean {
  if (!validateRepoFullName(r).ok) return false;
  const [owner, name] = r.split('/') as [string, string];
  return ![owner, name].some((p) => p.endsWith('.git'));
}

export function appHostname(slug: string, baseDomain: string): string {
  if (!isValidSlug(slug)) throw new Error('invalid slug');
  return sharedAppHostname(slug, baseDomain);
}

/** zod refinement from a shared validator, keeping its message. */
function shared<T>(check: (v: T) => { ok: true } | { ok: false; error: string }) {
  return (v: T, ctx: z.RefinementCtx) => {
    const r = check(v);
    if (!r.ok) ctx.addIssue({ code: 'custom', message: r.error });
  };
}

/** Relative directory inside the repository: no absolute path, no "..", no backslash. */
export function isSafeRelativePath(p: string): boolean {
  if (p === '.') return true;
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(p)) return false;
  if (p.startsWith('/')) return false;
  return !p.split('/').some((seg) => seg === '..' || seg === '');
}

/** URL path for the health check: starts with "/", no scheme/host, no spaces. */
export function isValidHealthPath(p: string): boolean {
  return /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,200}$/.test(p) && !p.startsWith('//');
}

export function normalizeEmail(e: string): string {
  return e.trim().toLowerCase();
}

/** Derive a slug suggestion from a display name. */
export function slugify(name: string): string {
  let s = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (!/^[a-z]/.test(s)) s = `app-${s}`;
  s = s.slice(0, 40).replace(/-+$/, '');
  while (s.length < 3) s += 'x';
  return s;
}

// ---- zod schemas (API inputs) ----

/** New app slugs: format + reserved names + no "--" (shared with the deployer's router). */
export const slugSchema = z.string().superRefine(shared(validateSlug));
/** Variable names that may be SET: format + not a platform-reserved name (PORT, APPHARBOR_*...). */
export const envKeySchema = z.string().superRefine(shared(validateEnvKey));
/** Variable names that may be DELETED: any well-formed key (cleans up older, reserved entries). */
export const envKeyFormatSchema = z
  .string()
  .refine(isValidEnvKey, 'invalid key (A-Z, 0-9, _; not starting with a digit)');
export const repoSchema = z.string().trim().refine(isValidRepo, 'repository must be "owner/name"');
export const branchSchema = z
  .string()
  .trim()
  .regex(BRANCH_RE, 'invalid branch name')
  .superRefine(shared(validateBranch));
export const relPathSchema = z
  .string()
  .trim()
  .refine(isSafeRelativePath, 'must be a relative path inside the repository');
export const healthPathSchema = z
  .string()
  .trim()
  .refine(isValidHealthPath, 'must be a URL path starting with /');

export const appSettingsSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  branch: branchSchema,
  root_dir: relPathSchema,
  build_mode: z.enum(['auto', 'dockerfile', 'node']),
  dockerfile_path: relPathSchema,
  port: z.number().int().min(1).max(65535),
  healthcheck_path: healthPathSchema,
  memory_mb: z.number().int().min(64).max(16384),
  cpu_millis: z.number().int().min(50).max(16000),
  auto_deploy: z.boolean(),
  wants_database: z.boolean(),
  wants_redis: z.boolean(),
});

/** A bare DNS domain (lowercased, trailing dot dropped): app domains and Cloudflare zones. */
export const domainSchema = z
  .string()
  .trim()
  .max(253)
  .transform((d) => d.toLowerCase().replace(/\.$/, ''))
  .refine(isValidHostname, 'must be a bare domain such as example.com');

/** `domain`: one of the enabled domains (PLATFORM_BASE_DOMAIN by default): the app is <slug>.<domain>. */
export const createAppSchema = appSettingsSchema
  .partial()
  .required({ name: true })
  .extend({ slug: slugSchema, repo_full_name: repoSchema, domain: domainSchema.optional() });

/** Cloudflare API tokens: 40 printable characters in practice; no whitespace, bounded. */
export const cloudflareTokenSchema = z
  .string()
  .trim()
  .min(20, 'token too short')
  .max(512, 'token too long')
  .regex(/^[A-Za-z0-9_.-]+$/, 'unexpected characters in token');

export const cloudflareDomainsSchema = z.strictObject({
  zones: z.array(domainSchema).max(50),
  default_domain: domainSchema.nullable().optional(),
});

export const updateAppSchema = appSettingsSchema.partial();

export const envChangeSchema = z.strictObject({
  set: z
    .array(
      z.strictObject({
        key: envKeySchema,
        value: z.string().superRefine(shared(validateEnvValue)),
        is_secret: z.boolean(),
      }),
    )
    .max(200)
    .default([]),
  delete: z.array(envKeyFormatSchema).max(200).default([]),
});

export const githubTokenSchema = z
  .string()
  .trim()
  .regex(
    /^(github_pat_[A-Za-z0-9_]{20,255}|gh[pousr]_[A-Za-z0-9]{30,255})$/,
    'not a GitHub token (expected github_pat_… or ghp_…)',
  );

export const emailSchema = z
  .string()
  .trim()
  .max(EMAIL_MAX)
  .pipe(z.email())
  .transform((e) => normalizeEmail(e));

export const passkeyNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[\p{L}\p{N} ._'()-]+$/u, "letters, digits, spaces and ._'()- only");

export const displayNameSchema = z.string().trim().min(1).max(80);
