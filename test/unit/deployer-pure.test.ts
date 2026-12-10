import { mkdtemp, readFile, readdir, lstat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  appDbIdentifier,
  appHostname,
  normalizeRepoPath,
  validateBranch,
  validateEnvKey,
  validateHealthcheckPath,
  validateRepoFullName,
  validateSlug,
} from '../../src/platform/shared/validation.js';
import { parseJobPayload } from '../../src/platform/shared/jobs.js';
import { REDACTED, Redactor, cleanLogLine } from '../../src/platform/deployer/redact.js';
import {
  TarSecurityError,
  entryHeader,
  extractTarGz,
  safeEntryPath,
  symlinkTargetIsSafe,
  tarDirectory,
  tarFromEntries,
} from '../../src/platform/deployer/tar.js';
import { renderAppsCaddy } from '../../src/platform/deployer/caddy.js';
import { buildAppEnv, checkMemoryBudget, envToList } from '../../src/platform/deployer/app-env.js';
import { allocateSubnet, ipInCidr, resolveRunUser } from '../../src/platform/deployer/runtime.js';
import { dockerignoreFilter } from '../../src/platform/deployer/dockerignore.js';
import { planBuild, renderNodeDockerfile, BuildConfigError } from '../../src/platform/deployer/dockerfile.js';
import { rateLimitRetryAt } from '../../src/platform/deployer/github.js';
import { demuxLogs } from '../../src/platform/deployer/docker-api.js';
import { BuildTraceRenderer } from '../../src/platform/deployer/buildkit.js';
import { redisAclRules, parseRedisNodes } from '../../src/platform/deployer/provision.js';

const gz = (b: Buffer) => Readable.from([gzipSync(b)]);
const tmp = () => mkdtemp(join(tmpdir(), 'deployer-test-'));

describe('validation', () => {
  it('slugs', () => {
    expect(validateSlug('my-app').ok).toBe(true);
    for (const bad of ['My-app', 'a', '1app', 'app-', 'a--b', 'console', 'x'.repeat(41)])
      expect(validateSlug(bad).ok).toBe(false);
  });
  it('hostnames, repos, branches, paths', () => {
    expect(appHostname('shop', 'Apps.Example.com.')).toBe('shop.apps.example.com');
    expect(validateRepoFullName('acme/app.js').ok).toBe(true);
    expect(validateRepoFullName('acme/..').ok).toBe(false);
    expect(validateRepoFullName('acme/a b').ok).toBe(false);
    expect(validateBranch('feature/x-1').ok).toBe(true);
    for (const b of ['../x', '-x', 'a..b', 'x.lock', 'a//b', '.hidden', 'a b'])
      expect(validateBranch(b).ok).toBe(false);
    expect(normalizeRepoPath('web/./app/')).toEqual({ ok: true, path: 'web/app' });
    expect(normalizeRepoPath('.')).toEqual({ ok: true, path: '.' });
    expect(normalizeRepoPath('../x').ok).toBe(false);
    expect(normalizeRepoPath('/etc').ok).toBe(false);
    expect(validateHealthcheckPath('/healthz?x=1').ok).toBe(true);
    expect(validateHealthcheckPath('//evil').ok).toBe(false);
  });
  it('env keys and identifiers', () => {
    expect(validateEnvKey('SHOPIFY_API_KEY').ok).toBe(true);
    for (const k of ['PORT', 'DATABASE_URL', 'APPHARBOR_X', 'lower', '1A'])
      expect(validateEnvKey(k).ok).toBe(false);
    expect(appDbIdentifier('my-app')).toBe('app_my_app');
  });
  it('job payloads are strict', () => {
    const id = '00000000-0000-4000-8000-000000000000';
    expect(parseJobPayload('deploy', { app_id: id, ref: 'main' })).toEqual({ app_id: id, ref: 'main' });
    expect(() => parseJobPayload('deploy', { app_id: id, extra: 1 })).toThrow();
    expect(() => parseJobPayload('deploy', { app_id: id, ref: 'a;rm -rf' })).toThrow();
    expect(() => parseJobPayload('rollback', { app_id: id })).toThrow();
  });
  it('accepts every payload the console enqueues', () => {
    const id = '00000000-0000-4000-8000-000000000000';
    const sha = 'a'.repeat(40);
    for (const reason of ['create', 'manual', 'config'] as const)
      expect(() => parseJobPayload('deploy', { app_id: id, reason })).not.toThrow();
    expect(() => parseJobPayload('deploy', { app_id: id, ref: sha, reason: 'manual' })).not.toThrow();
    expect(() => parseJobPayload('rollback', { app_id: id, deployment_id: id })).not.toThrow();
    expect(() => parseJobPayload('restart_app', { app_id: id })).not.toThrow();
    expect(() => parseJobPayload('delete_app', { app_id: id, drop_database: true })).not.toThrow();
    expect(() => parseJobPayload('sync_repos', {})).not.toThrow();
  });
});

describe('redaction', () => {
  it('redacts registered secrets in their encodings, tokens and URL credentials', () => {
    const r = new Redactor(['s3cr3t-value', 'ab']);
    const line = r.redact(
      `x s3cr3t-value y ${encodeURIComponent('s3cr3t-value')} ${Buffer.from('s3cr3t-value').toString('base64')} ghp_${'a'.repeat(36)} postgres://u:pw@h/db`,
    );
    expect(line).not.toContain('s3cr3t-value');
    expect(line).not.toContain('ghp_');
    expect(line).not.toContain(':pw@');
    expect(line).toContain(REDACTED);
    expect(r.redact('ab cd')).toBe('ab cd'); // too short to redact
  });
  it('redacts secrets inside larger base64 blobs and JSON-escaped strings', () => {
    const secret = 'pa"ss\\word-0123456789';
    const r = new Redactor([secret]);
    // HTTP Basic auth: the secret is base64-encoded after "user:" (any byte alignment).
    for (const user of ['u', 'us', 'usr'])
      for (const tail of ['', 'x', 'xy']) {
        const blob = Buffer.from(`${user}:${secret}${tail}`).toString('base64');
        const out = r.redact(`Authorization: Basic ${blob}`);
        expect(out, `${user}/${tail}`).toContain(REDACTED);
        expect(out).not.toContain(blob);
      }
    expect(r.redact(JSON.stringify({ password: secret }))).not.toContain('word-0123456789');
  });
  it('cleans control characters and truncates', () => {
    expect(cleanLogLine('\x1b[31mred\x1b[0m\x07')).toBe('red');
    expect(cleanLogLine('x'.repeat(10), 4)).toBe('xxxx…');
  });
});

describe('tar', () => {
  it('rejects unsafe paths', () => {
    expect(safeEntryPath('repo-abc/src/a.js', 1)).toBe('src/a.js');
    expect(safeEntryPath('repo-abc/', 1)).toBeNull();
    for (const p of ['/etc/passwd', 'x/../../etc', 'x/a\\b', 'x/a\0b'])
      expect(() => safeEntryPath(p, 0)).toThrow(TarSecurityError);
    expect(symlinkTargetIsSafe('a/b/link', '../c')).toBe(true);
    expect(symlinkTargetIsSafe('a/link', '../../etc/passwd')).toBe(false);
    expect(symlinkTargetIsSafe('a/link', '/etc/passwd')).toBe(false);
  });
  it('extracts a tarball, stripping the top directory, refusing traversal', async () => {
    const dir = await tmp();
    const res = await extractTarGz(
      gz(
        tarFromEntries([
          { path: 'repo-1/' },
          { path: 'repo-1/package.json', content: '{}' },
          { path: 'repo-1/bin/run', content: '#!/bin/sh', mode: 0o4755 },
          { path: `repo-1/${'d'.repeat(120)}/long.txt`, content: 'long' },
          { path: 'repo-1/link', link: 'package.json' },
        ]),
      ),
      { dest: dir, stripComponents: 1, maxBytes: 1 << 20, maxEntries: 100 },
    );
    expect(res.files).toBe(3);
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe('{}');
    expect((await lstat(join(dir, 'bin/run'))).mode & 0o7777).toBe(0o755); // setuid dropped
    expect(await readFile(join(dir, 'd'.repeat(120), 'long.txt'), 'utf8')).toBe('long');
    expect((await lstat(join(dir, 'link'))).isSymbolicLink()).toBe(true);

    const evil = await tmp();
    const raw = Buffer.concat([
      entryHeader('repo/../../evil', 1, '0', 0o644),
      Buffer.from('x'),
      Buffer.alloc(511),
      Buffer.alloc(1024),
    ]);
    await expect(
      extractTarGz(gz(raw), { dest: evil, stripComponents: 1, maxBytes: 1 << 20, maxEntries: 10 }),
    ).rejects.toThrow();
    expect(await readdir(evil)).toEqual([]);
  });
  it('never writes through a symlink and enforces limits', async () => {
    const dir = await tmp();
    // Symlinks are created last: "l/x" lands in a real directory, the conflicting link is skipped.
    await extractTarGz(
      gz(
        tarFromEntries([
          { path: 'r/l', link: '/etc' },
          { path: 'r/l/x', content: 'x' },
        ]),
      ),
      {
        dest: dir,
        stripComponents: 1,
        maxBytes: 1 << 20,
        maxEntries: 10,
      },
    ).catch(() => undefined);
    const st = await lstat(join(dir, 'l')).catch(() => null);
    expect(st?.isSymbolicLink() ?? false).toBe(false);
    await expect(
      extractTarGz(gz(tarFromEntries([{ path: 'r/big', content: Buffer.alloc(5000) }])), {
        dest: await tmp(),
        stripComponents: 1,
        maxBytes: 1000,
        maxEntries: 10,
      }),
    ).rejects.toThrow(/limit|large|exceed/i);
  });
  it('refuses symlink chains that escape through another symlink', async () => {
    // Each target looks contained lexically ("d/.." is "."), but d -> "." is the root, so
    // "d/.." physically is the root's PARENT; chaining climbs to "/" and reads/writes outside.
    for (const entries of [
      [
        { path: 'r/d', link: '.' },
        { path: 'r/up', link: 'd/..' },
      ],
      [
        { path: 'r/up', link: 'a/d/../..' }, // order: the escaping link comes first
        { path: 'r/a/' },
        { path: 'r/a/d', link: '.' },
      ],
      [
        { path: 'r/x', link: 'y' }, // loops are refused, not followed forever
        { path: 'r/y', link: 'x/..' },
      ],
    ]) {
      const dir = await tmp();
      await expect(
        extractTarGz(gz(tarFromEntries(entries)), {
          dest: join(dir, 'src'),
          stripComponents: 1,
          maxBytes: 1 << 20,
          maxEntries: 10,
        }),
      ).rejects.toThrow(TarSecurityError);
    }
    // Ordinary relative links (including through a link without climbing) still work.
    const ok = await tmp();
    const res = await extractTarGz(
      gz(
        tarFromEntries([
          { path: 'r/lib/' },
          { path: 'r/lib/a.js', content: 'a' },
          { path: 'r/cur', link: 'lib' },
          { path: 'r/a.js', link: 'cur/a.js' },
          { path: 'r/lib/up', link: '../lib/a.js' },
        ]),
      ),
      { dest: ok, stripComponents: 1, maxBytes: 1 << 20, maxEntries: 10 },
    );
    expect(res.symlinks).toBe(3);
    expect(await readFile(join(ok, 'a.js'), 'utf8')).toBe('a');
  });
  it('charges skipped entries to the size budget (decompression bomb)', async () => {
    const big = 64 * 1024;
    const raw = Buffer.concat([
      entryHeader('r/hard', big, '1' as '0', 0o644),
      Buffer.alloc(big),
      Buffer.alloc(1024),
    ]);
    await expect(
      extractTarGz(gz(raw), { dest: await tmp(), stripComponents: 1, maxBytes: 1000, maxEntries: 10 }),
    ).rejects.toThrow(TarSecurityError);
  });
  it('round-trips a directory with an exclude filter', async () => {
    const src = await tmp();
    await mkdir(join(src, 'node_modules/x'), { recursive: true });
    await writeFile(join(src, 'node_modules/x/i.js'), 'x');
    await writeFile(join(src, 'a.txt'), 'hello');
    const chunks: Buffer[] = [];
    for await (const c of tarDirectory(src, '', (rel) => rel === 'node_modules')) chunks.push(c);
    const out = await tmp();
    await extractTarGz(gz(Buffer.concat(chunks)), {
      dest: out,
      stripComponents: 0,
      maxBytes: 1 << 20,
      maxEntries: 10,
    });
    expect(await readdir(out)).toEqual(['a.txt']);
  });
});

describe('caddy generation', () => {
  it('renders sorted sites and refuses invalid input', () => {
    const t = renderAppsCaddy([
      { hostname: 'b.apps.test', upstream: null },
      { hostname: 'a.apps.test', upstream: 'appharbor-app-app1-blue:3000' },
    ]);
    expect(t.indexOf('a.apps.test')).toBeLessThan(t.indexOf('b.apps.test'));
    expect(t).toContain('http://a.apps.test:8080 {\n\timport appharbor_app appharbor-app-app1-blue:3000\n}');
    expect(t).toContain('import appharbor_unavailable');
    expect(() => renderAppsCaddy([{ hostname: 'x.test {\n}', upstream: null }])).toThrow();
    expect(() => renderAppsCaddy([{ hostname: 'a.test', upstream: 'evil:80 {' }])).toThrow();
    expect(() =>
      renderAppsCaddy([{ hostname: 'a.test', upstream: 'appharbor-app-app1-blue:70000' }]),
    ).toThrow();
    expect(() =>
      renderAppsCaddy([
        { hostname: 'a.test', upstream: null },
        { hostname: 'a.test', upstream: null },
      ]),
    ).toThrow();
  });
});

describe('app environment and budget', () => {
  it('platform variables win; reserved keys are ignored; secrets collected', () => {
    const b = buildAppEnv(
      [
        { key: 'PORT', value: '1', is_secret: false },
        { key: 'APPHARBOR_APP_SLUG', value: 'x', is_secret: false },
        { key: 'SHOPIFY_API_SECRET', value: 'topsecret', is_secret: true },
        { key: 'HOME', value: '/home/app', is_secret: false },
      ],
      {
        slug: 'shop',
        hostname: 'shop.apps.test',
        port: 3000,
        deploymentId: 'd1',
        commitSha: 'abc',
        databaseUrl: 'postgres://app_shop:pw@pg:5432/app_shop',
        redisUrl: 'redis://app_shop:pw2@redis:6379',
        redisKeyPrefix: 'app:shop:',
      },
    );
    expect(b.env.PORT).toBe('3000');
    expect(b.env.SHOPIFY_APP_URL).toBe('https://shop.apps.test');
    expect(b.env.NODE_ENV).toBe('production');
    expect(b.env.HOST).toBe('0.0.0.0');
    expect(b.env.HOME).toBe('/home/app');
    expect(b.env.REDIS_KEY_PREFIX).toBe('app:shop:');
    expect(b.env.APPHARBOR_APP_SLUG).toBe('shop');
    expect(b.ignored).toEqual(['PORT', 'APPHARBOR_APP_SLUG']);
    expect(b.secrets).toContain('topsecret');
    expect(b.secrets).toContain('postgres://app_shop:pw@pg:5432/app_shop');
    expect(envToList({ B: '2', A: '1' })).toEqual(['A=1', 'B=2']);
  });
  it('memory budget counts live apps once', () => {
    const apps = [
      { id: 'a', memory_mb: 512, live: true },
      { id: 'b', memory_mb: 512, live: false },
      { id: 'c', memory_mb: 1024, live: true },
    ];
    expect(checkMemoryBudget(apps, { id: 'a', memory_mb: 512 }, 1536).ok).toBe(true);
    const r = checkMemoryBudget(apps, { id: 'b', memory_mb: 512 }, 1536);
    expect(r.ok).toBe(false);
    expect(r.usedMb).toBe(2048);
  });
});

describe('runtime helpers', () => {
  it('never runs as root', () => {
    expect(resolveRunUser('')).toBe('10001:10001');
    expect(resolveRunUser('root')).toBe('10001:10001');
    expect(resolveRunUser('0:0')).toBe('10001:10001');
    expect(resolveRunUser('1000')).toBe('1000:1000');
    expect(resolveRunUser('1000:0')).toBe('10001:10001');
    expect(resolveRunUser('node')).toBe('1000:1000');
    expect(resolveRunUser('app')).toBe('10001:10001');
  });
  it('allocates non-overlapping subnets', () => {
    expect(allocateSubnet('10.213.0.0/16', 26, [])).toBe('10.213.0.0/26');
    expect(allocateSubnet('10.213.0.0/16', 26, ['10.213.0.0/26', '10.213.0.128/25'])).toBe('10.213.0.64/26');
    expect(allocateSubnet('10.213.0.0/30', 31, ['10.213.0.0/30'])).toBeNull();
    expect(ipInCidr('10.213.4.5', '10.213.0.0/16')).toBe(true);
    expect(ipInCidr('10.214.0.1', '10.213.0.0/16')).toBe(false);
  });
  it('dockerignore', () => {
    const f = dockerignoreFilter('# c\nnode_modules\n**/*.log\n!keep.log\n/build/\n', ['Dockerfile']);
    expect(f('node_modules')).toBe(true);
    expect(f('a/b/x.log')).toBe(true);
    expect(f('keep.log')).toBe(false);
    expect(f('build')).toBe(true);
    expect(f('src/build.ts')).toBe(false);
    expect(f('.git')).toBe(true);
    expect(dockerignoreFilter('*', ['Dockerfile'])('Dockerfile')).toBe(false);
  });
  it('demultiplexes docker logs', () => {
    const frame = (t: number, s: string) => {
      const h = Buffer.alloc(8);
      h[0] = t;
      h.writeUInt32BE(Buffer.byteLength(s), 4);
      return Buffer.concat([h, Buffer.from(s)]);
    };
    expect(demuxLogs(Buffer.concat([frame(1, 'out1\nou'), frame(2, 'err\n'), frame(1, 't2\n')]))).toEqual([
      { stream: 'stdout', line: 'out1' },
      { stream: 'stderr', line: 'err' },
      { stream: 'stdout', line: 'out2' },
    ]);
  });
  it('github rate limit classification', () => {
    const now = 1_000_000;
    expect(rateLimitRetryAt(403, { 'retry-after': '30' }, now)?.getTime()).toBe(now + 30_000);
    expect(
      rateLimitRetryAt(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '2000' }, now)?.getTime(),
    ).toBe(2_001_000);
    expect(rateLimitRetryAt(403, {}, now)).toBeNull();
    expect(rateLimitRetryAt(429, {}, now)?.getTime()).toBe(now + 60_000);
    expect(rateLimitRetryAt(404, { 'retry-after': '1' }, now)).toBeNull();
  });
  it('decodes buildkit traces', () => {
    // StatusResponse{ vertexes:[{digest:"d1", name:"RUN x", started:{}}], logs:[{vertex:"d1", msg:"hello\n"}] }
    const str = (no: number, s: string | Buffer) => {
      const b = typeof s === 'string' ? Buffer.from(s) : s;
      return Buffer.concat([Buffer.from([(no << 3) | 2, b.length]), b]);
    };
    const vertex = Buffer.concat([str(1, 'd1'), str(3, 'RUN x'), str(5, Buffer.alloc(0))]);
    const log = Buffer.concat([str(1, 'd1'), str(4, 'hello\n')]);
    const msg = Buffer.concat([str(1, vertex), str(3, log)]).toString('base64');
    expect(new BuildTraceRenderer().render(msg)).toEqual(['#1 RUN x', '#1 hello']);
  });
  it('redis ACL rules confine the app to its prefix and block key enumeration', () => {
    const rules = redisAclRules('shop', 'pw');
    expect(rules).toContain('~app:shop:*');
    expect(rules).toContain('&app:shop:*');
    // CLIENT TRACKING ... BCAST PREFIX app:other: streams other tenants' key names as they change
    // (Redis 7.4 does not check BCAST prefixes against the user's key patterns).
    for (const r of ['reset', '-@dangerous', '-keys', '-scan', '-pubsub', '-function', '-client|tracking'])
      expect(rules).toContain(r);
    expect(rules.join(' ')).not.toContain('pw ');
    expect(parseRedisNodes('r1:6379, r2:6380', 'redis://x')).toEqual([
      { host: 'r1', port: 6379 },
      { host: 'r2', port: 6380 },
    ]);
    expect(parseRedisNodes(undefined, 'redis://:p@redis:6379/0')).toEqual([{ host: 'redis', port: 6379 }]);
    expect(() => parseRedisNodes('r1;evil', 'redis://x')).toThrow();
  });
});

describe('build planning', () => {
  it('auto mode picks the Dockerfile, else the Node template', async () => {
    const dir = await tmp();
    await mkdir(join(dir, 'web'));
    await writeFile(
      join(dir, 'web/package.json'),
      JSON.stringify({ scripts: { build: 'tsc', start: 'node x' } }),
    );
    await writeFile(join(dir, 'web/package-lock.json'), '{}');
    const p = await planBuild({
      srcRoot: dir,
      rootDir: 'web',
      buildMode: 'auto',
      dockerfilePath: 'Dockerfile',
      nodeImage: 'node:22-bookworm-slim',
      port: 3000,
    });
    expect(p.mode).toBe('node');
    expect(p.generated).toContain('RUN npm ci');
    expect(p.generated).toContain('RUN npm prune --omit=dev');
    expect(p.generated).toContain('USER 10001:10001');
    await writeFile(join(dir, 'web/Dockerfile'), 'FROM scratch');
    expect(
      (
        await planBuild({
          srcRoot: dir,
          rootDir: 'web',
          buildMode: 'auto',
          dockerfilePath: 'Dockerfile',
          nodeImage: 'n',
          port: 1,
        })
      ).mode,
    ).toBe('dockerfile');
    await expect(
      planBuild({
        srcRoot: dir,
        rootDir: '../x',
        buildMode: 'auto',
        dockerfilePath: 'Dockerfile',
        nodeImage: 'n',
        port: 1,
      }),
    ).rejects.toThrow(BuildConfigError);
    await expect(
      planBuild({
        srcRoot: dir,
        rootDir: 'nope',
        buildMode: 'node',
        dockerfilePath: 'Dockerfile',
        nodeImage: 'n',
        port: 1,
      }),
    ).rejects.toThrow(BuildConfigError);
  });
  it('rejects an injectable base image', () => {
    expect(() =>
      renderNodeDockerfile(
        { packageManager: 'npm', hasLockfile: true, hasBuild: false, start: 'npm-start' },
        'node\nRUN evil',
        3000,
      ),
    ).toThrow();
  });
});
