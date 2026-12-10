// Regression tests for docker/haproxy/haproxy.cfg (static: the behaviour behind each rule was
// reproduced against a real HAProxy 3.2 + Redis 7, see the comments in the config).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CFG = readFileSync(
  process.env.HAPROXY_CFG ?? join(__dirname, '../../docker/haproxy/haproxy.cfg'),
  'utf8',
);

/** Lines of a `listen NAME` / `frontend NAME` / `backend NAME` section, comments dropped. */
function section(name: string): string[] {
  const lines = CFG.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^(listen|frontend|backend) ${name}\\b`).test(l));
  if (start < 0) throw new Error(`section ${name} not found`);
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\S/.test(l)) break;
    const t = l.trim();
    if (t && !t.startsWith('#')) out.push(t);
  }
  return out;
}

describe('haproxy.cfg redis_master (the Redis master front, redis:6379)', () => {
  it('marks a node that answers role:slave down at once, not after `timeout check`', () => {
    // After a Sentinel failover the old master answers role:slave. A bare `expect string` waits
    // for more data after a mismatch until `timeout check` (2 s); with fall 2 the old master
    // stayed UP ~5 s and, being first for `balance first`, got new connections: READONLY errors
    // for tenants during every Redis update. min-recv makes the mismatch conclusive.
    const role = section('redis_master').filter((l) => /role:master/.test(l));
    expect(role).toHaveLength(1);
    expect(role[0]).toMatch(/^tcp-check expect min-recv \d+ r?string role:master$/);
    const n = Number(/min-recv (\d+)/.exec(role[0] ?? '')?.[1]);
    // The role line ends within the first ~35 bytes of the INFO reply; the reply is always longer.
    expect(n).toBeGreaterThanOrEqual(40);
    expect(n).toBeLessThanOrEqual(200);
  });

  it('keeps a single active server (no split writes if both claim to be master)', () => {
    expect(section('redis_master')).toContain('balance first');
  });
});
