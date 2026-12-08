import type { MiddlewareHandler } from 'hono';
import type { HonoEnv } from '../types.js';
import { SessionTokenError, verifySessionToken } from '../../lib/session-token.js';

/**
 * Protect admin routes with the App Bridge session token (Authorization: Bearer <id token>).
 * On failure answer 401 + X-Shopify-Retry-Invalid-Session-Request so App Bridge retries
 * with a fresh token (shopify.dev guidance).
 */
export const requireSessionToken: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const app = c.get('app');
  const auth = c.req.header('authorization') ?? '';
  const m = /^Bearer\s+([A-Za-z0-9._-]+)$/.exec(auth);
  if (!m) {
    c.header('X-Shopify-Retry-Invalid-Session-Request', '1');
    return c.json({ error: 'missing_session_token' }, 401);
  }
  try {
    const { shop } = verifySessionToken(m[1]!, { clientId: app.config.client_id, secret: app.secret });
    c.set('shop', shop);
    c.set('idToken', m[1]!);
    c.set('log', c.get('log').child({ shop }));
  } catch (e) {
    c.get('log').warn(
      { reason: e instanceof SessionTokenError ? e.message : 'error' },
      'invalid session token',
    );
    c.header('X-Shopify-Retry-Invalid-Session-Request', '1');
    return c.json({ error: 'invalid_session_token' }, 401);
  }
  return next();
};
