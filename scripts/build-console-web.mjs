#!/usr/bin/env node
/* global process, Buffer, console */
// Builds the admin console front-end (src/console/web) into static files with content-hashed
// names: <out>/index.html + <out>/assets/app-<hash>.{js,css} + favicon-<hash>.svg.
// No inline script or style (strict CSP); every asset carries an SRI integrity attribute.
// Usage: node scripts/build-console-web.mjs [outDir]   (default: dist/console/public)
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, process.argv[2] ?? 'dist/console/public');
const assets = join(out, 'assets');
rmSync(out, { recursive: true, force: true });
mkdirSync(assets, { recursive: true });

const result = await build({
  entryPoints: [join(root, 'src/console/web/main.tsx')],
  absWorkingDir: root,
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['es2022', 'chrome110', 'firefox115', 'safari16'],
  jsx: 'automatic',
  jsxImportSource: 'preact',
  outdir: assets,
  entryNames: 'app-[hash]',
  assetNames: '[name]-[hash]',
  metafile: true,
  legalComments: 'none',
  sourcemap: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
});

const outputs = Object.keys(result.metafile.outputs).map((p) => resolve(root, p));
const js = outputs.find((p) => p.endsWith('.js'));
const css = outputs.find((p) => p.endsWith('.css'));
if (!js || !css) throw new Error('esbuild did not produce both a JS and a CSS bundle');

const sri = (buf) => `sha384-${createHash('sha384').update(buf).digest('base64')}`;
const short = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 12);

const favicon = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#2952cc"/><stop offset="1" stop-color="#8b5cf6"/></linearGradient></defs>' +
    '<rect width="32" height="32" rx="8" fill="url(#g)"/><path d="M9 21l7-11 7 11z" fill="#fff"/></svg>',
);
const faviconName = `favicon-${short(favicon)}.svg`;
writeFileSync(join(assets, faviconName), favicon);

const jsName = basename(js);
const cssName = basename(css);
const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="referrer" content="no-referrer" />
    <meta name="robots" content="noindex, nofollow" />
    <meta name="color-scheme" content="light dark" />
    <title>AppHarbor console</title>
    <link rel="icon" type="image/svg+xml" href="/assets/${faviconName}" />
    <link rel="stylesheet" href="/assets/${cssName}" integrity="${sri(readFileSync(css))}" />
    <script type="module" src="/assets/${jsName}" integrity="${sri(readFileSync(js))}"></script>
  </head>
  <body>
    <div id="app"></div>
    <noscript>The AppHarbor console requires JavaScript.</noscript>
  </body>
</html>
`;
writeFileSync(join(out, 'index.html'), html);
console.log(`console web built: ${out} (${jsName}, ${cssName})`);
