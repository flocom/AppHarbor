import { Hono } from 'hono';
import { z } from 'zod';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireStepUp } from '../middleware.js';
import { actorFromRequest, body } from '../lib/http.js';
import { cloudflareDomainsSchema, cloudflareTokenSchema, githubTokenSchema } from '../lib/validation.js';
import * as cloudflare from '../services/cloudflare.js';
import * as settings from '../services/settings.js';

export {
  GITHUB_META_KEY,
  GITHUB_TOKEN_KEY,
  getSetting,
  githubStatus,
  putSetting,
  resetRepoCacheForTests,
} from '../services/settings.js';

/** HTTP face of src/console/services/settings.ts. */
export function settingsRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();
  const stepUp = requireStepUp(ctx);

  r.get('/github', async (c) => c.json(await settings.githubStatus(ctx)));

  r.put('/github', stepUp, async (c) => {
    const { token } = await body(c, z.object({ token: githubTokenSchema }));
    return c.json(await settings.setGithubToken(ctx, actorFromRequest(c), token));
  });

  r.post('/github/check', async (c) => c.json(await settings.checkGithubToken(ctx, actorFromRequest(c))));

  r.delete('/github', stepUp, async (c) =>
    c.json(await settings.deleteGithubToken(ctx, actorFromRequest(c))),
  );

  r.get('/github/repos', async (c) => c.json(await settings.listGithubRepos(ctx, actorFromRequest(c))));

  // Cloudflare: token (write-only), enabled zones and default domain of new apps.
  r.get('/cloudflare', async (c) => c.json(await cloudflare.cloudflareStatus(ctx)));

  r.put('/cloudflare', stepUp, async (c) => {
    const { token } = await body(c, z.object({ token: cloudflareTokenSchema }));
    return c.json(await cloudflare.setCloudflareToken(ctx, actorFromRequest(c), token));
  });

  r.post('/cloudflare/check', async (c) =>
    c.json(await cloudflare.checkCloudflareToken(ctx, actorFromRequest(c))),
  );

  r.delete('/cloudflare', stepUp, async (c) =>
    c.json(await cloudflare.deleteCloudflareToken(ctx, actorFromRequest(c))),
  );

  r.put('/cloudflare/domains', stepUp, async (c) => {
    const input = await body(c, cloudflareDomainsSchema);
    return c.json(await cloudflare.setAppDomains(ctx, actorFromRequest(c), input));
  });

  r.get('/domains', async (c) => c.json(await cloudflare.listDomains(ctx)));

  return r;
}
