import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { clientIp } from '../../src/http/middleware/common.js';

const app = new Hono();
app.get('/', (c) => c.text(clientIp(c)));
const ip = async (headers: Record<string, string>) => (await app.request('/', { headers })).text();

describe('clientIp (rate-limit key)', () => {
  it('uses CF-Connecting-IP when it is an IP address', async () => {
    expect(await ip({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.1.1.1' })).toBe('203.0.113.7');
    expect(await ip({ 'cf-connecting-ip': '2001:db8::1' })).toBe('2001:db8::1');
  });

  it('ignores a CF-Connecting-IP that is not an IP address', async () => {
    expect(await ip({ 'cf-connecting-ip': 'x'.repeat(5000) })).toBe('unknown');
  });

  it('never trusts the client-supplied (leftmost) X-Forwarded-For entry', async () => {
    // client sent "1.2.3.4"; the edge appended the real address; Docker proxies appended theirs.
    expect(await ip({ 'x-forwarded-for': '1.2.3.4, 198.51.100.9, 172.18.0.5' })).toBe('198.51.100.9');
    expect(await ip({ 'x-forwarded-for': 'spoofed, 10.0.0.2' })).toBe('unknown');
  });
});
