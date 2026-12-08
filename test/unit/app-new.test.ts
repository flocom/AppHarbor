import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppConfigSchema } from '../../src/config/app-schema.js';
import { loadAppFile } from '../../src/config/registry.js';
import {
  AppNewError,
  generateApp,
  parseArgs,
  renderShopifyAppToml,
  secretEnvName,
} from '../../src/cli/app-new.js';

let appsDir: string;

beforeEach(() => {
  appsDir = mkdtempSync(join(tmpdir(), 'app-new-'));
});
afterEach(() => {
  rmSync(appsDir, { recursive: true, force: true });
});

describe('app:new generator', () => {
  it('derives the secret env var name from the slug', () => {
    expect(secretEnvName('my-app')).toBe('MY_APP_CLIENT_SECRET');
    expect(secretEnvName('42-things')).toBe('APP_42_THINGS_CLIENT_SECRET');
  });

  it('generates a valid config, the web front and the toml example', () => {
    const res = generateApp({
      slug: 'my-app',
      name: 'My "Great" App',
      clientId: 'abcdef1234567890',
      appsDir,
      publicUrl: 'https://host.test/',
    });

    const raw: unknown = JSON.parse(readFileSync(join(appsDir, 'my-app.json'), 'utf8'));
    const cfg = AppConfigSchema.parse(raw);
    expect(cfg).toMatchObject({
      slug: 'my-app',
      name: 'My "Great" App',
      client_id: 'abcdef1234567890',
      client_secret_env: 'MY_APP_CLIENT_SECRET',
      app_handle: 'my-app',
    });
    expect(Object.keys(cfg.plans)).toEqual(['free', 'starter', 'pro']);
    expect(cfg.metrics.events).toBeDefined();
    expect(JSON.stringify(raw)).not.toMatch(/__[A-Z_]+__/);

    for (const f of ['index.html', 'app.js', 'style.css'])
      expect(existsSync(join(appsDir, 'my-app', 'web', f))).toBe(true);
    expect(res.files).toContain(join(appsDir, 'my-app', 'shopify.app.toml.example'));

    // The registry accepts it once the secret is present.
    const loaded = loadAppFile(join(appsDir, 'my-app.json'), appsDir, {
      MY_APP_CLIENT_SECRET: 'x'.repeat(32),
    });
    expect(loaded.webDir).toBe(join(appsDir, 'my-app', 'web'));

    const toml = readFileSync(join(appsDir, 'my-app', 'shopify.app.toml.example'), 'utf8');
    expect(toml).toContain('application_url = "https://host.test/my-app/"');
    expect(toml).toContain('uri = "https://host.test/my-app/webhooks"');
    expect(toml).toContain(
      'compliance_topics = [ "customers/data_request", "customers/redact", "shop/redact" ]',
    );
    expect(toml).toContain('url = "https://host.test/my-app/proxy"');
    expect(toml).toContain('subpath = "my-app"');
    expect(toml).toContain('name = "My \\"Great\\" App"');

    expect(res.checklist).toContain('MY_APP_CLIENT_SECRET=');
    expect(res.checklist).toContain('docker compose up -d app-host worker');
    expect(res.checklist).toContain('/apps/my-app');
    expect(res.publicUrlIsDefault).toBe(false);
  });

  it('uses defaults: name from slug, unique placeholder client id, example host', () => {
    const prev = process.env.PUBLIC_URL;
    delete process.env.PUBLIC_URL;
    try {
      const res = generateApp({ slug: 'cool-tool', appsDir });
      expect(res.config.name).toBe('Cool Tool');
      expect(res.config.client_id).toBe('replace-with-cool-tool-client-id');
      expect(res.publicUrlIsDefault).toBe(true);
      expect(res.checklist).toContain('https://apps.example.com/cool-tool/');
    } finally {
      if (prev !== undefined) process.env.PUBLIC_URL = prev;
    }
  });

  it('refuses invalid slugs and existing apps unless --force', () => {
    expect(() => generateApp({ slug: 'Bad_Slug', appsDir })).toThrow(AppNewError);
    generateApp({ slug: 'dup', appsDir, publicUrl: 'https://h.test' });
    expect(() => generateApp({ slug: 'dup', appsDir, publicUrl: 'https://h.test' })).toThrow(
      /already exists/,
    );
    expect(() =>
      generateApp({ slug: 'dup', appsDir, publicUrl: 'https://h.test', force: true }),
    ).not.toThrow();

    writeFileSync(join(appsDir, 'other.yaml'), 'slug: other\n');
    expect(() => generateApp({ slug: 'other', appsDir, publicUrl: 'https://h.test' })).toThrow(
      /already exists/,
    );
    const res = generateApp({ slug: 'other', appsDir, publicUrl: 'https://h.test', force: true });
    expect(res.removed).toEqual([join(appsDir, 'other.yaml')]);
  });

  it('parses CLI arguments', () => {
    expect(
      parseArgs(['my-app', '--name', 'My App', '--client-id=abc12345', '--handle', 'my-handle', '--force']),
    ).toEqual({
      slug: 'my-app',
      name: 'My App',
      clientId: 'abc12345',
      handle: 'my-handle',
      force: true,
    });
    expect(() => parseArgs([])).toThrow(AppNewError);
    expect(() => parseArgs(['a', '--nope'])).toThrow(/unknown option/);
  });

  it('renders the toml from any config', () => {
    const cfg = AppConfigSchema.parse(
      JSON.parse(readFileSync(join(import.meta.dirname, '../../apps/demo-timer.json'), 'utf8')),
    );
    const toml = renderShopifyAppToml(cfg, 'https://apps.example.com');
    expect(toml).toContain('handle = "demo-timer"');
    expect(toml).toContain('topics = [ "app/uninstalled", "app_subscriptions/update" ]');
  });
});
