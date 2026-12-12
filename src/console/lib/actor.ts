import type { Logger } from 'pino';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleEnv } from '../env.js';
import { redactObject } from './redact.js';

/**
 * Who performs a state-changing action, independently of the transport: a console request
 * (`console:<email>`), an MCP tool call (`mcp:<email>`), or an MCP approval executed by the
 * console. The shared service functions (src/console/services/) only take this, so the console
 * routes, the MCP tools and the approval executor run exactly the same validation and code.
 */
export interface Actor {
  /** Audit actor string, e.g. "console:alice@example.com" or "mcp:alice@example.com". */
  actor: string;
  ip: string | null;
  log: Logger;
  /** Extra fields merged into every audit row written for this actor (e.g. the MCP client). */
  auditExtra?: Record<string, unknown>;
}

/** The subset of the console context the shared services need (the MCP server provides it too). */
export type ServiceCtx = Pick<ConsoleCtx, 'db' | 'redis' | 'ring' | 'github' | 'cloudflare' | 'now'> & {
  env: Pick<ConsoleEnv, 'PLATFORM_BASE_DOMAIN' | 'CONSOLE_HOSTNAME' | 'PUBLIC_URL'> & {
    /** Headless fallback when no Cloudflare token is saved in the console (console env only). */
    CLOUDFLARE_API_TOKEN?: string;
  };
};

/**
 * Append an audit row for a state-changing action (never with secret values). `app` is the app
 * slug, or the app itself: its id is then recorded too (details.app_id), so the history of a
 * deleted app stays distinguishable from a newer app that reused its slug.
 */
export async function auditAs(
  ctx: Pick<ServiceCtx, 'db'>,
  who: Actor,
  action: string,
  details: Record<string, unknown> = {},
  app: string | { slug: string; id: string } | null = null,
): Promise<void> {
  const appSlug = app && typeof app === 'object' ? app.slug : app;
  const appId = app && typeof app === 'object' ? { app_id: app.id } : {};
  const safe = redactObject({ ...details, ...appId, ...(who.auditExtra ?? {}) }) as Record<string, unknown>;
  await ctx.db
    .insertInto('audit_log')
    .values({
      app_slug: appSlug,
      shop_domain: null,
      actor: who.actor,
      action,
      details: JSON.stringify(safe),
      ip: who.ip,
    })
    .execute();
  who.log.info({ audit: action, actor: who.actor, app: appSlug, details: safe }, 'audit');
}
