import type { Ctx } from '../context.js';
import { scoped } from '../lib/logger.js';

export type Actor = 'webhook' | 'worker' | 'api' | 'cli' | 'proxy';

/** Append-only audit trail (GDPR actions, installs, token events, quota changes). */
export async function audit(
  ctx: Pick<Ctx, 'db'>,
  entry: {
    app: string | null;
    shop: string | null;
    actor: Actor;
    action: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await ctx.db
    .insertInto('audit_log')
    .values({
      app_slug: entry.app,
      shop_domain: entry.shop,
      actor: entry.actor,
      action: entry.action,
      details: JSON.stringify(entry.details ?? {}),
    })
    .execute();
  scoped(entry.app, entry.shop).info(
    { audit: entry.action, actor: entry.actor, details: entry.details },
    'audit',
  );
}
