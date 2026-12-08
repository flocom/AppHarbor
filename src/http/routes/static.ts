import { Hono, type Context } from 'hono';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { Ctx } from '../../context.js';
import type { HonoEnv } from '../types.js';
import type { LoadedApp } from '../../config/app-schema.js';
import { verifyLaunchHmac } from '../../lib/hmac.js';
import { isValidShopDomain } from '../../lib/shop.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/**
 * frame-ancestors (required by Shopify for embedded apps): the authenticated shop + admin.
 * The shop is only included when the launch query HMAC is valid — never trust a bare ?shop=.
 */
export function frameAncestors(app: LoadedApp, query: URLSearchParams): string {
  const shop = query.get('shop');
  const verified = isValidShopDomain(shop) && verifyLaunchHmac(query, app.secret);
  return `frame-ancestors ${verified ? `https://${shop} ` : ''}https://admin.shopify.com;`;
}

export function staticRoutes(_ctx: Ctx) {
  const r = new Hono<HonoEnv>();

  async function serveIndex(c: Context<HonoEnv>) {
    const app = c.get('app');
    let html: string;
    try {
      html = await readFile(join(app.webDir, 'index.html'), 'utf8');
    } catch {
      return c.json({ error: 'front_not_found' }, 404);
    }
    const base = `/${app.config.slug}`;
    html = html
      .replaceAll('{{CLIENT_ID}}', escapeHtml(app.config.client_id))
      .replaceAll('{{APP_NAME}}', escapeHtml(app.config.name))
      .replaceAll('{{SLUG}}', escapeHtml(app.config.slug))
      .replaceAll('{{BASE_PATH}}', escapeHtml(base));
    c.header('Content-Security-Policy', frameAncestors(app, new URL(c.req.url).searchParams));
    c.header('Cache-Control', 'no-store');
    return c.html(html);
  }

  r.get('/', serveIndex);
  r.get('/index.html', serveIndex);

  r.get('/*', async (c) => {
    const app = c.get('app');
    const prefix = `/${app.config.slug}/`;
    let rel: string;
    try {
      rel = decodeURIComponent(c.req.path.slice(prefix.length));
    } catch {
      return c.json({ error: 'not_found' }, 404);
    }
    if (rel === '' || rel === 'index.html') return serveIndex(c);
    const type = MIME[extname(rel).toLowerCase()];
    if (!rel || !type || rel.includes('\0') || rel.split('/').some((p) => p.startsWith('.')))
      return c.json({ error: 'not_found' }, 404);
    const root = resolve(app.webDir);
    const file = resolve(root, normalize(rel));
    if (!file.startsWith(root + sep)) return c.json({ error: 'not_found' }, 404);
    try {
      const st = await stat(file);
      if (!st.isFile()) return c.json({ error: 'not_found' }, 404);
      const body = await readFile(file);
      c.header('Content-Type', type);
      c.header('Cache-Control', 'public, max-age=300');
      c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      return c.body(body);
    } catch {
      return c.json({ error: 'not_found' }, 404);
    }
  });

  return r;
}
