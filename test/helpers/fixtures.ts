import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SECRET = 'shpss_test_secret_0123456789abcdef';
export const CLIENT_ID = 'client-id-demo-123';

export function demoConfig(overrides: Record<string, unknown> = {}) {
  return {
    slug: 'demo-timer',
    name: 'Demo Timer',
    client_id: CLIENT_ID,
    client_secret_env: 'DEMO_TIMER_CLIENT_SECRET',
    app_handle: 'demo-timer',
    api_version: '2026-10',
    scopes: [],
    default_plan: 'free',
    plans: {
      free: {
        label: 'Free',
        shopify_plan_names: ['Free'],
        shopify_plan_handles: ['free'],
        limits: { views: 10, timers: 1 },
      },
      starter: {
        label: 'Starter',
        shopify_plan_names: ['Starter'],
        shopify_plan_handles: ['starter'],
        limits: { views: 1000, timers: 10 },
      },
      pro: { label: 'Pro', shopify_plan_names: ['Pro'], limits: { views: null } },
    },
    metrics: { views: { label: 'Timer views', reset: 'monthly', max_increment: 500 } },
    on_exceed: { actions: ['metafield', 'banner'], metafield: { namespace: '$app', key: 'quota' } },
    ...overrides,
  };
}

/** Temp apps dir containing the given configs (written as <slug>.json unless name given). */
export function tempAppsDir(files: Record<string, string | object>): string {
  const dir = mkdtempSync(join(tmpdir(), 'apps-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  mkdirSync(join(dir, 'demo-timer', 'web'), { recursive: true });
  writeFileSync(
    join(dir, 'demo-timer', 'web', 'index.html'),
    '<html><head><meta name="shopify-api-key" content="{{CLIENT_ID}}"><title>{{APP_NAME}}</title></head><body data-base="{{BASE_PATH}}"></body></html>',
  );
  writeFileSync(join(dir, 'demo-timer', 'web', 'app.js'), 'console.log(1)');
  return dir;
}
