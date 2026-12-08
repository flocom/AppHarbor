import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { PlatformJobKind } from '../../db/types.js';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { redactObject } from './redact.js';

export type C = Context<ConsoleHonoEnv>;

/** Generic JSON error. Details go to the server log only. */
export function fail(
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502 | 503,
  error: string,
  extra: Record<string, unknown> = {},
): never {
  throw new HTTPException(status, {
    res: new Response(JSON.stringify({ error, ...extra }), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }),
  });
}

export async function body<T extends z.ZodType>(c: C, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    fail(400, 'invalid_json');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    fail(400, 'invalid_input', {
      issues: parsed.error.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return parsed.data;
}

export function actorOf(c: C): string {
  const u = c.get('user') as { email: string } | undefined;
  return `console:${u?.email ?? c.get('accessEmail') ?? 'anonymous'}`;
}

/** Append an audit row for a state-changing console action (never with secret values). */
export async function audit(
  ctx: ConsoleCtx,
  c: C,
  action: string,
  details: Record<string, unknown> = {},
  appSlug: string | null = null,
): Promise<void> {
  const safe = redactObject(details) as Record<string, unknown>;
  await ctx.db
    .insertInto('audit_log')
    .values({
      app_slug: appSlug,
      shop_domain: null,
      actor: actorOf(c),
      action,
      details: JSON.stringify(safe),
      ip: c.get('ip') ?? null,
    })
    .execute();
  c.get('log').info({ audit: action, actor: actorOf(c), app: appSlug, details: safe }, 'audit');
}

/**
 * Enqueue a control job. With `dedupe`, an identical queued job (same kind + app) is reused
 * instead of piling up duplicates (e.g. several env saves in a row -> one deploy).
 */
export async function enqueueJob(
  ctx: ConsoleCtx,
  kind: PlatformJobKind,
  payload: Record<string, unknown>,
  requestedBy: string,
  opts: { dedupeOnApp?: boolean; uniqueActive?: boolean } = {},
): Promise<{ id: string; deduped: boolean }> {
  return ctx.db.transaction().execute(async (trx) => {
    // Serialize enqueues of the same kind so the duplicate check is race free.
    await sql`select pg_advisory_xact_lock(hashtext(${`console-job:${kind}`}))`.execute(trx);
    if (opts.uniqueActive || opts.dedupeOnApp) {
      let q = trx
        .selectFrom('platform_jobs')
        .select(['id'])
        .where('kind', '=', kind)
        .where('status', 'in', opts.uniqueActive ? ['queued', 'running'] : ['queued']);
      if (opts.dedupeOnApp) q = q.where(sql<string>`payload->>'app_id'`, '=', String(payload.app_id));
      const existing = await q.orderBy('id', 'desc').executeTakeFirst();
      if (existing) return { id: existing.id, deduped: true };
    }
    const row = await trx
      .insertInto('platform_jobs')
      .values({ kind, payload: JSON.stringify(payload) as never, requested_by: requestedBy })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { id: row.id, deduped: false };
  });
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
