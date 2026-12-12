import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { Hono } from 'hono';
import type { ConsoleHonoEnv } from './types.js';

/**
 * Serves the front-end built by scripts/build-console-web.mjs: index.html (no-store) and
 * content-hashed assets (immutable). Files are loaded in memory at startup; nothing is read
 * from disk per request and no path from the request ever reaches the filesystem.
 */
const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

export interface StaticBundle {
  index: string | null;
  assets: Map<string, { body: Buffer; type: string }>;
}

export function loadStatic(dir: string): StaticBundle {
  const assets = new Map<string, { body: Buffer; type: string }>();
  const indexPath = join(dir, 'index.html');
  if (!existsSync(indexPath)) return { index: null, assets };
  const assetDir = join(dir, 'assets');
  if (existsSync(assetDir))
    for (const f of readdirSync(assetDir)) {
      const type = TYPES[extname(f)];
      if (type && /^[A-Za-z0-9._-]+$/.test(f) && !f.endsWith('.map'))
        assets.set(f, { body: readFileSync(join(assetDir, f)), type });
    }
  return { index: readFileSync(indexPath, 'utf8'), assets };
}

const SPA_ROUTE =
  /^\/(?:|login|enroll|apps(?:\/[a-z0-9-]{1,40}(?:\/[a-z-]{1,20})?)?|apps-new|builtin(?:\/[a-z0-9-]{1,40})?|platform|settings|audit|approvals(?:\/[0-9a-f-]{36})?|connectors|oauth\/authorize)\/?$/;

export function staticRoutes(bundle: StaticBundle) {
  const r = new Hono<ConsoleHonoEnv>();

  r.get('/assets/:file', (c) => {
    const a = bundle.assets.get(c.req.param('file'));
    if (!a) return c.json({ error: 'not_found' }, 404);
    return c.body(new Uint8Array(a.body), 200, {
      'content-type': a.type,
      // private: behind Cloudflare Access, never stored by a shared cache.
      'cache-control': 'private, max-age=31536000, immutable',
    });
  });

  r.get('*', (c) => {
    if (!SPA_ROUTE.test(c.req.path)) return c.json({ error: 'not_found' }, 404);
    if (!bundle.index) return c.text('Console front-end is not built (npm run build).', 503);
    return c.html(bundle.index, 200, { 'cache-control': 'no-store' });
  });

  return r;
}
