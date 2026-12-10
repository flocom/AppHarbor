import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { setupIntegration } from './setup.js';
import { retentionJob } from '../../src/jobs/index.js';

describe('retention job', () => {
  let t: Awaited<ReturnType<typeof setupIntegration>>;
  beforeAll(async () => {
    t = await setupIntegration();
  });
  afterAll(async () => t.close());

  it('deletes old processed and dead-lettered deliveries in bounded batches, keeps the rest', async () => {
    const old = new Date(t.ctx.now().getTime() - 40 * 86400_000);
    const recent = new Date(t.ctx.now().getTime() - 86400_000);
    const row = (i: number, extra: Record<string, unknown>) => ({
      app_slug: 'demo-timer',
      event_id: `ret-${i}`,
      topic: 'orders/create',
      shop_domain: 'ret-shop.myshopify.com',
      payload: '{}',
      ...extra,
    });
    const values = [
      ...Array.from({ length: 250 }, (_, i) => row(i, { status: 'done', received_at: old })),
      ...Array.from({ length: 5 }, (_, i) =>
        row(1000 + i, { status: 'failed', attempts: 10, received_at: old }),
      ),
      row(2000, { status: 'failed', attempts: 2, received_at: old }), // still being retried
      row(2001, { status: 'done', received_at: recent }),
      row(2002, { status: 'done', received_at: old, topic: 'shop/redact' }), // compliance record
    ];
    await t.ctx.db.insertInto('webhook_events').values(values).execute();

    const r = await retentionJob(t.ctx, { batchSize: 100 });
    expect(r.webhookEventsDeleted).toBe(255);
    expect(r.batches).toBeGreaterThanOrEqual(3);
    const left = await t.ctx.db
      .selectFrom('webhook_events')
      .select(sql<string>`event_id`.as('event_id'))
      .where('shop_domain', '=', 'ret-shop.myshopify.com')
      .orderBy('event_id')
      .execute();
    expect(left.map((l) => l.event_id)).toEqual(['ret-2000', 'ret-2001', 'ret-2002']);
  });
});
