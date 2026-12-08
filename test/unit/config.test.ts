import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppRegistry, loadAllApps } from '../../src/config/registry.js';
import { demoConfig, SECRET, tempAppsDir } from '../helpers/fixtures.js';

const env = { DEMO_TIMER_CLIENT_SECRET: SECRET, OTHER_CLIENT_SECRET: SECRET + 'x' };

describe('app config loading', () => {
  it('loads a valid JSON config and resolves the secret from env', () => {
    const dir = tempAppsDir({ 'demo-timer.json': demoConfig() });
    const { apps, errors } = loadAllApps(dir, env);
    expect(errors).toEqual([]);
    const app = apps.get('demo-timer')!;
    expect(app.secret).toBe(SECRET);
    expect(app.webDir).toBe(join(dir, 'demo-timer', 'web'));
    expect(app.config.proxy.rate_limit_per_minute).toBe(120);
  });

  it('loads YAML configs', () => {
    const yaml = `slug: other\nname: Other\nclient_id: other-client-id\nclient_secret_env: OTHER_CLIENT_SECRET\napp_handle: other\napi_version: "2026-10"\ndefault_plan: free\nplans:\n  free:\n    limits: { events: 5 }\nmetrics:\n  events: { reset: daily }\n`;
    const dir = tempAppsDir({ 'other.yaml': yaml });
    const { apps, errors } = loadAllApps(dir, env);
    expect(errors).toEqual([]);
    expect(apps.get('other')!.config.metrics.events!.reset).toBe('daily');
  });

  it('ignores an invalid config without affecting the others, with a clear error', () => {
    const dir = tempAppsDir({
      'demo-timer.json': demoConfig(),
      'broken.json': '{ not json',
      'bad-plan.json': {
        ...demoConfig({ slug: 'bad-plan', client_id: 'another-client', default_plan: 'gold' }),
      },
      'secret.json': { ...demoConfig({ slug: 'secret', client_id: 'c-secret-1' }), client_secret: 'oops' },
      'missing-env.json': demoConfig({
        slug: 'missing-env',
        client_id: 'c-missing-1',
        client_secret_env: 'NOT_SET_ANYWHERE',
      }),
      'mismatch.json': demoConfig({ slug: 'other-name', client_id: 'c-mismatch-1' }),
    });
    const { apps, errors } = loadAllApps(dir, env);
    expect([...apps.keys()]).toEqual(['demo-timer']);
    const byFile = Object.fromEntries(errors.map((e) => [e.file.split('/').pop(), e.error]));
    expect(byFile['broken.json']).toMatch(/parse error/);
    expect(byFile['bad-plan.json']).toMatch(/default_plan "gold"/);
    expect(byFile['secret.json']).toMatch(/client_secret must never/);
    expect(byFile['missing-env.json']).toMatch(/NOT_SET_ANYWHERE/);
    expect(byFile['mismatch.json']).toMatch(/must match file name/);
  });

  it('rejects unknown keys, bad api versions, non-$app namespaces and duplicate client ids', () => {
    const dir = tempAppsDir({
      'demo-timer.json': demoConfig(),
      'dup.json': demoConfig({ slug: 'dup' }),
      'extra.json': demoConfig({ slug: 'extra', client_id: 'c-extra-1', unknown_key: 1 }),
      'ver.json': demoConfig({ slug: 'ver', client_id: 'c-ver-1', api_version: '2026-11' }),
      'ns.json': demoConfig({
        slug: 'ns',
        client_id: 'c-ns-1',
        on_exceed: { actions: ['metafield'], metafield: { namespace: 'public', key: 'quota' } },
      }),
    });
    const { errors } = loadAllApps(dir, env);
    const byFile = Object.fromEntries(errors.map((e) => [e.file.split('/').pop(), e.error]));
    expect(byFile['dup.json']).toMatch(/client_id already used/);
    expect(byFile['extra.json']).toMatch(/unknown_key|Unrecognized/i);
    expect(byFile['ver.json']).toMatch(/api_version/);
    expect(byFile['ns.json']).toMatch(/\$app/);
  });

  it('registry hot-reloads: a file turning invalid drops only that app', () => {
    const dir = tempAppsDir({
      'demo-timer.json': demoConfig(),
      'other.json': demoConfig({
        slug: 'other',
        client_id: 'c-other-1',
        client_secret_env: 'OTHER_CLIENT_SECRET',
      }),
    });
    const reg = new AppRegistry(dir, env);
    reg.reload();
    expect(reg.all()).toHaveLength(2);
    writeFileSync(join(dir, 'other.json'), '{"slug": "other"}');
    const res = reg.reload();
    expect(reg.get('demo-timer')).toBeDefined();
    expect(reg.get('other')).toBeUndefined();
    expect(res.errors).toHaveLength(1);
  });
});
