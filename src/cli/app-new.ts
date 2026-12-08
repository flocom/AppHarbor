/**
 * Scaffold a new app: apps/<slug>.json + apps/<slug>/web + apps/<slug>/shopify.app.toml.example.
 * Usage: npm run app:new <slug> [--name "My App"] [--client-id xxx] [--handle my-app] [--force]
 * Env: APPS_DIR (default ./apps), PUBLIC_URL (used to print the URLs to paste in the Dev Dashboard).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AppConfigSchema, SLUG_RE, type AppConfig } from '../config/app-schema.js';

export const DEFAULT_PUBLIC_URL = 'https://apps.example.com';
export const DEFAULT_TEMPLATES_DIR = fileURLToPath(new URL('../../templates/app', import.meta.url));
const HANDLE_RE = /^[a-z0-9-]{1,80}$/;
const CONFIG_EXTS = ['.json', '.yaml', '.yml'] as const;

export interface GenerateOptions {
  slug: string;
  name?: string;
  clientId?: string;
  handle?: string;
  force?: boolean;
  /** Target apps directory. Default: env APPS_DIR or ./apps. */
  appsDir?: string;
  /** Template directory (config.json + web/). Default: <repo>/templates/app. */
  templatesDir?: string;
  /** Public base URL of the host. Default: env PUBLIC_URL or https://apps.example.com. */
  publicUrl?: string;
}

export interface GenerateResult {
  config: AppConfig;
  configFile: string;
  /** Absolute paths of written files. */
  files: string[];
  /** Conflicting config files removed because of --force. */
  removed: string[];
  publicUrl: string;
  publicUrlIsDefault: boolean;
  checklist: string;
}

export class AppNewError extends Error {}

/** "my-app" -> "MY_APP_CLIENT_SECRET" (prefixed with APP_ when the slug starts with a digit). */
export function secretEnvName(slug: string): string {
  const base = slug.toUpperCase().replace(/-/g, '_');
  return `${/^[A-Z]/.test(base) ? '' : 'APP_'}${base}_CLIENT_SECRET`;
}

/** "my-app" -> "My App" */
export function defaultName(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export interface AppUrls {
  appUrl: string;
  webhooksUrl: string;
  proxyUrl: string;
  proxyPrefix: 'apps';
  proxySubpath: string;
}

export function appUrls(publicUrl: string, slug: string): AppUrls {
  const base = publicUrl.replace(/\/+$/, '');
  return {
    appUrl: `${base}/${slug}/`,
    webhooksUrl: `${base}/${slug}/webhooks`,
    proxyUrl: `${base}/${slug}/proxy`,
    proxyPrefix: 'apps',
    proxySubpath: slug,
  };
}

const tomlString = (s: string): string => JSON.stringify(s);

/** Shopify CLI app configuration (shopify.app.toml) matching the host's routes. */
export function renderShopifyAppToml(config: AppConfig, publicUrl: string): string {
  const u = appUrls(publicUrl, config.slug);
  // The app proxy needs the write_app_proxy scope.
  const scopes = [...new Set([...config.scopes, 'write_app_proxy'])].join(',');
  return `# Shopify CLI app configuration for "${config.name}" (served by the Shopify App Host).
# Copy to shopify.app.toml in a Shopify CLI project and run \`shopify app deploy\`,
# or paste the same values in the Dev Dashboard.
#
# Billing uses Shopify App Pricing (managed pricing): plans are created in the Partner Dashboard
# and there is no billing code in the app. Plan names must match \`shopify_plan_names\` in apps/${config.slug}.json.

client_id = ${tomlString(config.client_id)}
name = ${tomlString(config.name)}
# Must equal \`app_handle\` in apps/${config.slug}.json.
handle = ${tomlString(config.app_handle)}
application_url = ${tomlString(u.appUrl)}
embedded = true

[access_scopes]
scopes = ${tomlString(scopes)}

[webhooks]
api_version = ${tomlString(config.api_version)}

[[webhooks.subscriptions]]
topics = [ "app/uninstalled", "app_subscriptions/update" ]
uri = ${tomlString(u.webhooksUrl)}

[[webhooks.subscriptions]]
compliance_topics = [ "customers/data_request", "customers/redact", "shop/redact" ]
uri = ${tomlString(u.webhooksUrl)}

# Storefront requests to https://{shop}/${u.proxyPrefix}/${u.proxySubpath}/* are signed by Shopify
# and forwarded to ${u.proxyUrl}/*
[app_proxy]
url = ${tomlString(u.proxyUrl)}
prefix = ${tomlString(u.proxyPrefix)}
subpath = ${tomlString(u.proxySubpath)}
`;
}

export function buildChecklist(
  config: AppConfig,
  publicUrl: string,
  publicUrlIsDefault: boolean,
  appsDirLabel: string,
): string {
  const u = appUrls(publicUrl, config.slug);
  const planNames = Object.entries(config.plans)
    .map(
      ([key, p]) =>
        `      - ${key}: ${p.shopify_plan_names.length ? p.shopify_plan_names.map((n) => `"${n}"`).join(', ') : '(default plan, no subscription)'}`,
    )
    .join('\n');
  const lines = [
    `Next steps for "${config.name}" (${config.slug}):`,
    '',
    '1. Secret: add this line to .env (paste the client secret from the Dev Dashboard; never commit it):',
    `      ${config.client_secret_env}=`,
    '   Env vars are read at startup, so then apply it with a rolling restart (no downtime):',
    '      scripts/auto-update.sh --force',
    '',
    `2. Config: edit ${appsDirLabel}/${config.slug}.json — set client_id to the app's Client ID${config.client_id.startsWith('replace-with-') ? ' (still a placeholder)' : ''}.`,
    '   Config files hot-reload; no restart is needed after editing them.',
    '',
    `3. Dev Dashboard / Partner Dashboard URLs${publicUrlIsDefault ? ` (PUBLIC_URL is not set: using ${DEFAULT_PUBLIC_URL}, replace it with your real host)` : ''}:`,
    `      App URL:           ${u.appUrl}`,
    '      Embedded in admin: yes (embedded = true)',
    `      Webhooks endpoint: ${u.webhooksUrl}`,
    '        topics: app/uninstalled, app_subscriptions/update',
    '        compliance: customers/data_request, customers/redact, shop/redact',
    `      App proxy URL:     ${u.proxyUrl}`,
    `        prefix: ${u.proxyPrefix}   subpath: ${u.proxySubpath}   (storefront path /${u.proxyPrefix}/${u.proxySubpath})`,
    `   The same values are in ${appsDirLabel}/${config.slug}/shopify.app.toml.example (Shopify CLI format).`,
    '',
    `4. App handle: app_handle in the config ("${config.app_handle}") must equal the app's handle in the Dev Dashboard.`,
    '',
    '5. Pricing: enable Shopify App Pricing (managed pricing) in the Partner Dashboard and create plans',
    '   whose names match shopify_plan_names in the config:',
    planNames,
  ];
  return lines.join('\n');
}

function fillPlaceholders(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === 'string') return value.replace(/__([A-Z_]+?)__/g, (m, k: string) => vars[k] ?? m);
  if (Array.isArray(value)) return value.map((v) => fillPlaceholders(v, vars));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillPlaceholders(v, vars)]));
  }
  return value;
}

export function generateApp(opts: GenerateOptions): GenerateResult {
  const slug = opts.slug;
  if (!SLUG_RE.test(slug))
    throw new AppNewError(
      `invalid slug "${slug}": lowercase letters, digits and dashes, max 40, no leading/trailing dash`,
    );
  const handle = opts.handle ?? slug;
  if (!HANDLE_RE.test(handle))
    throw new AppNewError(`invalid handle "${handle}": lowercase letters, digits and dashes`);

  const appsDir = resolve(opts.appsDir ?? process.env.APPS_DIR ?? './apps');
  const templatesDir = resolve(opts.templatesDir ?? DEFAULT_TEMPLATES_DIR);
  const envUrl = opts.publicUrl ?? process.env.PUBLIC_URL;
  const publicUrlIsDefault = !envUrl;
  const publicUrl = (envUrl || DEFAULT_PUBLIC_URL).replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/.test(publicUrl)) throw new AppNewError(`invalid PUBLIC_URL "${publicUrl}"`);

  const configFile = join(appsDir, `${slug}.json`);
  const appDir = join(appsDir, slug);
  const conflicts = [...CONFIG_EXTS.map((e) => join(appsDir, `${slug}${e}`)), appDir].filter((p) =>
    existsSync(p),
  );
  if (conflicts.length && !opts.force) {
    throw new AppNewError(
      `app "${slug}" already exists (${conflicts.map((p) => relative(process.cwd(), p) || p).join(', ')}); use --force to overwrite`,
    );
  }

  const templateFile = join(templatesDir, 'config.json');
  const templateWeb = join(templatesDir, 'web');
  if (!existsSync(templateFile) || !existsSync(templateWeb))
    throw new AppNewError(`template not found in ${templatesDir}`);

  const raw = JSON.parse(readFileSync(templateFile, 'utf8')) as unknown;
  const filled = fillPlaceholders(raw, {
    SLUG: slug,
    NAME: opts.name?.trim() || defaultName(slug),
    CLIENT_ID: opts.clientId ?? `replace-with-${slug}-client-id`,
    SECRET_ENV: secretEnvName(slug),
    APP_HANDLE: handle,
  });

  // Validate before writing anything.
  const parsed = AppConfigSchema.safeParse(filled);
  if (!parsed.success) {
    throw new AppNewError(
      `generated config is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`,
    );
  }
  const config = parsed.data;

  const removed: string[] = [];
  for (const p of conflicts) {
    if (p !== configFile && p !== appDir) {
      rmSync(p); // e.g. apps/<slug>.yaml would duplicate the slug next to the new .json
      removed.push(p);
    }
  }

  mkdirSync(appDir, { recursive: true });
  // Write the filled template (not the zod output) so defaults stay implicit and the file stays short.
  writeFileSync(configFile, `${JSON.stringify(filled, null, 2)}\n`);
  const webDir = join(appDir, 'web');
  cpSync(templateWeb, webDir, { recursive: true, force: true });
  const tomlFile = join(appDir, 'shopify.app.toml.example');
  writeFileSync(tomlFile, renderShopifyAppToml(config, publicUrl));

  const webFiles = listFiles(webDir);
  const appsDirLabel = relative(process.cwd(), appsDir) || '.';
  return {
    config,
    configFile,
    files: [configFile, ...webFiles, tomlFile],
    removed,
    publicUrl,
    publicUrlIsDefault,
    checklist: buildChecklist(
      config,
      publicUrl,
      publicUrlIsDefault,
      appsDirLabel.startsWith('..') ? appsDir : appsDirLabel,
    ),
  };
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

export function parseArgs(argv: string[]): GenerateOptions {
  const positional: string[] = [];
  const opts: Partial<GenerateOptions> = {};
  const takeValue = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new AppNewError(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const [flag, inline] =
      a.startsWith('--') && a.includes('=')
        ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]
        : [a, undefined];
    const value = (): string => {
      if (inline !== undefined) return inline;
      const v = takeValue(i, flag);
      i++;
      return v;
    };
    switch (flag) {
      case '--name':
        opts.name = value();
        break;
      case '--client-id':
        opts.clientId = value();
        break;
      case '--handle':
        opts.handle = value();
        break;
      case '--force':
        opts.force = true;
        break;
      case '-h':
      case '--help':
        throw new AppNewError(USAGE);
      default:
        if (flag.startsWith('-')) throw new AppNewError(`unknown option ${flag}\n${USAGE}`);
        positional.push(a);
    }
  }
  if (positional.length !== 1) throw new AppNewError(USAGE);
  return { ...opts, slug: positional[0]! };
}

const USAGE = 'Usage: npm run app:new <slug> [--name "My App"] [--client-id xxx] [--handle my-app] [--force]';

export function main(argv: string[] = process.argv.slice(2)): number {
  try {
    const result = generateApp(parseArgs(argv));
    const rel = (p: string) => relative(process.cwd(), p) || p;
    const out = [`Created app "${result.config.slug}":`, ...result.files.map((f) => `  + ${rel(f)}`)];
    if (result.removed.length)
      out.push(...result.removed.map((f) => `  - ${rel(f)} (removed: replaced by --force)`));
    out.push('', result.checklist, '');
    process.stdout.write(out.join('\n'));
    return 0;
  } catch (e) {
    if (e instanceof AppNewError) {
      process.stderr.write(`${e.message}\n`);
      return 1;
    }
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
