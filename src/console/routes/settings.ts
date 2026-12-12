import { Hono } from 'hono';
import { z } from 'zod';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireStepUp } from '../middleware.js';
import { actorFromRequest, body } from '../lib/http.js';
import { githubTokenSchema } from '../lib/validation.js';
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

  return r;
}
