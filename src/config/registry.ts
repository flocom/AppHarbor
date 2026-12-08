import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { AppConfigSchema, type LoadedApp } from './app-schema.js';
import { logger } from '../lib/logger.js';

export interface LoadResult {
  apps: Map<string, LoadedApp>;
  errors: { file: string; error: string }[];
}

const CONFIG_EXT = new Set(['.json', '.yaml', '.yml']);

/** Parse + validate one file. Throws a readable error. */
export function loadAppFile(
  file: string,
  appsDir: string,
  envSource: NodeJS.ProcessEnv = process.env,
): LoadedApp {
  const raw = readFileSync(file, 'utf8');
  let data: unknown;
  try {
    data = extname(file) === '.json' ? JSON.parse(raw) : parseYaml(raw);
  } catch (e) {
    throw new Error(`parse error: ${(e as Error).message}`, { cause: e });
  }
  if (data && typeof data === 'object' && 'client_secret' in data) {
    throw new Error('client_secret must never be written in the file; use client_secret_env');
  }
  const parsed = AppConfigSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
    );
  }
  const config = parsed.data;
  const expectedSlug = basename(file, extname(file));
  if (config.slug !== expectedSlug)
    throw new Error(`slug "${config.slug}" must match file name "${expectedSlug}"`);
  const secret = envSource[config.client_secret_env];
  if (!secret || secret.length < 16)
    throw new Error(`env var ${config.client_secret_env} (client secret) is missing or too short`);
  const webDir = resolve(appsDir, config.web_dir ?? join(config.slug, 'web'));
  return {
    config,
    secret,
    webDir,
    file,
    hash: createHash('sha256').update(raw).update(secret).digest('hex'),
  };
}

/** Load every config in the directory. An invalid file is skipped with a clear log line. */
export function loadAllApps(appsDir: string, envSource: NodeJS.ProcessEnv = process.env): LoadResult {
  const apps = new Map<string, LoadedApp>();
  const errors: LoadResult['errors'] = [];
  let entries: string[];
  try {
    entries = readdirSync(appsDir);
  } catch (e) {
    errors.push({ file: appsDir, error: `cannot read apps directory: ${(e as Error).message}` });
    return { apps, errors };
  }
  for (const name of entries.sort()) {
    const file = join(appsDir, name);
    if (!CONFIG_EXT.has(extname(name)) || name.startsWith('.') || name.endsWith('.schema.json')) continue;
    try {
      if (!statSync(file).isFile()) continue;
      const app = loadAppFile(file, appsDir, envSource);
      if (apps.has(app.config.slug)) throw new Error(`duplicate slug "${app.config.slug}"`);
      const dupClient = [...apps.values()].find((a) => a.config.client_id === app.config.client_id);
      if (dupClient) throw new Error(`client_id already used by app "${dupClient.config.slug}"`);
      apps.set(app.config.slug, app);
    } catch (e) {
      errors.push({ file, error: (e as Error).message });
    }
  }
  return { apps, errors };
}

type Listener = (apps: ReadonlyMap<string, LoadedApp>) => void;

/**
 * In-memory registry of loaded apps, reloaded on file changes (hot reload).
 * A broken file never takes the other apps down: the previous valid version of that app
 * is dropped (so a half-edited config can't serve with stale secrets) and logged.
 */
export class AppRegistry {
  private apps: Map<string, LoadedApp> = new Map();
  private listeners: Listener[] = [];
  private watcher: { close(): Promise<void> } | undefined;
  private reloadTimer: NodeJS.Timeout | undefined;

  constructor(
    readonly appsDir: string,
    private readonly envSource: NodeJS.ProcessEnv = process.env,
  ) {}

  get(slug: string): LoadedApp | undefined {
    return this.apps.get(slug);
  }

  all(): LoadedApp[] {
    return [...this.apps.values()];
  }

  onChange(l: Listener): void {
    this.listeners.push(l);
  }

  reload(): LoadResult {
    const result = loadAllApps(this.appsDir, this.envSource);
    for (const err of result.errors)
      logger.error({ file: err.file, err: err.error }, 'app config rejected (ignored)');
    const before = new Set(this.apps.keys());
    for (const [slug, app] of result.apps) {
      const prev = this.apps.get(slug);
      if (!prev) logger.info({ slug, file: app.file }, 'app loaded');
      else if (prev.hash !== app.hash) logger.info({ slug, file: app.file }, 'app reloaded');
      before.delete(slug);
    }
    for (const slug of before) logger.warn({ slug }, 'app unloaded');
    this.apps = result.apps;
    for (const l of this.listeners) {
      try {
        l(this.apps);
      } catch (e) {
        logger.error({ err: e }, 'registry listener failed');
      }
    }
    return result;
  }

  async watch(): Promise<void> {
    const { watch } = await import('chokidar');
    const w = watch(this.appsDir, {
      ignoreInitial: true,
      depth: 0,
      awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
    });
    const schedule = () => {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => this.reload(), 250);
    };
    w.on('add', schedule).on('change', schedule).on('unlink', schedule);
    w.on('error', (e) => logger.error({ err: e }, 'apps watcher error'));
    this.watcher = w;
    logger.info({ dir: this.appsDir }, 'watching apps directory for changes');
  }

  async close(): Promise<void> {
    clearTimeout(this.reloadTimer);
    await this.watcher?.close();
  }
}
