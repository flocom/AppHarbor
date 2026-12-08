import { describe, expect, it } from 'vitest';
import { AppConfigSchema } from '../../src/config/app-schema.js';
import { evaluateQuota, effectivePlanKey } from '../../src/lib/quota.js';
import { resolvePlanKey } from '../../src/services/subscriptions.js';
import { periodEnd, periodKey, previousMonthKey } from '../../src/lib/period.js';
import { demoConfig } from '../helpers/fixtures.js';

const config = AppConfigSchema.parse(
  demoConfig({
    metrics: { views: { reset: 'monthly' }, clicks: { reset: 'daily' }, lifetime: { reset: 'never' } },
  }),
);
config.plans.free!.limits = { views: 10, timers: 1 };
const now = new Date('2026-12-08T10:00:00Z');

describe('quota evaluation', () => {
  it('is not blocked under the limits', () => {
    const ev = evaluateQuota(config, 'free', { views: 9 }, now);
    expect(ev.blocked).toBe(false);
    const views = ev.metrics.find((m) => m.metric === 'views')!;
    expect(views).toMatchObject({
      used: 9,
      limit: 10,
      remaining: 1,
      percent: 90,
      period: '2026-12',
      exceeded: false,
    });
  });
  it('blocks at the limit and reports reason + reset date', () => {
    config.plans.free!.limits = { views: 10, timers: 1 };
    const ev = evaluateQuota(config, 'free', { views: 10 }, now);
    expect(ev).toMatchObject({ blocked: true, reason: 'views', until: '2027-01-01T00:00:00.000Z' });
  });
  it('treats null as unlimited and missing limits as unlimited', () => {
    const ev = evaluateQuota(config, 'pro', { views: 1e9 }, now);
    expect(ev.blocked).toBe(false);
    expect(ev.metrics.find((m) => m.metric === 'views')!.limit).toBeNull();
  });
  it('limit 0 means not included in the plan', () => {
    config.plans.free!.limits = { views: 10, clicks: 0 };
    const ev = evaluateQuota(config, 'free', {}, now);
    expect(ev).toMatchObject({ blocked: true, reason: 'clicks', until: '2026-12-09T00:00:00.000Z' });
  });
  it('falls back to the default plan for unknown plan keys', () => {
    expect(effectivePlanKey(config, 'gold')).toBe('free');
    expect(effectivePlanKey(config, null)).toBe('free');
    expect(effectivePlanKey(config, 'starter')).toBe('starter');
  });
});

describe('plan resolution', () => {
  it('matches by handle first, then by name (case-insensitive)', () => {
    expect(resolvePlanKey(config, { planHandle: 'starter', name: 'Pro' })).toBe('starter');
    expect(resolvePlanKey(config, { name: 'pro' })).toBe('pro');
    expect(resolvePlanKey(config, { name: 'Unknown' })).toBeNull();
  });
});

describe('periods', () => {
  it('computes keys and boundaries in UTC', () => {
    const d = new Date('2026-12-31T23:59:59Z');
    expect(periodKey('monthly', d)).toBe('2026-12');
    expect(periodKey('daily', d)).toBe('2026-12-31');
    expect(periodKey('never', d)).toBe('all');
    expect(periodEnd('monthly', d)!.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(periodEnd('never', d)).toBeNull();
    expect(previousMonthKey(new Date('2027-01-01T00:01:00Z'))).toBe('2026-12');
  });
});
